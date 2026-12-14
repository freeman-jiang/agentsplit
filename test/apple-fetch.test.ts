// The wrapper that sends Sign in with Apple's server calls through the relay (src/server/auth/apple-fetch.ts).
// A mistake here is silent until a sign-in: the relay secret sent to another host, a redirect mode lost,
// or an old relay still in effect after the settings change. test/db/apple.test.ts covers the calls
// that Better Auth and the app make.
import { expect, it } from 'vitest'
import { APPLE_RELAY_SECRET_HEADER, appleFetch, installAppleFetch } from '~/server/auth/apple-fetch'

const RELAY = { url: 'https://relay.example', secret: 'relay-secret-0123456789-0123456789' }

/** A network stand-in that records each call as the (url, init) that it gets. */
function network() {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  const base: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: input instanceof Request ? input.url : String(input), init })
      return new Response('ok')
    },
    { preconnect: () => {} },
  )
  return { calls, base }
}

const secretOf = (init: RequestInit | undefined) => new Headers(init?.headers).get(APPLE_RELAY_SECRET_HEADER)

it("sends a Request to Apple's endpoints with its method, headers, body and redirect mode", async () => {
  const { calls, base } = network()
  const form = { method: 'POST', body: 'code=c', headers: { 'content-type': 'application/x-www-form-urlencoded' } }
  await appleFetch({ base, relay: RELAY, timeoutMs: 1_000 })(new Request('https://appleid.apple.com/auth/token', form))
  await appleFetch({ base, relay: undefined, timeoutMs: 1_000 })(new Request('https://appleid.apple.com/auth/keys', { redirect: 'manual' }))
  const [relayed, direct] = calls
  expect(relayed).toMatchObject({ url: 'https://relay.example/auth/token', init: { method: 'POST', redirect: 'error' } })
  expect(secretOf(relayed?.init)).toBe(RELAY.secret)
  expect(new Headers(relayed?.init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded')
  expect(new TextDecoder().decode(relayed?.init?.body as ArrayBuffer)).toBe('code=c')
  expect(direct).toMatchObject({ url: 'https://appleid.apple.com/auth/keys', init: { method: 'GET', redirect: 'manual' } })
  expect(secretOf(direct?.init)).toBeNull()
})

it('passes every other request through unchanged, without the secret', async () => {
  const { calls, base } = network()
  const relayed = appleFetch({ base, relay: RELAY, timeoutMs: 1_000 })
  const init = { headers: { accept: 'application/json' } }
  for (const url of ['https://www.googleapis.com/oauth2/v3/certs', 'https://appleid.apple.com/auth/keys?x=1', 'https://appleid.apple.com/auth/authorize', 'https://relay.example/auth/keys'])
    await relayed(url, init)
  expect(calls.map((call) => call.url)).toEqual([
    'https://www.googleapis.com/oauth2/v3/certs',
    'https://appleid.apple.com/auth/keys?x=1',
    'https://appleid.apple.com/auth/authorize',
    'https://relay.example/auth/keys',
  ])
  expect(calls.every((call) => call.init === init)).toBe(true)
})

// apple.ts bounds its own token call more tightly, so the caller's signal must still abort the request.
it("keeps the caller's signal alongside the time limit, directly and through the relay", async () => {
  const { calls, base } = network()
  const caller = new AbortController()
  for (const relay of [undefined, RELAY]) await appleFetch({ base, relay, timeoutMs: 60_000 })('https://appleid.apple.com/auth/keys', { signal: caller.signal })
  expect(calls.map((call) => call.init?.signal?.aborted)).toEqual([false, false])
  caller.abort()
  expect(calls.map((call) => call.init?.signal?.aborted)).toEqual([true, true])
})

// A test spy or an instrumentation library may wrap the global fetch over an installed wrapper.
it('leaves only the latest install in effect when another wrapper hides an earlier one', async () => {
  const real = globalThis.fetch
  const { calls, base } = network()
  globalThis.fetch = base
  try {
    installAppleFetch({ relay: RELAY })
    const hidden = globalThis.fetch
    globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => hidden(input, init), { preconnect: hidden.preconnect })
    installAppleFetch({ relay: undefined })
    await fetch('https://appleid.apple.com/auth/keys')
    expect(calls.map((call) => [call.url, secretOf(call.init)])).toEqual([['https://appleid.apple.com/auth/keys', null]])
  } finally {
    globalThis.fetch = real
  }
})
