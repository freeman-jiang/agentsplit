// The rules of the PDF previews whose failure stays silent: a document that is
// never closed keeps its worker and up to 5 MiB, a lost queue slot leaves
// thumbnails loading for good, and a canvas over the browser's limit is blank.
import { describe, expect, it, vi } from 'vitest'
import { jobQueue, openCache, untilAborted } from '../src/client/components/pdf-cache'
import { canvasScale, MAX_ZOOM, MIN_ZOOM, pageAt, pageScale, zoomStep } from '../src/client/components/pdf-geometry'

/** A cache of the keys themselves; `settle` finishes one load, and `closed` lists what the cache closed. */
function cacheOf(max: number) {
  const loads: { key: string; signal: AbortSignal; resolve: (value: string) => void; reject: (error: Error) => void }[] = []
  const closed: string[] = []
  const cache = openCache<string>({
    max,
    open: (key, signal) => new Promise((resolve, reject) => loads.push({ key, signal, resolve, reject })),
    close: (value) => closed.push(value),
  })
  const opened = async (key: string) => {
    const lease = cache.hold(key)
    loads.find((load) => load.key === key)?.resolve(key)
    await lease.value
    return lease
  }
  return { cache, loads, closed, opened }
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('open PDF documents', () => {
  it('opens a document once for the thumbnail and the viewer', async () => {
    const { cache, loads, opened, closed } = cacheOf(8)
    const thumbnail = await opened('a')
    thumbnail.release()
    const viewer = cache.hold('a')
    await expect(viewer.value).resolves.toBe('a')
    expect(loads).toHaveLength(1)
    expect(closed).toEqual([])
  })

  it('closes the document used least recently, and never one in use', async () => {
    const { cache, opened, closed } = cacheOf(2)
    const a = await opened('a')
    ;(await opened('b')).release()
    ;(await opened('c')).release()
    await settled()
    expect(closed).toEqual(['b'])
    a.release()
    cache.hold('a').release()
    ;(await opened('d')).release()
    await settled()
    expect(closed).toEqual(['b', 'c'])
  })

  it('stops a download that nobody waits for any more, and closes a document that arrives after that', async () => {
    const { cache, loads, closed } = cacheOf(8)
    const thumbnail = cache.hold('a')
    const viewer = cache.hold('a')
    thumbnail.release()
    thumbnail.release()
    expect(loads[0]?.signal.aborted).toBe(false)
    viewer.release()
    expect(loads[0]?.signal.aborted).toBe(true)
    loads[0]?.resolve('a')
    await settled()
    expect(closed).toEqual(['a'])
  })

  it('opens a document again after a failure or a discard', async () => {
    const { cache, loads, opened, closed } = cacheOf(8)
    const failed = cache.hold('a')
    loads[0]?.reject(new Error('offline'))
    await expect(failed.value).rejects.toThrow('offline')
    const again = cache.hold('a')
    // The late release of the failed one must not end the new download.
    failed.release()
    expect(loads).toHaveLength(2)
    expect(loads[1]?.signal.aborted).toBe(false)
    loads[1]?.resolve('a')
    await again.value

    const stuck = await opened('b')
    cache.discard('b')
    await settled()
    expect(closed).toEqual(['b'])
    cache.hold('b')
    stuck.release()
    expect(loads.filter((load) => load.key === 'b')).toHaveLength(2)
    expect(loads.at(-1)?.signal.aborted).toBe(false)
  })
})

describe('the thumbnail queue', () => {
  it('runs a bounded number of jobs in order, passes over aborted ones, and goes on after a failure', async () => {
    const run = jobQueue(2)
    const started: number[] = []
    const finish: ((error?: Error) => void)[] = []
    const signals = Array.from({ length: 5 }, () => new AbortController())
    const jobs = signals.map((controller, index) =>
      run(() => {
        started.push(index)
        return new Promise<void>((resolve, reject) => (finish[index] = (error) => (error ? reject(error) : resolve())))
      }, controller.signal).then(
        () => 'done',
        () => 'failed',
      ),
    )
    await settled()
    expect(started).toEqual([0, 1])
    signals[2]?.abort()
    finish[0]?.(new Error('broken'))
    await settled()
    expect(started).toEqual([0, 1, 3])
    finish[1]?.()
    await settled()
    expect(started).toEqual([0, 1, 3, 4])
    finish[3]?.()
    finish[4]?.()
    expect(await Promise.all(jobs)).toEqual(['failed', 'done', 'failed', 'done', 'done'])
    // Every place is free again.
    const later = vi.fn(async () => undefined)
    await Promise.all([run(later, new AbortController().signal), run(later, new AbortController().signal)])
    expect(later).toHaveBeenCalledTimes(2)
  })

  it('leaves work that never ends when its signal aborts', async () => {
    const controller = new AbortController()
    const waiting = untilAborted(new Promise(() => undefined), controller.signal)
    controller.abort(new Error('closed'))
    await expect(waiting).rejects.toThrow('closed')
    await expect(untilAborted(new Promise(() => undefined), controller.signal)).rejects.toThrow('closed')
  })
})

describe('page sizes', () => {
  it('keeps every canvas within what a browser draws', () => {
    const letter = { width: 816, height: 1056 }
    expect(canvasScale({ size: letter, ratio: 2 })).toBe(2)
    // A letter page at the largest zoom, a long till receipt, and a page as wide as a wall.
    for (const size of [{ width: 816 * 4, height: 1056 * 4 }, { width: 800, height: 20_000 }, { width: 100_000, height: 10 }]) {
      const scale = canvasScale({ size, ratio: 3 })
      expect(size.width * size.height * scale ** 2).toBeLessThanOrEqual(4096 * 4096 + 1)
      expect(Math.max(size.width, size.height) * scale).toBeLessThanOrEqual(16_384)
    }
  })

  it('moves the zoom to the next step from any fitted scale, and stops at both ends', () => {
    expect(zoomStep({ scale: 1.08, direction: 'in' })).toBe(1.25)
    expect(zoomStep({ scale: 1.08, direction: 'out' })).toBe(1)
    expect(zoomStep({ scale: 1, direction: 'in' })).toBe(1.25)
    expect(zoomStep({ scale: 0.999, direction: 'in' })).toBe(1.25)
    expect(zoomStep({ scale: MAX_ZOOM, direction: 'in' })).toBe(MAX_ZOOM)
    expect(zoomStep({ scale: MIN_ZOOM, direction: 'out' })).toBe(MIN_ZOOM)
    expect(pageScale({ zoom: 'fit', available: 408, page: { width: 816, height: 1056 } })).toBe(0.5)
    expect(pageScale({ zoom: 'fit', available: 800, page: { width: 2, height: 2 } })).toBe(MAX_ZOOM)
  })

  it('names the page in the middle of the viewer', () => {
    const tops = [12, 1080, 2148]
    expect(pageAt({ tops, middle: 5 })).toBe(1)
    expect(pageAt({ tops, middle: 1079 })).toBe(1)
    expect(pageAt({ tops, middle: 1080 })).toBe(2)
    expect(pageAt({ tops, middle: 9000 })).toBe(3)
  })
})
