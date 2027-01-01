// The wrapper that sends Sign in with Apple's server calls through the relay (src/server/auth/apple-fetch.ts).
// A mistake here is silent until a sign-in: the relay secret sent to another host, a redirect mode lost,
// or an old relay still in effect after the settings change. test/db/apple.test.ts covers the calls
// that Better Auth and the app make.
import { expect, it, vi } from 'vitest'
import { APPLE_KEYS_MS, APPLE_KEYS_RETRY_MS, APPLE_RELAY_SECRET_HEADER, appleFetch, installAppleFetch } from '~/server/auth/apple-fetch'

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
  for (const relay of [undefined, RELAY]) await appleFetch({ base, relay, timeoutMs: 60_000 })('https://appleid.apple.com/auth/token', { method: 'POST', signal: caller.signal })
  expect(calls.map((call) => call.init?.signal?.aborted)).toEqual([false, false])
  caller.abort()
  expect(calls.map((call) => call.init?.signal?.aborted)).toEqual([true, true])
})

const KEYS = 'https://appleid.apple.com/auth/keys'

// The other checks wait for the same request.
it("does not end the request for Apple's keys when one caller gives up", async () => {
  const { calls, base } = network()
  const caller = new AbortController()
  await appleFetch({ base, relay: RELAY, timeoutMs: 60_000 })(KEYS, { signal: caller.signal })
  caller.abort()
  expect(calls.map((call) => call.init?.signal?.aborted)).toEqual([false])
})

/** Apple's keys behind the wrapper, with a clock that the test moves. `answer` is what Apple does next. */
function keys() {
  const state = { now: 0, asked: 0, answer: (): Promise<Response> => Promise.resolve(Response.json({ keys: ['first'] })) }
  const base: typeof fetch = Object.assign(
    async () => {
      state.asked++
      return state.answer()
    },
    { preconnect: () => {} },
  )
  const ask = appleFetch({ base, relay: RELAY, timeoutMs: 10_000, now: () => state.now })
  return { state, check: () => ask(KEYS, { redirect: 'manual' }) }
}

// The number of checks must not set the number of requests, and a key that Apple adds must still arrive.
it("asks for Apple's keys once for all checks of 30 seconds, and then sees a new key", async () => {
  const { state, check } = keys()
  const together = await Promise.all(Array.from({ length: 50 }, check))
  expect(await Promise.all(together.map((response) => response.json()))).toEqual(together.map(() => ({ keys: ['first'] })))
  state.answer = () => Promise.resolve(Response.json({ keys: ['first', 'second'] }))
  state.now = APPLE_KEYS_MS - 1
  expect(await (await check()).json()).toEqual({ keys: ['first'] })
  expect(state.asked).toBe(1)
  state.now = APPLE_KEYS_MS
  expect(await (await check()).json()).toEqual({ keys: ['first', 'second'] })
  expect(state.asked).toBe(2)
})

it.each([
  ['an error status', 504, () => Promise.resolve(new Response('busy', { status: 504 }))],
  ['a status without a body', 204, () => Promise.resolve(new Response(null, { status: 204 }))],
  ['no answer', 'rejected', () => Promise.reject(new TypeError('refused'))],
])('asks again soon after %s, but not for each check', async (_, seen, failure) => {
  const { state, check } = keys()
  const good = state.answer
  state.answer = failure
  const failed = await Promise.allSettled(Array.from({ length: 50 }, check))
  expect(new Set(failed.map((result) => (result.status === 'fulfilled' ? result.value.status : result.status)))).toEqual(new Set([seen]))
  state.answer = good
  state.now = APPLE_KEYS_RETRY_MS - 1
  await Promise.allSettled([check()])
  expect(state.asked).toBe(1)
  state.now = APPLE_KEYS_RETRY_MS
  expect(await (await check()).json()).toEqual({ keys: ['first'] })
})

// Every Apple sign-in would wait behind a request that never ends.
it('leaves a request that outlives its time limit behind', async () => {
  const { state, check } = keys()
  const good = state.answer
  const late = Promise.withResolvers<Response>()
  state.answer = () => late.promise
  const waiting = check()
  await vi.waitFor(() => expect(state.asked).toBe(1))
  state.answer = good
  state.now = 10_000
  expect(await (await check()).json()).toEqual({ keys: ['first'] })
  expect(state.asked).toBe(2)
  // Its late answer reaches its own caller, and does not keep the newer answer for longer.
  state.now = 20_000
  late.resolve(Response.json({ keys: ['late'] }))
  expect(await (await waiting).json()).toEqual({ keys: ['late'] })
  expect(await (await check()).json()).toEqual({ keys: ['first'] })
  state.now = 10_000 + APPLE_KEYS_MS
  await check()
  expect(state.asked).toBe(3)
})

it('sends each code exchange and each revocation, also when two are alike', async () => {
  const { calls, base } = network()
  const relayed = appleFetch({ base, relay: RELAY, timeoutMs: 1_000 })
  for (const path of ['token', 'token', 'revoke', 'revoke']) await relayed(`https://appleid.apple.com/auth/${path}`, { method: 'POST', body: 'same=1' })
  expect(calls).toHaveLength(4)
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
