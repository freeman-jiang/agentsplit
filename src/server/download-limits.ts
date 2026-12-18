// Process-wide concurrency and per-user rate bounds for heavy downloads: CSV/JSON
// exports and receipt ZIP archives. The production host runs one Bun process with
// 320 MB of memory and 5 pooled DB connections, so unbounded concurrent or looped
// downloads can OOM the server or exhaust DB/R2 bandwidth.
import { Invalid } from '../shared/api'
import { jsonError } from './core/errors'

const MiB = 1024 * 1024

/** Largest serialized JSON or CSV export (16 MiB). */
export const EXPORT_MAX_BYTES = 16 * MiB
/** Rows read per paginated export query (avoids building one giant json_agg row in PostgreSQL). */
export const EXPORT_BATCH = 500
/** Most receipts included in one ZIP archive download. */
export const ARCHIVE_MAX_ENTRIES = 1_000
/** Largest receipt ZIP archive (500 MiB, matching one account's receipt quota and well below ZIP32's 4 GiB limit). */
export const ARCHIVE_MAX_BYTES = 500 * MiB

export type DownloadKind = 'export' | 'archive'

export type DownloadPolicy = {
  /** Maximum concurrent downloads of this kind across the whole server. */
  readonly maxConcurrent: number
  /** Maximum concurrent downloads of this kind for one user. */
  readonly maxPerUserConcurrent: number
  /** Maximum downloads of this kind one user may start within `windowMs`. */
  readonly maxPerWindow: number
  readonly windowMs: number
}

export const DEFAULT_DOWNLOAD_POLICIES: Readonly<Record<DownloadKind, DownloadPolicy>> = {
  export: { maxConcurrent: 2, maxPerUserConcurrent: 1, maxPerWindow: 10, windowMs: 10 * 60_000 },
  archive: { maxConcurrent: 2, maxPerUserConcurrent: 1, maxPerWindow: 4, windowMs: 10 * 60_000 },
}

export type DownloadRefusal = {
  readonly ok: false
  readonly reason: 'busy' | 'rate'
  readonly retryAfter: number
  readonly message: string
}

export type DownloadLease = { readonly ok: true; readonly release: () => void } | DownloadRefusal

export type DownloadLimiter = {
  readonly acquire: (data: { kind: DownloadKind; userId: string }) => DownloadLease
  readonly run: <A>(data: { kind: DownloadKind; userId: string }, work: () => Promise<A>) => Promise<A>
}

const MAX_TRACKED_USERS = 1_000

const LABELS: Readonly<Record<DownloadKind, string>> = {
  export: 'export',
  archive: 'receipt download',
}

function waitText(seconds: number): string {
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`
}

/** HTTP error response for a refused download lease: 503 when server slots are full, 429 for per-user limits. */
export function downloadLimitResponse(refusal: DownloadRefusal): Response {
  return jsonError({
    status: refusal.reason === 'busy' ? 503 : 429,
    message: refusal.message,
    headers: { 'Retry-After': String(refusal.retryAfter) },
  })
}

export function createDownloadLimiter(
  options: {
    readonly policies?: Partial<Record<DownloadKind, Partial<DownloadPolicy>>>
    readonly now?: () => number
  } = {},
): DownloadLimiter {
  const now = options.now ?? Date.now
  const policies: Record<DownloadKind, DownloadPolicy> = {
    export: { ...DEFAULT_DOWNLOAD_POLICIES.export, ...options.policies?.export },
    archive: { ...DEFAULT_DOWNLOAD_POLICIES.archive, ...options.policies?.archive },
  }
  const state: Record<DownloadKind, { active: number; activeByUser: Map<string, number>; historyByUser: Map<string, number[]> }> = {
    export: { active: 0, activeByUser: new Map(), historyByUser: new Map() },
    archive: { active: 0, activeByUser: new Map(), historyByUser: new Map() },
  }

  function pruneHistory(kind: DownloadKind, cutoff: number) {
    const history = state[kind].historyByUser
    if (history.size <= MAX_TRACKED_USERS) return
    for (const [userId, times] of history) {
      const kept = times.filter((t) => t > cutoff)
      if (kept.length === 0) history.delete(userId)
      else history.set(userId, kept)
    }
  }

  const acquire: DownloadLimiter['acquire'] = ({ kind, userId }) => {
    const policy = policies[kind]
    const bucket = state[kind]
    const label = LABELS[kind]
    const userActive = bucket.activeByUser.get(userId) ?? 0
    if (userActive >= policy.maxPerUserConcurrent) {
      return {
        ok: false,
        reason: 'rate',
        retryAfter: 5,
        message: `Another ${label} is already in progress for your account. Wait for it to finish, then try again.`,
      }
    }
    if (bucket.active >= policy.maxConcurrent) {
      return {
        ok: false,
        reason: 'busy',
        retryAfter: 5,
        message: `Too many ${label}s are running right now. Try again in a moment.`,
      }
    }
    const current = now()
    const cutoff = current - policy.windowMs
    const recent = (bucket.historyByUser.get(userId) ?? []).filter((t) => t > cutoff)
    if (recent.length >= policy.maxPerWindow) {
      const oldest = recent[0] ?? current
      const retryAfter = Math.max(1, Math.ceil((oldest + policy.windowMs - current) / 1000))
      return {
        ok: false,
        reason: 'rate',
        retryAfter,
        message: `Too many ${label}s. Wait ${waitText(retryAfter)}, then try again.`,
      }
    }
    recent.push(current)
    bucket.historyByUser.set(userId, recent)
    pruneHistory(kind, cutoff)
    bucket.active += 1
    bucket.activeByUser.set(userId, userActive + 1)
    let released = false
    const release = () => {
      if (released) return
      released = true
      bucket.active = Math.max(0, bucket.active - 1)
      const left = (bucket.activeByUser.get(userId) ?? 1) - 1
      if (left <= 0) bucket.activeByUser.delete(userId)
      else bucket.activeByUser.set(userId, left)
    }
    return { ok: true, release }
  }

  const run: DownloadLimiter['run'] = async (data, work) => {
    const lease = acquire(data)
    if (!lease.ok) throw new Invalid({ message: lease.message, reason: lease.reason })
    try {
      return await work()
    } finally {
      lease.release()
    }
  }

  return { acquire, run }
}
