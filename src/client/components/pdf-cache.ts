// The open PDF documents of the receipt previews, and the queue that draws
// thumbnails. Both are free of PDF.js, so the tests run them without a browser.

type Entry<T> = { readonly value: Promise<T>; readonly loading: AbortController; ready: boolean; holders: number }

/** One use of a cached value. Release it once done; the value then stays open until the cache needs its place. */
export type Lease<T> = { readonly value: Promise<T>; readonly release: () => void }

/**
 * Keeps at most `max` values open, the most recently used ones, and closes the
 * rest. A held value is never evicted, so a caller holds as few as it can.
 * A value that nobody waits for any more stops loading, and one that failed is
 * forgotten, so the next hold opens it again.
 */
export function openCache<T>(data: { max: number; open: (key: string, signal: AbortSignal) => Promise<T>; close: (value: T) => void }) {
  // A Map keeps its insertion order, so the first entry is the one used least recently.
  const entries = new Map<string, Entry<T>>()

  const drop = (key: string, entry: Entry<T>) => {
    if (entries.get(key) !== entry) return
    entries.delete(key)
    entry.loading.abort()
    entry.value.then(data.close, () => undefined)
  }
  const trim = () => {
    for (const [key, entry] of entries) {
      if (entries.size <= data.max) return
      if (entry.holders === 0) drop(key, entry)
    }
  }
  const load = (key: string): Entry<T> => {
    const loading = new AbortController()
    const entry: Entry<T> = { value: data.open(key, loading.signal), loading, ready: false, holders: 0 }
    entry.value.then(
      () => (entry.ready = true),
      () => drop(key, entry),
    )
    return entry
  }

  return {
    hold(key: string): Lease<T> {
      const entry = entries.get(key) ?? load(key)
      entry.holders++
      entries.delete(key)
      entries.set(key, entry)
      trim()
      let held = true
      return {
        value: entry.value,
        release: () => {
          if (!held) return
          held = false
          entry.holders--
          if (entry.holders === 0 && !entry.ready) drop(key, entry)
          else trim()
        },
      }
    },
    /** Closes a value that no longer works, also while someone holds it. */
    discard(key: string) {
      const entry = entries.get(key)
      if (entry) drop(key, entry)
    },
  }
}

/** Runs at most `max` jobs at a time, in the order they came. A job whose signal aborts while it waits never starts. */
export function jobQueue(max: number) {
  let running = 0
  const waiting: (() => void)[] = []
  return async <T>(job: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    // A finished job hands its place to the next one, so `running` changes only when no job waits.
    if (running < max) running++
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      signal.throwIfAborted()
      return await job()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

/** `promise`, or a rejection as soon as `signal` aborts, for work that cannot be stopped itself. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}
