import { Worker } from 'node:worker_threads'
import type { DecoySettings } from '../core/config'
import type { DecoyHit } from './decoy-log'
import { decoyHandler } from './decoys'

export type Write = { id: number; hit: DecoyHit }
export type Reply = { id: number; ok: boolean }

// Wait for a commit before serving a document. Keep disk stalls off the app's event loop.
export function startDecoys(settings: DecoySettings | undefined) {
  if (!settings) return undefined
  const file = import.meta.path.endsWith('.ts') ? './decoy-worker.ts' : './decoy-worker.js'
  const pending = new Map<number, (ok: boolean) => void>()
  let id = 0
  let stopped = false
  let worker: Worker | undefined
  let restart: Timer | undefined
  function start() {
    try {
      const next = new Worker(new URL(file, import.meta.url), { workerData: settings, env: {} })
      worker = next
      next.on('message', ({ id, ok }: Reply) => pending.get(id)?.(ok))
      next.on('error', () => void next.terminate())
      next.on('exit', retry)
    } catch {
      retry()
    }
  }
  function retry() {
    worker = undefined
    for (const finish of pending.values()) finish(false)
    if (stopped) return
    console.error('Decoy worker unavailable. Retrying in one minute.')
    restart = setTimeout(start, 60_000)
  }
  function append(hit: DecoyHit) {
    return new Promise<void>((resolve, reject) => {
      if (!worker || pending.size >= 64) return reject(new Error('Decoy log unavailable'))
      const key = ++id
      const timer = setTimeout(() => {
        // Keep the slot until the worker replies. Otherwise a stalled disk can grow the queue forever.
        reject(new Error('Decoy log timed out'))
      }, 2000)
      const finish = (ok: boolean) => {
        clearTimeout(timer)
        pending.delete(key)
        if (ok) resolve()
        else reject(new Error('Decoy write failed'))
      }
      pending.set(key, finish)
      try {
        worker.postMessage({ id: key, hit } satisfies Write)
      } catch {
        finish(false)
      }
    })
  }
  start()
  return {
    handle: decoyHandler({ append, now: Date.now, failed: () => console.error('Decoy log unavailable. Returning 404.') }),
    async stop() {
      stopped = true
      clearTimeout(restart)
      await worker?.terminate()
    },
  }
}
