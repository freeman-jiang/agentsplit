import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decoySettings } from '../src/server/core/config'
import { openDecoyLog, type DecoyHit } from '../src/server/main/decoy-log'
import { startDecoys } from '../src/server/main/decoy-service'
import { agentDescription, decoyHandler, summaryResponse } from '../src/server/main/decoys'

const peer = () => '192.0.2.4'
const request = (path: string, init?: RequestInit) => new Request('https://example.invalid' + path, init)
const hits: DecoyHit[] = []
let time = 0
let failures = 0
const handler = decoyHandler({ append: async hit => { hits.push(hit) }, now: () => time, failed: () => failures++ })
for (const path of ['/', '/api/health', '/mcp', '/webhooks', '/.well-known/example', '/.env/', '/.env.example', '/v1/summary', '/toString']) {
  assert.equal(handler({ request: request(path), peer: () => assert.fail() }), undefined)
}
assert.equal(hits.length, 0)
const marker = 'example-only-inert-identifier'
for (const path of ['/.env', '/.git/config', '/.aws/credentials']) {
  const response = await handler({ request: request(path), peer })
  assert.equal(response?.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const text = await response.text()
  assert.ok(text.includes(marker) && text.length < 128)
  const head = await handler({ request: request(path, { method: 'HEAD' }), peer })
  assert.equal(head?.status, 200)
  assert.equal(await head.text(), '')
}
const post = request('/.env?private', {
  method: 'POST', body: 'private',
  headers: {
    cookie: 'private', authorization: 'Bearer private', 'x-forwarded-for': '192.0.2.18',
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/123.0.2 private abcdef1234567890',
  },
})
assert.equal((await handler({ request: post, peer }))?.status, 404)
assert.deepEqual(hits.at(-1), {
  at: 0, source: peer(), path: '/.env', authorization: true, cookies: true, query: true, body: true,
  agent: 'Mozilla/5.0 X11 Linux x86_64 Chrome/123.0.2 [redacted]', marker: false, capped: false,
})
assert.equal(post.bodyUsed, false)
assert.equal(agentDescription('curl/8.1\r\nprivate\u0000Bun'), 'curl/8.1 [redacted] Bun')
assert.equal(agentDescription('curl/7 '.repeat(150)).length, 200)
for (const name of ['authorization', 'x-api-key']) {
  const headers = { [name]: name === 'authorization' ? 'Bearer ' + marker : marker, 'cf-connecting-ip': '2001:db8::1' }
  await handler({ request: request('/.env', { headers }), peer })
  assert.equal(hits.at(-1)?.marker, true)
  assert.equal(hits.at(-1)?.source, '2001:db8::1')
}
const burst = await Promise.all(Array.from({ length: 24 }, () => handler({ request: request('/.env'), peer })))
assert.equal(burst.filter(r => r?.status === 200).length, 22)
assert.equal(burst.filter(r => r?.status === 404).length, 2)
assert.equal(hits.at(-1)?.capped, true)
time += 60_000
assert.equal((await handler({ request: request('/.env'), peer }))?.status, 200)
const broken = decoyHandler({ append: async () => { throw new Error() }, now: () => time, failed: () => failures++ })
assert.equal((await broken({ request: request('/.env'), peer }))?.status, 404)
assert.equal(broken({ request: request('/api/health'), peer }), undefined)
assert.equal(failures, 1)

const directory = mkdtempSync(join(tmpdir(), 'decoys-'))
const env = { STATE_DIRECTORY: directory, DECOY_LISTEN_IP: '100.64.0.1', DECOY_READER_IP: '100.64.0.2', AGENTSPLIT_DECOYS: '1' }
assert.deepEqual(decoySettings(env), { directory, listen: env.DECOY_LISTEN_IP, reader: env.DECOY_READER_IP })
assert.equal(decoySettings({ ...env, DECOY_LISTEN_IP: '0.0.0.0' }), undefined)
assert.equal(decoySettings({ ...env, DECOY_READER_IP: env.DECOY_LISTEN_IP }), undefined)
const settings = { directory, listen: '127.0.0.1', reader: '127.0.0.1' }
const feed = 'http://127.0.0.1:18443/v1/summary'
const denied = summaryResponse({
  request: new Request(feed, { headers: { 'x-forwarded-for': settings.reader, 'cf-connecting-ip': settings.reader } }),
  peer: peer(), reader: settings.reader, summary: () => assert.fail(),
})
assert.equal(denied.status, 404)
try {
  for (const count of [1, 2]) {
    const service = startDecoys(settings)
    assert.ok(service)
    try {
      const response = await service.handle({ request: request('/.env'), peer })
      assert.equal(response?.status, 200)
      const result = await fetch(feed, { signal: AbortSignal.timeout(2000) })
      assert.equal(result.status, 200)
      const text = await result.text()
      assert.ok(!text.includes(peer()) && !text.includes('agent'))
      assert.match(text, new RegExp('"hits":' + count + ','))
    } finally {
      await service.stop()
    }
    assert.equal(startDecoys(decoySettings({ ...env, AGENTSPLIT_DECOYS: '0' })), undefined)
    await assert.rejects(fetch(feed, { signal: AbortSignal.timeout(2000) }))
    const log = openDecoyLog(directory)
    assert.equal(log.summary().hits, count)
    log.close()
  }
} finally {
  rmSync(directory, { recursive: true })
}
console.log('Decoy requests, log isolation, feed, off switch and restart passed')
