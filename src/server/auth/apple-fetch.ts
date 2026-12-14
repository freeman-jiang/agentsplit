// The way the server process reaches Sign in with Apple's three server
// endpoints. Better Auth's Apple provider calls the global fetch for Apple's
// keys and token endpoint, with no timeout and no way to pass a fetch of its
// own, and the app's own calls (apple.ts) use the global fetch too. So
// installAppleFetch wraps the global fetch once, when Apple sign-in starts.
// Each request to one of APPLE_PATHS on Apple then gets a time limit, and with a
// relay (APPLE_PROXY_URL) it goes to the relay with the relay's secret. Every
// other request passes unchanged. DEPLOYMENT.md ("Sign in with Apple from an
// IPv6-only host") says when a host needs the relay.
import type { AppleRelay } from '../core/config'

export const APPLE_ORIGIN = 'https://appleid.apple.com'
/** The endpoints that the server calls, by exact URL. The authorize page is a browser redirect, not a fetch. */
const APPLE_PATHS: ReadonlySet<string> = new Set(['/auth/keys', '/auth/token', '/auth/revoke'])
/** The relay refuses a request without this header (403) and never sends it on to Apple. */
export const APPLE_RELAY_SECRET_HEADER = 'x-apple-relay-secret'
/** Apple gets this long per request, so a host that cannot reach Apple fails the sign-in in seconds, not minutes. */
export const APPLE_FETCH_TIMEOUT_MS = 10_000

const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input))

/** The path of one of Apple's endpoints, or undefined for every other URL. */
function applePath(input: RequestInfo | URL): string | undefined {
  const url = urlOf(input)
  if (!URL.canParse(url)) return undefined
  const { origin, pathname, search, hash } = new URL(url)
  return origin === APPLE_ORIGIN && search === '' && hash === '' && APPLE_PATHS.has(pathname) ? pathname : undefined
}

/** The request as an init, so the call keeps the (url, init) form that a string URL has. */
async function initOf(input: RequestInfo | URL, init: RequestInit | undefined): Promise<RequestInit> {
  if (!(input instanceof Request)) return init ?? {}
  const request = new Request(input, init)
  const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer()
  return { method: request.method, headers: request.headers, body, signal: request.signal, redirect: request.redirect }
}

/**
 * `base` with Apple's endpoints bounded by `timeoutMs`, and sent to `relay`
 * when one is given. A relayed request follows no redirect, so the secret
 * reaches no other host.
 */
export function appleFetch(data: { base: typeof fetch; relay: AppleRelay | undefined; timeoutMs: number }): typeof fetch {
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = applePath(input)
    if (path === undefined) return data.base(input, init)
    const sent = await initOf(input, init)
    const timeout = AbortSignal.timeout(data.timeoutMs)
    const signal = sent.signal ? AbortSignal.any([sent.signal, timeout]) : timeout
    if (data.relay === undefined) return data.base(`${APPLE_ORIGIN}${path}`, { ...sent, signal })
    const headers = new Headers(sent.headers)
    headers.set(APPLE_RELAY_SECRET_HEADER, data.relay.secret)
    return data.base(`${data.relay.url}${path}`, { ...sent, headers, signal, redirect: 'error' })
  }
  return Object.assign(wrapped, { preconnect: data.base.preconnect })
}

/** The latest install: the fetch that its wrapper wraps, so a second install replaces the wrapper instead of wrapping it. */
let installed: { readonly base: typeof fetch; readonly wrapper: typeof fetch } | undefined

/**
 * Replaces the global fetch with appleFetch for `relay`. `timeoutMs` is for tests.
 * An earlier wrapper that another wrapper hides (a test spy, an instrumentation
 * library) passes every request through unchanged, so only the latest settings apply.
 */
export function installAppleFetch(data: { relay: AppleRelay | undefined; timeoutMs?: number }): void {
  const base = installed !== undefined && globalThis.fetch === installed.wrapper ? installed.base : globalThis.fetch
  const apple = appleFetch({ base, relay: data.relay, timeoutMs: data.timeoutMs ?? APPLE_FETCH_TIMEOUT_MS })
  const wrapper: typeof fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => (installed?.wrapper === wrapper ? apple(input, init) : base(input, init)),
    { preconnect: base.preconnect },
  )
  installed = { base, wrapper }
  globalThis.fetch = wrapper
}
