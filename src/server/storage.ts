// Storage and limits: the caller's receipt usage and fair-use counts, the list
// of receipts they uploaded, permanent receipt deletion, and the group's
// receipt download. A deleted receipt keeps its row and every history
// snapshot that names it (history is append-only); deleted_receipts records
// the deletion, readers show a tombstone, and the object leaves storage.
import { eq, inArray, sql, type SQL } from 'drizzle-orm'
import { deletedReceipts, groups } from '../../db/schema/app'
import { Forbidden, Invalid, NotFound, type ReceiptOrder as ReceiptOrderSchema } from '../shared/api'
import { LIMITS, megabytes } from '../shared/limits'
import { receiptDownloadPath } from '../shared/paths'
import { RECEIPT_FORMATS, type GroupKind, type Role } from '../shared/vocabulary'
import type { Bucket } from './bucket'
import type { AfterCommit } from './calls'
import type { Db } from './core/db'
import { myMemberships, requireMember, type Principal } from './core/access'
import { apiKeyCount } from './auth/api-key'
import { ARCHIVE_MAX_BYTES, ARCHIVE_MAX_ENTRIES } from './download-limits'
import { removeDocuments } from './ledger'
import { countsAgainst, deletedForGood, receiptUsage } from './receipt-quota'
import { receiptKey } from './receipts'
import { groupsCreated } from './groups'
import { iso, textList } from './sql'

const DELETE_DENIED = 'Only the person who uploaded a receipt, or an admin of its group, can delete it.'

/** The caller's usage against each fair-use limit that counts per account. */
export async function storageUsage(db: Db, data: { principal: Principal }) {
  const result = await db.execute<{ bytes: string; count: number; elsewhere: string; groups: number; keys: number }>(sql`
    WITH mine AS (
      SELECT r.bytes, EXISTS (SELECT 1 FROM ${myMemberships(data.principal.userId)} m WHERE m.group_id = r.group_id) AS member
      FROM receipts r
      WHERE ${countsAgainst(data.principal.userId)}
    )
    SELECT coalesce((SELECT sum(bytes) FROM mine), 0)::text AS bytes,
      (SELECT count(*)::int FROM mine) AS count,
      coalesce((SELECT sum(bytes) FROM mine WHERE NOT member), 0)::text AS elsewhere,
      ${groupsCreated(data.principal.userId)} AS groups,
      ${apiKeyCount(data.principal.userId)} AS keys
  `)
  const row = result.rows[0]
  return {
    receipts: {
      usedBytes: Number(row?.bytes ?? 0),
      limitBytes: LIMITS.receiptStorageBytes,
      count: row?.count ?? 0,
      /** Bytes in groups the caller has left: they count, but only that group's admins can delete them now. */
      elsewhereBytes: Number(row?.elsewhere ?? 0),
    },
    groups: { created: row?.groups ?? 0, limit: LIMITS.groupsCreated },
    apiKeys: { count: row?.keys ?? 0, limit: LIMITS.apiKeys },
  }
}

export type ReceiptOrder = typeof ReceiptOrderSchema.Type

type ReceiptRow = {
  id: string
  group_id: string
  group_name: string
  group_kind: GroupKind
  url: string
  bytes: number
  created_at: string
  expense: { id: string; title: string; deleted: boolean } | null
}

/**
 * The receipts that the caller uploaded and has not deleted, in the groups
 * they are still a member of. `expense` is the newest live expense that shows
 * the receipt, else a deleted one, else null (uploaded but not attached).
 */
