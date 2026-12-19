// The stored MCP answers (src/server/mcp/answers.ts). A wrong stored answer is
// silent: an agent gets another request's ID, another protocol's answer, or a
// gzip body that it cannot read, and the session fails on the client.
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createStaticAnswerStore, MAX_ANSWERS, staticAnswer } from '~/server/mcp/answers'
import { LEGACY } from '../kit/mcp'
import { MCP_URL, startHarness, type Harness } from './harness'

let h: Harness
let alice: Record<string, string>

beforeAll(async () => {
  h = await startHarness()
  await h.account('alice', { name: 'Alice' })
  alice = { 'x-api-key': await h.apiKey('alice') }
})
afterAll(() => h.close())

type Message = { readonly id?: string | number; readonly method: string; readonly params?: object }

/** One POST to the endpoint; the body as text, decoded when the answer is Brotli- or gzip-encoded. */
async function post(data: { message: Message; headers?: Record<string, string>; acceptEncoding?: string | undefined }) {
  const response = await h.fetch(
    new Request(MCP_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': LEGACY,
        ...(data.acceptEncoding ? { 'accept-encoding': data.acceptEncoding } : {}),
        ...(data.headers ?? alice),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...data.message }),
    }),
  )
  const bytes = new Uint8Array(await response.arrayBuffer())
  const encoding = response.headers.get('content-encoding')
  const decoded = encoding === 'br' ? brotliDecompressSync(bytes) : encoding === 'gzip' ? gunzipSync(bytes) : bytes
  const body = new TextDecoder().decode(decoded)
  // Legacy exchanges answer as one SSE event; `text` is its JSON.
  const text = body.match(/^data: (.*)$/m)?.[1] ?? body
  return { status: response.status, headers: response.headers, encoding, byteLength: bytes.byteLength, body, text }
}

