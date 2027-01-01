import { parentPort, workerData } from 'node:worker_threads'
import type { DecoySettings } from '../core/config'
import { openDecoyLog } from './decoy-log'
import type { Reply, Write } from './decoy-service'
import { summaryResponse } from './decoys'

const settings: DecoySettings = workerData
const log = openDecoyLog(settings.directory)
const port = parentPort
if (!port) throw new Error('Missing log channel')
port.on('message', ({ id, hit }: Write) => {
  try {
    log.append(hit)
    port.postMessage({ id, ok: true } satisfies Reply)
  } catch {
    port.postMessage({ id, ok: false } satisfies Reply)
  }
})

// The overlay interface may come up after the app. Keep recording during a feed outage.
function listen() {
  try {
    Bun.serve({
      hostname: settings.listen,
      port: 18443,
      maxRequestBodySize: 512,
      idleTimeout: 5,
      fetch(request, server) {
        return summaryResponse({ request, peer: server.requestIP(request)?.address, reader: settings.reader, summary: log.summary })
      },
    })
  } catch {
    console.error('Decoy summary unavailable. Retrying in one minute.')
    setTimeout(listen, 60_000)
  }
}
listen()