export async function listReceipts(
  db: Db,
  data: {
    principal: Principal
    order: ReceiptOrder
    cursor: number
    limit: number
    groupId?: string | undefined
    olderThan?: string | undefined
    minBytes?: number | undefined
  },
) {
  const where: SQL[] = [countsAgainst(data.principal.userId)]
  if (data.groupId !== undefined) {
    const { groupId } = await requireMember(db, { principal: data.principal, groupId: data.groupId })
    where.push(sql`r.group_id = ${groupId}`)
  }
  if (data.olderThan !== undefined) where.push(sql`r.created_at < ${data.olderThan}::timestamptz`)
  if (data.minBytes !== undefined) where.push(sql`r.bytes >= ${data.minBytes}`)
  const result = await db.execute<ReceiptRow>(sql`
    SELECT r.id, r.group_id, g.name AS group_name, g.kind AS group_kind, r.url, r.bytes, ${iso(sql`r.created_at`)} AS created_at,
      (SELECT json_build_object('id', e.id, 'title', e.title, 'deleted', e.deleted_at IS NOT NULL)
        FROM expense_documents d JOIN expenses e ON e.id = d.expense_id
        WHERE e.group_id = r.group_id AND d.url = r.url
        ORDER BY e.deleted_at IS NULL DESC, e.updated_at DESC, e.id LIMIT 1) AS expense
    FROM receipts r
    JOIN ${myMemberships(data.principal.userId)} m ON m.group_id = r.group_id
    JOIN groups g ON g.id = r.group_id
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY ${data.order === 'largest' ? sql`r.bytes DESC, r.created_at, r.id` : sql`r.created_at, r.id`}
    LIMIT ${data.limit + 1} OFFSET ${data.cursor}
  `)
  return {
    receipts: result.rows.slice(0, data.limit).map((r) => ({
      id: r.id,
      groupId: r.group_id,
      groupName: r.group_kind === 'private' ? null : r.group_name,
      expense: r.expense,
      bytes: r.bytes,
      createdAt: r.created_at,
      downloadUrl: receiptDownloadPath({ groupId: r.group_id, url: r.url }),
    })),
    nextCursor: result.rows.length > data.limit ? data.cursor + data.limit : null,
  }
}

type DeleteRow = { id: string; group_id: string; url: string; created_by: string | null; bytes: number; role: Role | null; active: boolean; deleted: boolean }

/**
 * Deletes receipts for good, in the caller's transaction. Each receipt must be
 * in a group the caller is an active member of, and the caller must have
 * uploaded it or be an admin of that group. Every live expense that shows a
 * receipt gets a revision without it; deleted expenses and old revisions keep
 * the pointer, which readers show as a tombstone. A receipt that is already
 * deleted frees nothing. Remove the objects after the commit with purgeDeletedReceipts.
 */
export async function deleteReceipts(tx: Db, data: { principal: Principal; receiptIds: readonly string[] }) {
  const ids = [...new Set(data.receiptIds)]
  const { userId } = data.principal
  if (!ids.length) return { deleted: [], freedBytes: 0 }
  const result = await tx.execute<DeleteRow>(sql`
    SELECT r.id, r.group_id, r.url, r.created_by, r.bytes, m.role, m.group_id IS NOT NULL AS active,
      ${deletedForGood(sql`r`)} AS deleted
    FROM receipts r LEFT JOIN ${myMemberships(userId)} m ON m.group_id = r.group_id
    WHERE r.id IN (${textList(ids)})
  `)
  const byId = new Map(result.rows.map((r) => [r.id, r]))
  // Check every receipt before anything changes. A receipt in a group the caller cannot see looks missing.
  for (const id of ids) {
    const row = byId.get(id)
    if (!row?.active) throw new NotFound({ entity: 'receipt', id })
    if (row.created_by !== userId && row.role !== 'admin') throw new Forbidden({ message: DELETE_DENIED })
  }
  const fresh = result.rows.filter((r) => !r.deleted)
  if (fresh.length) {
    await tx.insert(deletedReceipts).values(fresh.map((r) => ({ receiptId: r.id, deletedBy: userId })))
    const pairs = sql.join(
      fresh.map((r) => sql`(${r.group_id}, ${r.url})`),
      sql`, `,
    )
    const shown = await tx.execute<{ expense_id: string; group_id: string; urls: string[] }>(sql`
      SELECT d.expense_id, e.group_id, array_agg(DISTINCT d.url) AS urls
      FROM expense_documents d JOIN expenses e ON e.id = d.expense_id
      WHERE e.deleted_at IS NULL AND (e.group_id, d.url) IN (VALUES ${pairs})
      GROUP BY d.expense_id, e.group_id ORDER BY d.expense_id
    `)
    for (const row of shown.rows) await removeDocuments(tx, { principal: data.principal, groupId: row.group_id, expenseId: row.expense_id, urls: new Set(row.urls) })
  }
  const freed = new Set(fresh.map((r) => r.id))
  const deleted = ids.map((id) => ({ receiptId: id, bytes: freed.has(id) ? (byId.get(id)?.bytes ?? 0) : 0 }))
  return { deleted, freedBytes: deleted.reduce((sum, d) => sum + d.bytes, 0) }
}