const initialize = (protocolVersion: string): object => ({ protocolVersion, capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.314' } })

describe('stored MCP answers', () => {
  it.each([
    ['tools/list', {}],
    ['initialize', initialize(LEGACY)],
  ])('answer %s again with the SDK’s result and the caller’s own ID, plain, gzipped or Brotli', async (method, params) => {
    const first = await post({ message: { id: 1, method, params } })
    expect(first.status).toBe(200)
    const sdk = JSON.parse(first.text) as { id: unknown; result: unknown }
    expect(sdk.id).toBe(1)
    for (const [id, acceptEncoding, expectedEncoding] of [
      [1, 'br, gzip', 'br'],
      [2, 'br, gzip', 'br'],
      ['next', 'br, gzip', 'br'],
      ['next', 'gzip', 'gzip'],
      [7, undefined, null],
      [123456789, 'gzip, br;q=0', 'gzip'],
    ] as const) {
      const again = await post({ message: { id, method, params }, acceptEncoding })
      expect(again.status).toBe(200)
      expect(again.encoding).toBe(expectedEncoding)
      expect(JSON.parse(again.text)).toEqual({ ...sdk, id })
      // The same framing as the SDK's answer around the JSON.
      expect(again.body.replace(again.text, '')).toBe(first.body.replace(first.text, ''))
      expect(again.headers.get('content-type')).toBe(first.headers.get('content-type'))
      expect(again.headers.get('cache-control')).toBe('no-store')
      expect(again.headers.get('vary')).toBe('Accept-Encoding')
    }
  })

  it('keep the answers of other protocol versions and messages apart', async () => {
    const versions = ['2025-03-26', '2025-06-18', '2025-03-26']
    for (const [n, protocolVersion] of versions.entries()) {
      const r = await post({ message: { id: n, method: 'initialize', params: initialize(protocolVersion) } })
      expect((JSON.parse(r.text) as { result: { protocolVersion: string } }).result.protocolVersion).toBe(protocolVersion)
    }
    // An initialize without its required fields is the SDK's error each time, never a stored answer.
    for (const id of [1, 2]) {
      const r = await post({ message: { id, method: 'initialize', params: {} } })
      expect(JSON.parse(r.text)).toMatchObject({ id, error: expect.objectContaining({ code: expect.any(Number) }) })
    }
  })

  it('answer notifications/initialized with the SDK’s empty 202 each time', async () => {
    for (let i = 0; i < 2; i++) {
      const r = await post({ message: { method: 'notifications/initialized' } })
      expect(r.status).toBe(202)
      expect(r.text).toBe('')
    }
  })

  it('still authenticate the caller first', async () => {
    await post({ message: { id: 1, method: 'tools/list' } })
    const anonymous = await post({ message: { id: 2, method: 'tools/list' }, headers: {} })
    expect(anonymous.status).toBe(401)
    const wrong = await post({ message: { id: 3, method: 'tools/list' }, headers: { 'x-api-key': 'agentsplit_wrong' } })
    expect(wrong.status).toBe(401)
  })

  it('ask the SDK once per message and headers, in either answer form', async () => {
    for (const [type, frame] of [['text/event-stream', (json: string) => `event: message\ndata: ${json}\n\n`], ['application/json', (json: string) => json]] as const) {
      let calls = 0
      const serve = async () => {
        calls++
        return new Response(frame(JSON.stringify({ result: { tools: [{ name: 'x'.repeat(2000) }] }, jsonrpc: '2.0', id: 1 })), { headers: { 'content-type': type } })
      }
      const request = (version: string) =>
        new Request(MCP_URL, { method: 'POST', headers: { accept: type, 'content-type': 'application/json', 'mcp-protocol-version': version, 'accept-encoding': 'gzip' } })
      const body = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/list', params: {} })
      for (const id of [1, 2, 3]) await staticAnswer({ request: request(LEGACY), body: body(id), serve })
      expect(calls).toBe(1)
      const other = await staticAnswer({ request: request('2025-03-26'), body: body(4), serve })
      expect(calls).toBe(2)
      expect(other.headers.get('content-encoding')).toBeNull()
      const stored = await staticAnswer({ request: request('2025-03-26'), body: body(5), serve })
      expect(calls).toBe(2)
      expect(stored.headers.get('content-encoding')).toBe('gzip')
      expect(new TextDecoder().decode(gunzipSync(new Uint8Array(await stored.arrayBuffer())))).toBe(frame(JSON.stringify({ result: { tools: [{ name: 'x'.repeat(2000) }] }, jsonrpc: '2.0', id: 5 })))
      const brotliRequest = new Request(MCP_URL, {
        method: 'POST',
        headers: { accept: type, 'content-type': 'application/json', 'mcp-protocol-version': '2025-03-26', 'accept-encoding': 'br, gzip' },
      })
      const storedBr = await staticAnswer({ request: brotliRequest, body: body(6), serve })
      expect(calls).toBe(2)
      expect(storedBr.headers.get('content-encoding')).toBe('br')
      expect(new TextDecoder().decode(brotliDecompressSync(new Uint8Array(await storedBr.arrayBuffer())))).toBe(
        frame(JSON.stringify({ result: { tools: [{ name: 'x'.repeat(2000) }] }, jsonrpc: '2.0', id: 6 })),
      )
    }
  })

  it('skips pre-compression and returns serve() directly once the store reaches MAX_ANSWERS', async () => {
    expect(MAX_ANSWERS).toBe(64)
    const answer = createStaticAnswerStore({ maxAnswers: 2 })
    const makeRequest = (version: string) =>
      new Request(MCP_URL, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'mcp-protocol-version': version, 'accept-encoding': 'br, gzip' },
      })
    const makeBody = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/list', params: {} })
    const payload = (id: number) => JSON.stringify({ result: { tools: [{ name: 't'.repeat(2000) }] }, jsonrpc: '2.0', id })

    let calls = 0
    const serve = (id: number) => {
      const raw = new Response(payload(id), { headers: { 'content-type': 'application/json' } })
      return {
        raw,
        fn: async () => {
          calls++
          return raw
        },
      }
    }

    // Fill the store to capacity with two distinct protocol versions.
    await answer({ request: makeRequest('2025-03-26'), body: makeBody(1), serve: serve(1).fn })
    await answer({ request: makeRequest('2025-06-18'), body: makeBody(2), serve: serve(2).fn })
    expect(calls).toBe(2)

    // A third distinct key hits the cap: must return serve()'s Response untouched without consuming/pre-compressing it.
    const third = serve(3)
    const overflow = await answer({ request: makeRequest('2026-01-01'), body: makeBody(3), serve: third.fn })
    expect(calls).toBe(3)
    expect(overflow).toBe(third.raw)
    expect(overflow.bodyUsed).toBe(false)
    expect(await overflow.text()).toBe(payload(3))

    // Repeating the uncached key still calls serve() (store did not grow), while a stored key still hits cache.
    const fourth = serve(4)
    const overflowAgain = await answer({ request: makeRequest('2026-01-01'), body: makeBody(4), serve: fourth.fn })
    expect(calls).toBe(4)
    expect(overflowAgain).toBe(fourth.raw)

    const cached = await answer({ request: makeRequest('2025-03-26'), body: makeBody(5), serve: serve(5).fn })
    expect(calls).toBe(4)
    expect(cached.headers.get('content-encoding')).toBe('br')
    expect(new TextDecoder().decode(brotliDecompressSync(new Uint8Array(await cached.arrayBuffer())))).toBe(payload(5))

    // Concurrent race for the last slot: the second waiter also skips toStored once the first fills the store.
    const raceStore = createStaticAnswerStore({ maxAnswers: 1 })
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const firstRaw = new Response(payload(10), { headers: { 'content-type': 'application/json' } })
    const secondRaw = new Response(payload(11), { headers: { 'content-type': 'application/json' } })
    const firstPromise = raceStore({
      request: makeRequest('2025-03-26'),
      body: makeBody(10),
      serve: () => new Promise((resolve) => (releaseFirst = () => resolve(firstRaw))),
    })
    const secondPromise = raceStore({
      request: makeRequest('2025-06-18'),
      body: makeBody(11),
      serve: () => new Promise((resolve) => (releaseSecond = () => resolve(secondRaw))),
    })
    releaseFirst()
    await firstPromise
    releaseSecond()
    const racedSecond = await secondPromise
    expect(racedSecond).toBe(secondRaw)
    expect(racedSecond.bodyUsed).toBe(false)
  })
})