/**
 * deleteReceipts for the Settings screen and agents: the objects leave
 * storage once the deletion commits, and the result has the caller's usage
 * after it. If the removal fails, the hourly job retries it.
 */
export async function deleteOwnReceipts(tx: Db, data: { principal: Principal; receiptIds: readonly string[]; bucket: Bucket; afterCommit: AfterCommit }) {
  const result = await deleteReceipts(tx, data)
  data.afterCommit((withDb) => purgeDeletedReceipts({ withDb, bucket: data.bucket, receiptIds: data.receiptIds }))
  return { ...result, usedBytes: await receiptUsage(tx, data.principal.userId) }
}

/** Parallel storage deletes per purge batch, outside any database connection. */
const PURGE_CONCURRENCY = 8

/**
 * Removes the objects of deleted receipts from storage and records it. Run it
 * after the deleting transaction commits; the hourly job runs it for every
 * deletion that is still open, so a failed removal is retried. An object that
 * another live receipt row still names stays. Accepts `withDb` so storage
 * deletes never hold a database connection, or `db` for direct callers in tests.
 * Returns the receipts purged.
 */
export async function purgeDeletedReceipts(
  data: ({ db: Db } | { withDb: <A>(work: (db: Db) => Promise<A>) => Promise<A> }) & { bucket: Bucket; receiptIds?: readonly string[] },
): Promise<number> {
  if (data.receiptIds?.length === 0) return 0
  const run = 'withDb' in data ? data.withDb : <A>(work: (db: Db) => Promise<A>) => work(data.db)
  const only = data.receiptIds ? sql`AND d.receipt_id IN (${textList(data.receiptIds)})` : sql``
  const open = await run((db) =>
    db.execute<{ id: string; url: string; shared: boolean }>(sql`
      SELECT d.receipt_id AS id, r.url,
        EXISTS (SELECT 1 FROM receipts o WHERE o.url = r.url AND o.id <> r.id
          AND NOT ${deletedForGood(sql`o`)}) AS shared
      FROM deleted_receipts d JOIN receipts r ON r.id = d.receipt_id
      WHERE d.purged_at IS NULL ${only}
      ORDER BY d.deleted_at LIMIT 500
    `),
  )
  if (open.rows.length === 0) return 0
  const purgedIds: string[] = []
  for (let i = 0; i < open.rows.length; i += PURGE_CONCURRENCY) {
    const batch = open.rows.slice(i, i + PURGE_CONCURRENCY)
    await Promise.all(
      batch.map(async (row) => {
        const key = receiptKey(row.url)
        try {
          if (key && !row.shared) await data.bucket.delete(key)
        } catch (error) {
          console.error('Removing a deleted receipt from storage failed; the hourly job retries it', { receiptId: row.id }, error)
          return
        }
        purgedIds.push(row.id)
      }),
    )
  }
  if (purgedIds.length > 0) {
    await run((db) => db.update(deletedReceipts).set({ purgedAt: sql`now()` }).where(inArray(deletedReceipts.receiptId, purgedIds)))
  }
  return purgedIds.length
}

// ---------- the group's receipt download ----------

export type ArchiveEntry = { name: string; key: string; time: Date }

type ArchiveRow = { url: string; created_at: string; bytes: string; expense: { date: string; title: string; live: boolean } | null }

/** A file name without path separators, control characters or characters that Windows refuses. */
const safeName = (text: string) =>
  text
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'receipt'

/**
 * The receipts of a group that members can download, deleted ones left out,
 * each with a file name: "<expense date> <title>.<ext>" for a live expense,
 * under "Deleted expenses/" for a deleted one, and under "Not attached/" for a
 * receipt that no expense shows now. Checks membership and archive bounds
 * before streaming starts.
 */
export async function receiptArchive(
  db: Db,
  data: { principal: Principal; groupId: string; maxEntries?: number; maxBytes?: number },
) {
  const maxEntries = data.maxEntries ?? ARCHIVE_MAX_ENTRIES
  const maxBytes = data.maxBytes ?? ARCHIVE_MAX_BYTES
  const { groupId } = await requireMember(db, data)
  const result = await db.execute<ArchiveRow>(sql`
    SELECT x.url, ${iso(sql`min(x.created_at)`)} AS created_at,
      coalesce(max(x.bytes), 0)::bigint::text AS bytes,
      (SELECT json_build_object('date', e.expense_date::text, 'title', e.title, 'live', e.deleted_at IS NULL)
        FROM expense_documents d JOIN expenses e ON e.id = d.expense_id
        WHERE e.group_id = ${groupId} AND d.url = x.url
        ORDER BY e.deleted_at IS NULL DESC, e.expense_date DESC, e.id LIMIT 1) AS expense
    FROM (
      SELECT r.url, r.created_at, r.bytes FROM receipts r WHERE r.group_id = ${groupId}
      UNION ALL
      SELECT d.url, e.created_at, 0 AS bytes FROM expense_documents d JOIN expenses e ON e.id = d.expense_id WHERE e.group_id = ${groupId}
    ) x
    WHERE NOT EXISTS (SELECT 1 FROM receipts r JOIN deleted_receipts dr ON dr.receipt_id = r.id WHERE r.group_id = ${groupId} AND r.url = x.url)
    GROUP BY x.url
    ORDER BY min(x.created_at), x.url
  `)
  const used = new Set<string>()
  const entries: ArchiveEntry[] = []
  let totalBytes = 0
  for (const row of result.rows) {
    const key = receiptKey(row.url)
    if (!key) continue
    totalBytes += Number(row.bytes)
    if (entries.length >= maxEntries) {
      throw new Invalid({
        message: `This group has more than ${maxEntries} receipts, which exceeds the ZIP download limit. Download individual receipts instead.`,
        reason: 'precondition',
      })
    }
    if (totalBytes > maxBytes) {
      throw new Invalid({
        message: `This group's receipts exceed the ${megabytes(maxBytes)} ZIP download limit. Download individual receipts instead.`,
        reason: 'precondition',
      })
    }
    const ext = Object.values(RECEIPT_FORMATS).find((f) => key.toLowerCase().endsWith(`.${f.extension}`))?.extension ?? RECEIPT_FORMATS['image/jpeg'].extension
    const base = row.expense
      ? `${row.expense.live ? '' : 'Deleted expenses/'}${row.expense.date} ${safeName(row.expense.title)}`
      : `Not attached/${row.created_at.slice(0, 10)} receipt`
    let name = `${base}.${ext}`
    for (let n = 2; used.has(name); n++) name = `${base} (${n}).${ext}`
    used.add(name)
    entries.push({ name, key, time: new Date(row.created_at) })
  }
  const [group] = await db.select({ name: groups.name }).from(groups).where(eq(groups.id, groupId))
  return { groupName: group?.name ?? groupId, entries }
}
