// Sign in with Apple and account linking, through the app. Apple's keys,
// token endpoint and revoke endpoint are local stand-ins, and so are
// Google's keys. Each failure here is silent in development: a second
// account with the same person's email, a stranger who takes over an
// account, a notification that nobody checks, a token readable in a database
// dump, or a token that stays live at Apple after the account is gone.
import { and, eq, sql } from 'drizzle-orm'
import { exportPKCS8, generateKeyPair } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as auth from '../../db/schema/auth'
import { APPLE_MANUAL_REVOKE } from '~/shared/account'
import { APPLE_ISSUER, APPLE_REVOKE_URL, APPLE_TOKEN_URL, appleRevoker, startAppleSignIn, type AppleSignIn } from '~/server/auth/apple'
import { APPLE_FETCH_TIMEOUT_MS, APPLE_RELAY_SECRET_HEADER, installAppleFetch } from '~/server/auth/apple-fetch'
import { accessText } from '~/server/activity'
import { sessionPrincipal } from '~/server/auth/session'
import { openToken, protectStoredTokens, sealToken } from '~/server/auth/stored-tokens'
import { makeDb } from '~/server/core/db'
import { deleteAccountCommand } from '~/server/main/admin-commands'
import { getGroupDetails } from '~/server/groups'
import { contacts, displayNames } from '~/server/people'
import { participantNameOf } from '~/shared/groups'
import { LIMITS } from '~/shared/limits'
import { BASE, SECRET, testSettings } from '../kit/config'
import { startHarness, testApp, webRpc, type Harness } from './harness'

const SERVICES_ID = 'test.services'
const BUNDLE_ID = 'test.bundle'
const GOOGLE_WEB = 'test-google'
const GOOGLE_IOS = 'test-google-ios'
const KEYS_URL = `${APPLE_ISSUER}/auth/keys`
const GOOGLE_KEYS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const RELAY = 'https://apple-relay.example'
const RELAY_SECRET = 'relay-secret-0123456789-0123456789-0123456789'

let h: Harness
let apple: AppleSignIn
/** Apple's and Google's signing keys, as stand-ins. A third key plays a forger. */
let appleKey: CryptoKeyPair
let googleKey: CryptoKeyPair
let forgerKey: CryptoKeyPair

type Recorded = { url: string; body: URLSearchParams }
/** The requests that reached Apple's token and revoke endpoints. */
const appleCalls: Recorded[] = []
/** What Apple's token and revoke endpoints answer next. */
/** The token endpoint gets the request's abort signal, so a stand-in can hang until it fires. */
let tokenAnswer: (signal: AbortSignal | null) => Response | Promise<Response> = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
let revokeAnswer: (body: URLSearchParams) => Response = () => new Response(null, { status: 200 })
/** What Apple's keys endpoint answers next; it gets the request's abort signal too. */
let keysAnswer: (signal: AbortSignal | null) => Response | Promise<Response>
const answerKeys = () => {
  keysAnswer = () => Response.json(appleJwks)
}
let appleJwks: { keys: object[] }
/** Each request that left for Apple or for the relay, with the relay secret and redirect mode it carried. */
const outbound: { url: string; relaySecret: string | null; redirect: RequestRedirect | undefined }[] = []
/** The relay secret of each request for Google's keys. */
const googleSecrets: (string | null)[] = []
/** A stand-in that answers when `signal` fires, as a host that cannot reach Apple does; without a signal it waits forever. */
const unanswered = (signal: AbortSignal | null) =>
  new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const rsa = () =>
  crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
const publicJwk = async (keys: CryptoKeyPair, kid: string) => ({ ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid, alg: 'RS256', use: 'sig' })

/** A JWT that `keys` signs with RS256. */
async function jwt(data: { keys: CryptoKeyPair; kid: string; claims: object }) {
  const unsigned = `${part({ alg: 'RS256', kid: data.kid, typ: 'JWT' })}.${part(data.claims)}`
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', data.keys.privateKey, new TextEncoder().encode(unsigned))
  return `${unsigned}.${Buffer.from(signature).toString('base64url')}`
}

const sha256Hex = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex')
const RAW_NONCE = 'raw-nonce-from-the-app'

/** An Apple ID token, as the app or the web flow gets it: Apple puts the SHA-256 of the app's nonce in it. */
async function appleIdToken(data: { sub: string; email?: string; verified?: boolean; audience?: string }) {
  const now = Math.floor(Date.now() / 1000)
  return jwt({
    keys: appleKey,
    kid: 'apple-key',
    claims: {
      iss: APPLE_ISSUER,
      aud: data.audience ?? BUNDLE_ID,
      sub: data.sub,
      iat: now,
      exp: now + 600,
      nonce: await sha256Hex(RAW_NONCE),
      ...(data.email ? { email: data.email, email_verified: String(data.verified ?? true) } : {}),
    },
  })
}

async function googleIdToken(data: { sub: string; email: string; verified?: boolean; audience?: string }) {
  const now = Math.floor(Date.now() / 1000)
  return jwt({
    keys: googleKey,
    kid: 'google-key',
    claims: {
      iss: 'https://accounts.google.com',
      aud: data.audience ?? GOOGLE_WEB,
      sub: data.sub,
      iat: now,
      exp: now + 600,
      nonce: RAW_NONCE,
      email: data.email,
      email_verified: data.verified ?? true,
      name: 'Google Name',
    },
  })
}

type Send = (request: Request) => Promise<Response>

/** A native ID-token sign-in through the whole app, as the iPhone app sends it. `send` is another app on the same database. */
async function signInWith(data: {
  provider: 'apple' | 'google'
  token: string
  name?: { firstName: string; lastName: string }
  /** The nonce to send; RAW_NONCE when not given, none when null. */
  nonce?: string | null
  send?: Send
}) {
  await h.withDb((db) => db.delete(auth.rateLimit))
  const response = await (data.send ?? h.fetch)(
    new Request(`${BASE}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({
        provider: data.provider,
        idToken: { token: data.token, ...(data.nonce === null ? {} : { nonce: data.nonce ?? RAW_NONCE }), ...(data.name ? { user: { name: data.name } } : {}) },
      }),
    }),
  )
  const cookie = response.headers
    .getSetCookie()
    .find((c) => c.startsWith('better-auth.session_token='))
    ?.split(';')[0]
  const body = (await response.json()) as { user?: { id: string }; message?: string }
  return { status: response.status, cookie: cookie ?? null, userId: body.user?.id ?? null, message: body.message ?? null }
}

/** A Google user who signed in on the web before Apple existed. */
async function googleUser(data: { sub: string; email: string; name: string }) {
  const userId = `user-${data.sub}`
  const now = new Date()
  await h.withDb(async (db) => {
    await db.insert(auth.user).values({ id: userId, name: data.name, email: data.email, emailVerified: true, createdAt: now, updatedAt: now })
    await db.insert(auth.account).values({ id: `acct-${data.sub}`, accountId: data.sub, providerId: 'google', userId, createdAt: now, updatedAt: now })
  })
  return userId
}

const usersWithEmail = (email: string) => h.withDb((db) => db.select({ id: auth.user.id, name: auth.user.name, email: auth.user.email }).from(auth.user).where(eq(auth.user.email, email)))
const appleRows = (userId: string) =>
  h.withDb((db) => db.select().from(auth.account).where(and(eq(auth.account.userId, userId), eq(auth.account.providerId, 'apple'))))
const sessionCount = async (userId: string) => (await h.withDb((db) => db.select().from(auth.session).where(eq(auth.session.userId, userId)))).length
const accountRows = (userId: string) =>
  h.withDb((db) =>
    db
      .select({
        providerId: auth.account.providerId,
        accountId: auth.account.accountId,
        accessToken: auth.account.accessToken,
        idToken: auth.account.idToken,
        refreshToken: auth.account.refreshToken,
        appleTokenClient: auth.account.appleTokenClient,
      })
      .from(auth.account)
      .where(eq(auth.account.userId, userId))
      .orderBy(auth.account.providerId),
  )
const principalOf = (cookie: string) => h.withDb((db) => sessionPrincipal(db, { cookie, secret: SECRET, baseUrl: BASE }))

/** The cookies of `responses`, later ones first, as a browser sends them back. */
const cookiesOf = (...responses: Response[]) => {
  const jar = new Map<string, string>()
  for (const response of responses)
    for (const line of response.headers.getSetCookie()) {
      const [pair = ''] = line.split(';')
      const name = pair.slice(0, pair.indexOf('='))
      if (pair.endsWith('=')) jar.delete(name)
      else jar.set(name, pair)
    }
  return [...jar.values()].join('; ')
}

/** Apple's token answer for the web flow: an ID token for the Services ID, and a refresh token. */
async function webTokens(data: { sub: string; email: string; refreshToken: string; verified?: boolean }) {
  const now = Math.floor(Date.now() / 1000)
  const idToken = await jwt({
    keys: appleKey,
    kid: 'apple-key',
    claims: { iss: APPLE_ISSUER, aud: SERVICES_ID, sub: data.sub, iat: now, exp: now + 600, email: data.email, email_verified: String(data.verified ?? true) },
  })
  return () => Response.json({ access_token: `access-${data.sub}`, refresh_token: data.refreshToken, id_token: idToken, token_type: 'bearer', expires_in: 3600 })
}

/**
 * Apple's web flow through the app, as a browser runs it: the start (a sign-in,
 * or a link with the session `cookie`), Apple's form POST from its own origin
 * without cookies, and the GET that Better Auth redirects it to.
 */
async function webApple(data: { name?: { firstName: string; lastName: string }; cookie?: string }) {
  await h.withDb((db) => db.delete(auth.rateLimit))
  const link = data.cookie !== undefined
  const start = await h.fetch(
    new Request(`${BASE}/api/auth/${link ? 'link-social' : 'sign-in/social'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE, ...(link ? { cookie: data.cookie } : {}) },
      body: JSON.stringify({ provider: 'apple', callbackURL: link ? '/settings' : '/' }),
    }),
  )
  const { url } = (await start.json()) as { url: string }
  const authorize = new URL(url)
  expect(authorize.origin).toBe(APPLE_ISSUER)
  const form = new URLSearchParams({ code: 'web-code', state: authorize.searchParams.get('state') ?? '' })
  if (data.name) form.set('user', JSON.stringify({ name: data.name, email: 'ignored@example.com' }))
  const posted = await h.fetch(
    new Request(`${BASE}/api/auth/callback/apple`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: APPLE_ISSUER }, body: form }),
  )
  expect(posted.status).toBe(302)
  const cookie = [data.cookie, cookiesOf(start)].filter(Boolean).join('; ')
  const done = await h.fetch(new Request(new URL(posted.headers.get('location') ?? '', BASE), { headers: { cookie } }))
  const session = done.headers.getSetCookie().find((c) => c.startsWith('better-auth.session_token='))?.split(';')[0] ?? null
  return { status: done.status, location: done.headers.get('location'), cookie: session }
}

/** One RPC answer of `send`, without a session. */
async function publicRpc(send: Send, tag: string) {
  const response = await send(
    new Request(`${BASE}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify([{ _tag: 'Request', id: '1', tag, payload: null, headers: [] }]),
    }),
  )
  const messages = (await response.json()) as { _tag: string; exit?: { _tag: string; value?: unknown } }[]
  return messages.find((m) => m._tag === 'Exit')?.exit
}

beforeAll(async () => {
  ;[appleKey, googleKey, forgerKey] = await Promise.all([rsa(), rsa(), rsa()])
  const ec = await generateKeyPair('ES256', { extractable: true })
  appleJwks = { keys: [await publicJwk(appleKey, 'apple-key')] }
  answerKeys()
  const googleJwks = { keys: [await publicJwk(googleKey, 'google-key')] }
  const realFetch = globalThis.fetch
  // The network, under the fetch that Apple sign-in installs: Apple's endpoints, the relay in front of them, and Google's keys.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const sent = input instanceof Request ? input.url : String(input)
    const target = new URL(sent)
    const toApple = target.origin === APPLE_ISSUER || target.origin === RELAY
    const relaySecret = new Headers(input instanceof Request ? input.headers : init?.headers).get(APPLE_RELAY_SECRET_HEADER)
    if (toApple) outbound.push({ url: sent, relaySecret, redirect: init?.redirect })
    // The relay answers as Apple does, and only with its secret, as the Worker does.
    if (target.origin === RELAY && relaySecret !== RELAY_SECRET) return new Response(null, { status: 403 })
    const url = target.origin === RELAY ? `${APPLE_ISSUER}${target.pathname}` : sent
    if (url === KEYS_URL) return keysAnswer(init?.signal ?? null)
    if (url === GOOGLE_KEYS_URL) {
      googleSecrets.push(relaySecret)
      return Response.json(googleJwks)
    }
    if (url === APPLE_TOKEN_URL || url === APPLE_REVOKE_URL) {
      const body = new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : String(init?.body ?? ''))
      appleCalls.push({ url, body })
      return url === APPLE_TOKEN_URL ? tokenAnswer(init?.signal ?? null) : revokeAnswer(body)
    }
    // Nothing else of Apple's or the relay's may reach the real network.
    if (toApple) throw new Error(`Unexpected request to ${sent}`)
    return realFetch(input, init)
  })
  // Started after the stand-in, so Apple's calls go through the fetch that the start installs, as in the server.
  apple = await startAppleSignIn({
    settings: { teamId: 'TEAMID0000', keyId: 'KEYID00000', privateKey: await exportPKCS8(ec.privateKey), servicesId: SERVICES_ID, bundleId: BUNDLE_ID },
    now: new Date(),
  })
  h = await startHarness({ apple })
})
afterEach(() => {
  appleCalls.length = 0
  outbound.length = 0
  googleSecrets.length = 0
  tokenAnswer = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
  answerKeys()
})
afterAll(async () => {
  vi.restoreAllMocks()
  await h.close()
})

describe('new Apple users', () => {
  it('get a session that the RPC check accepts, and a token without an email makes no account', async () => {
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-new', email: 'new-apple@example.com' }), name: { firstName: 'Ann', lastName: 'Apple' } })
    expect(signedIn).toMatchObject({ status: 200 })
    const principal = await h.withDb((db) => sessionPrincipal(db, { cookie: signedIn.cookie, secret: SECRET, baseUrl: BASE }))
    expect(principal).toMatchObject({ userId: signedIn.userId, email: 'new-apple@example.com', name: 'Ann Apple' })

    const before = await h.withDb((db) => db.select({ id: auth.user.id }).from(auth.user))
    const noEmail = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-no-email' }) })
    expect(noEmail).toMatchObject({ status: 401, cookie: null })
    expect(await h.withDb((db) => db.select({ id: auth.user.id }).from(auth.user))).toHaveLength(before.length)
  })

  it('refuses a returning Apple user whose token has no email: Better Auth asks for the email before it looks up the account', async () => {
    const first = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-returning', email: 'returning@example.com' }) })
    expect(first.status).toBe(200)
    // Apple puts the email in each ID token once the person shared it, so this is a guard, not the usual path.
    expect(await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-returning' }) })).toMatchObject({ status: 401, cookie: null })
  })
})

describe('linking', () => {
  it('links a verified Apple email to the Google account with that email, and keeps its name and email', async () => {
    const userId = await googleUser({ sub: 'g-link', email: 'link-me@example.com', name: 'Lin Google' })
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-link', email: 'link-me@example.com' }), name: { firstName: 'Other', lastName: 'Name' } })
    expect(signedIn).toMatchObject({ status: 200, userId })
    expect(await usersWithEmail('link-me@example.com')).toEqual([{ id: userId, name: 'Lin Google', email: 'link-me@example.com' }])
    expect((await appleRows(userId)).map((row) => row.accountId)).toEqual(['apple-link'])
  })

  it('links a verified Google email to the Apple account with that email, so either provider opens one account', async () => {
    const first = await signInWith({
      provider: 'apple',
      token: await appleIdToken({ sub: 'apple-first', email: 'apple-first@example.com' }),
      name: { firstName: 'Ari', lastName: 'Apple' },
    })
    expect(first.status).toBe(200)
    const second = await signInWith({ provider: 'google', token: await googleIdToken({ sub: 'g-second', email: 'apple-first@example.com' }) })
    expect(second).toMatchObject({ status: 200, userId: first.userId })
    // The link keeps the account's own name, not the "Google Name" of the token.
    expect(await principalOf(second.cookie ?? '')).toMatchObject({ userId: first.userId, name: 'Ari Apple', email: 'apple-first@example.com' })
    expect(await usersWithEmail('apple-first@example.com')).toHaveLength(1)
    expect((await accountRows(first.userId ?? '')).map((row) => [row.providerId, row.accountId])).toEqual([
      ['apple', 'apple-first'],
      ['google', 'g-second'],
    ])
  })

  it("links Apple's web form POST with a verified email to the Google account with that email", async () => {
    const userId = await googleUser({ sub: 'g-web-link', email: 'web-link@example.com', name: 'Wes Google' })
    tokenAnswer = await webTokens({ sub: 'apple-web-link', email: 'web-link@example.com', refreshToken: 'refresh-of-web-link' })
    const signedIn = await webApple({})
    expect(signedIn).toMatchObject({ status: 302, location: '/' })
    expect(await principalOf(signedIn.cookie ?? '')).toMatchObject({ userId, name: 'Wes Google' })
    expect(await usersWithEmail('web-link@example.com')).toHaveLength(1)
    const [row] = (await accountRows(userId)).filter((account) => account.providerId === 'apple')
    expect(row).toMatchObject({ accountId: 'apple-web-link', accessToken: null, idToken: null, appleTokenClient: 'web' })
    expect(await openToken({ secret: SECRET, stored: row?.refreshToken ?? '' })).toEqual({ state: 'sealed', token: 'refresh-of-web-link' })
  })

  it("never links Apple's web form POST with an unverified email to an existing account", async () => {
    const userId = await googleUser({ sub: 'g-web-victim', email: 'web-victim@example.com', name: 'Victim' })
    tokenAnswer = await webTokens({ sub: 'apple-web-attacker', email: 'web-victim@example.com', refreshToken: 'refresh-of-attacker', verified: false })
    const signedIn = await webApple({})
    expect(signedIn).toMatchObject({ status: 302, cookie: null })
    expect(new URL(signedIn.location ?? '', BASE).searchParams.get('error')).toBe('account_not_linked')
    expect(await sessionCount(userId)).toBe(0)
    expect(await appleRows(userId)).toEqual([])
    expect(await usersWithEmail('web-victim@example.com')).toHaveLength(1)
  })

  it('makes a separate account for a relay address, never a second account with an existing email', async () => {
    const userId = await googleUser({ sub: 'g-relay', email: 'relay-owner@example.com', name: 'Rae Google' })
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-relay', email: 'abc123@privaterelay.appleid.com' }) })
    expect(signedIn.status).toBe(200)
    expect(signedIn.userId).not.toBe(userId)
    expect(await usersWithEmail('relay-owner@example.com')).toHaveLength(1)
    expect(await appleRows(userId)).toEqual([])
  })

  it.each(['apple', 'google'] as const)('never links an unverified %s email to an existing account', async (provider) => {
    const email = `takeover-${provider}@example.com`
    const userId = await googleUser({ sub: `g-victim-${provider}`, email, name: 'Victim' })
    const token =
      provider === 'apple'
        ? await appleIdToken({ sub: 'apple-attacker', email, verified: false })
        : await googleIdToken({ sub: 'google-attacker', email, verified: false })
    expect(await signInWith({ provider, token })).toMatchObject({ status: 401, cookie: null })
    const accounts = await h.withDb((db) => db.select({ accountId: auth.account.accountId }).from(auth.account).where(eq(auth.account.userId, userId)))
    expect(accounts).toEqual([{ accountId: `g-victim-${provider}` }])
  })
})

describe('linking with Apple off', () => {
  it('refuses a second Google identity with the email of an existing account, as before Apple', async () => {
    const app = testApp({ pool: h.pool })
    const off = (request: Request) => app.fetch(request)
    const email = 'two-googles@example.com'
    const first = await signInWith({ provider: 'google', token: await googleIdToken({ sub: 'g-off-1', email }), send: off })
    expect(first.status).toBe(200)
    expect(await signInWith({ provider: 'google', token: await googleIdToken({ sub: 'g-off-2', email }), send: off })).toMatchObject({ status: 401, cookie: null })
    expect((await accountRows(first.userId ?? '')).map((row) => row.accountId)).toEqual(['g-off-1'])
  })
})

describe('the web flow', () => {
  it("signs a new person in through Apple's form POST, with the name Apple posts, and stores only the encrypted refresh token", async () => {
    tokenAnswer = await webTokens({ sub: 'apple-web', email: 'web@example.com', refreshToken: 'refresh-of-apple-web' })
    const signedIn = await webApple({ name: { firstName: 'Wen', lastName: 'Web' } })
    expect(signedIn).toMatchObject({ status: 302, location: '/' })
    const principal = await principalOf(signedIn.cookie ?? '')
    expect(principal).toMatchObject({ email: 'web@example.com', name: 'Wen Web' })
    // Apple got the web client's code with the Services ID.
    expect(appleCalls.find((call) => call.url === APPLE_TOKEN_URL)?.body.get('client_id')).toBe(SERVICES_ID)
    const [row] = await accountRows(principal?.userId ?? '')
    // The token belongs to the Services ID, so deletion revokes it there.
    expect(row).toMatchObject({ providerId: 'apple', accountId: 'apple-web', accessToken: null, idToken: null, appleTokenClient: 'web' })
    expect(row?.refreshToken).not.toContain('refresh-of-apple-web')
    expect(await openToken({ secret: SECRET, stored: row?.refreshToken ?? '' })).toEqual({ state: 'sealed', token: 'refresh-of-apple-web' })
  })

  it('links Apple to a signed-in Google account from Settings, even with another email, and the Google session keeps working', async () => {
    const google = await h.account('linker', { name: 'Lee Linker' })
    await h.withDb((db) => db.insert(auth.account).values({ id: 'acct-linker', accountId: 'g-linker', providerId: 'google', userId: google.id, createdAt: new Date(), updatedAt: new Date() }))
    const before = await principalOf(google.cookie)
    tokenAnswer = await webTokens({ sub: 'apple-linker', email: 'other-address@example.com', refreshToken: 'refresh-of-apple-linker' })
    const linked = await webApple({ cookie: google.cookie })
    expect(linked).toMatchObject({ status: 302, location: '/settings' })
    // The same person on the same session, with both sign-ins and the account's own name and email.
    expect(await principalOf(google.cookie)).toEqual(before)
    expect((await accountRows(google.id)).map((row) => [row.providerId, row.accountId])).toEqual([
      ['apple', 'apple-linker'],
      ['google', 'g-linker'],
    ])
    expect(await usersWithEmail('other-address@example.com')).toEqual([])
  })
})

describe('audiences', () => {
  it('accepts Apple ID tokens for the web client and the app, and nothing else', async () => {
    for (const [audience, status] of [
      [SERVICES_ID, 200],
      [BUNDLE_ID, 200],
      ['another.client', 401],
    ] as const)
      expect({ audience, status: (await signInWith({ provider: 'apple', token: await appleIdToken({ sub: `aud-${audience}`, email: `aud-${audience}@example.com`, audience }) })).status }).toEqual({
        audience,
        status,
      })
  })
})

describe('Google sign-in with Apple on', () => {
  // The TestFlight build in people's hands signs in with the iPhone client's audience.
  it('still accepts Google ID tokens for the web and iPhone clients', async () => {
    // Both Google clients, as production runs.
    const app = testApp({ pool: h.pool, settings: testSettings({ googleIosClientId: GOOGLE_IOS }), apple })
    for (const audience of [GOOGLE_WEB, GOOGLE_IOS]) {
      await h.withDb((db) => db.delete(auth.rateLimit))
      const token = await googleIdToken({ sub: `g-${audience}`, email: `${audience}@example.com`, audience })
      const response = await app.fetch(
        new Request(`${BASE}/api/auth/sign-in/social`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE },
          body: JSON.stringify({ provider: 'google', idToken: { token, nonce: RAW_NONCE } }),
        }),
      )
      expect({ audience, status: response.status }).toEqual({ audience, status: 200 })
      const cookie = response.headers.getSetCookie().find((c) => c.startsWith('better-auth.session_token='))?.split(';')[0] ?? ''
      const principal = await principalOf(cookie)
      expect(principal).toMatchObject({ email: `${audience}@example.com` })
      expect((await accountRows(principal?.userId ?? '')).map((row) => [row.providerId, row.accountId, row.idToken])).toEqual([['google', `g-${audience}`, null]])
    }
  })

  it('signs one Google identity in as one person through the web and iPhone audiences', async () => {
    const app = testApp({ pool: h.pool, settings: testSettings({ googleIosClientId: GOOGLE_IOS }), apple })
    const send = (request: Request) => app.fetch(request)
    const identity = { sub: 'g-both-audiences', email: 'both-audiences@example.com' }
    const web = await signInWith({ provider: 'google', token: await googleIdToken({ ...identity, audience: GOOGLE_WEB }), send })
    const phone = await signInWith({ provider: 'google', token: await googleIdToken({ ...identity, audience: GOOGLE_IOS }), send })
    expect([web.status, phone.status]).toEqual([200, 200])
    const [onWeb, onPhone] = await Promise.all([principalOf(web.cookie ?? ''), principalOf(phone.cookie ?? '')])
    expect(onWeb?.userId).toBeDefined()
    expect(onPhone?.userId).toBe(onWeb?.userId)
    expect(await usersWithEmail(identity.email)).toHaveLength(1)
    expect((await accountRows(onWeb?.userId ?? '')).map((row) => [row.providerId, row.accountId])).toEqual([['google', identity.sub]])
  })

  it('keeps a Google user from before Apple on the same account, with the same session', async () => {
    const userId = await googleUser({ sub: 'g-before', email: 'before@example.com', name: 'Bea Before' })
    const first = await signInWith({ provider: 'google', token: await googleIdToken({ sub: 'g-before', email: 'before@example.com' }) })
    expect(first).toMatchObject({ status: 200, userId })
    expect(await principalOf(first.cookie ?? '')).toMatchObject({ userId, name: 'Bea Before', email: 'before@example.com' })
    expect((await accountRows(userId)).map((row) => row.accountId)).toEqual(['g-before'])
  })
})

describe('the sign-in providers in the reference data', () => {
  it('follow the Apple settings, so no client shows an Apple button that cannot work', async () => {
    expect(await publicRpc(h.fetch, 'reference.get')).toMatchObject({ _tag: 'Success', value: { signInProviders: ['google', 'apple'] } })
    const off = testApp({ pool: h.pool })
    expect(await publicRpc((request) => off.fetch(request), 'reference.get')).toMatchObject({ _tag: 'Success', value: { signInProviders: ['google'] } })
  })
})

/** Apple's notification body. */
/** Apple's signed notification. Apple gives iat in seconds and the event's time in milliseconds. */
const notification = (data: { keys?: CryptoKeyPair; audience?: string; event: object; at?: Date }) => {
  const at = data.at ?? new Date()
  return jwt({
    keys: data.keys ?? appleKey,
    kid: 'apple-key',
    claims: {
      iss: APPLE_ISSUER,
      aud: data.audience ?? BUNDLE_ID,
      iat: Math.floor(at.getTime() / 1000),
      jti: crypto.randomUUID(),
      events: JSON.stringify({ ...data.event, event_time: at.getTime() }),
    },
  })
}
const postNotification = (payload: string) =>
  h.fetch(new Request(`${BASE}/api/auth/apple/notifications`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload }) }))
const notify = async (data: { keys?: CryptoKeyPair; audience?: string; event: object }) => postNotification(await notification(data))

describe('notifications', () => {
  it('refuses a forged or misaddressed notification and changes nothing', async () => {
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-forged', email: 'forged@example.com' }) })
    const userId = signedIn.userId ?? ''
    expect((await notify({ keys: forgerKey, event: { type: 'consent-revoked', sub: 'apple-forged' } })).status).toBe(400)
    expect((await notify({ audience: 'another.client', event: { type: 'consent-revoked', sub: 'apple-forged' } })).status).toBe(400)
    expect(await appleRows(userId)).toHaveLength(1)
    expect(await sessionCount(userId)).toBe(1)
  })

  it('removes the Apple sign-in on revoked consent, and keeps the sessions of a person who also signs in with Google', async () => {
    const both = await googleUser({ sub: 'g-both', email: 'both@example.com', name: 'Bo Both' })
    expect((await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-both', email: 'both@example.com' }) })).userId).toBe(both)
    const appleOnly = (await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-only', email: 'only@example.com' }) })).userId ?? ''

    // Apple addresses the notifications of a web-only sign-in to the Services ID.
    expect((await notify({ audience: SERVICES_ID, event: { type: 'consent-revoked', sub: 'apple-both' } })).status).toBe(200)
    expect(await appleRows(both)).toEqual([])
    expect(await sessionCount(both)).toBe(1)

    expect((await notify({ event: { type: 'account-deleted', sub: 'apple-only' } })).status).toBe(200)
    expect(await appleRows(appleOnly)).toEqual([])
    expect(await sessionCount(appleOnly)).toBe(0)
  })
})

describe('tokens with made-up key IDs', () => {
  it("cost at most one request for Apple's keys, and a real sign-in still works between them", async () => {
    const iat = Math.floor(Date.now() / 1000)
    const claims = { iss: APPLE_ISSUER, aud: BUNDLE_ID, sub: 'apple-made-up', iat, exp: iat + 600, nonce: await sha256Hex(RAW_NONCE) }
    const madeUp = (kid: string) => jwt({ keys: forgerKey, kid, claims })
    for (const n of [1, 2, 3, 4]) {
      expect((await postNotification(await madeUp(`made-up-${n}`))).status).toBe(400)
      expect((await signInWith({ provider: 'apple', token: await madeUp(`made-up-too-${n}`) })).cookie).toBeNull()
    }
    expect((await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-between', email: 'between@example.com' }) })).status).toBe(200)
    expect(outbound.length).toBeLessThanOrEqual(1)
  })
})

describe('old and replayed notifications', () => {
  it('refuses a notification older than Apple retries, and never lets an old event remove a newer sign-in', async () => {
    const stale = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-stale', email: 'stale@example.com' }) })
    const yearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000)
    expect((await postNotification(await notification({ at: yearAgo, event: { type: 'consent-revoked', sub: 'apple-stale' } }))).status).toBe(400)
    expect(await appleRows(stale.userId ?? '')).toHaveLength(1)
    expect(await principalOf(stale.cookie ?? '')).toMatchObject({ userId: stale.userId })

    // A fresh event unlinks the sign-in it is about.
    const first = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-replayed', email: 'replayed@example.com' }) })
    const revoked = await notification({ event: { type: 'consent-revoked', sub: 'apple-replayed' } })
    expect((await postNotification(revoked)).status).toBe(200)
    expect(await appleRows(first.userId ?? '')).toEqual([])
    expect(await principalOf(first.cookie ?? '')).toBeNull()

    // The person signs in again. The same notification, sent again, leaves the new sign-in alone.
    const again = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-replayed', email: 'replayed@example.com' }) })
    expect(again.status).toBe(200)
    expect((await postNotification(revoked)).status).toBe(200)
    expect(await appleRows(again.userId ?? '')).toHaveLength(1)
    expect(await principalOf(again.cookie ?? '')).toMatchObject({ userId: again.userId })
  })
})

describe('unverified emails', () => {
  it.each(['apple', 'google'] as const)('never make a new %s user, so the real owner can sign in later', async (provider) => {
    const email = `squat-${provider}@example.com`
    const token = (verified: boolean) =>
      provider === 'apple' ? appleIdToken({ sub: `apple-squat`, email, verified }) : googleIdToken({ sub: `google-squat`, email, verified })
    expect(await signInWith({ provider, token: await token(false) })).toMatchObject({ status: 403, cookie: null })
    const [rows] = await h.withDb((db) =>
      db.execute<{ users: number; accounts: number; sessions: number }>(sql`
        SELECT (SELECT count(*)::int FROM "user" WHERE email = ${email}) AS users,
          (SELECT count(*)::int FROM account WHERE account_id = ${provider === 'apple' ? 'apple-squat' : 'google-squat'}) AS accounts,
          (SELECT count(*)::int FROM session s JOIN "user" u ON u.id = s.user_id WHERE u.email = ${email}) AS sessions
      `).then((r) => r.rows),
    )
    expect(rows).toEqual({ users: 0, accounts: 0, sessions: 0 })
    expect(await signInWith({ provider, token: await token(true) })).toMatchObject({ status: 200 })
    expect(await usersWithEmail(email)).toHaveLength(1)
  })
})

describe('the Apple nonce', () => {
  it("signs in only with the device's raw nonce, never with none or with the token's own claim", async () => {
    const token = await appleIdToken({ sub: 'apple-nonce', email: 'nonce@example.com' })
    expect(await signInWith({ provider: 'apple', token, nonce: null })).toMatchObject({ status: 401, cookie: null })
    expect(await signInWith({ provider: 'apple', token, nonce: await sha256Hex(RAW_NONCE) })).toMatchObject({ status: 401, cookie: null })
    // An ID token from the web flow's form POST has no nonce claim.
    const now = Math.floor(Date.now() / 1000)
    const webIdToken = await jwt({
      keys: appleKey,
      kid: 'apple-key',
      claims: { iss: APPLE_ISSUER, aud: SERVICES_ID, sub: 'apple-nonce', iat: now, exp: now + 600, email: 'nonce@example.com', email_verified: 'true' },
    })
    expect(await signInWith({ provider: 'apple', token: webIdToken, nonce: null })).toMatchObject({ status: 401, cookie: null })
    expect(await usersWithEmail('nonce@example.com')).toEqual([])
    expect(await signInWith({ provider: 'apple', token })).toMatchObject({ status: 200 })
  })
})

describe('the shape of an Apple ID token body', () => {
  /** A sign-in body as a client may send it, whatever its types. */
  const post = async (body: object) => {
    await h.withDb((db) => db.delete(auth.rateLimit))
    const response = await h.fetch(
      new Request(`${BASE}/api/auth/sign-in/social`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) }),
    )
    const cookie = response.headers.getSetCookie().find((c) => c.startsWith('better-auth.session_token=')) ?? null
    return { status: response.status, cookie }
  }

  it('is refused by our own check when the nonce or the token is not a string, and other providers pass untouched', async () => {
    const token = await appleIdToken({ sub: 'apple-nonce-shape', email: 'nonce-shape@example.com' })
    const answers = [
      await post({ provider: 'apple', idToken: { token, nonce: null } }),
      await post({ provider: 'apple', idToken: { token, nonce: 42 } }),
      await post({ provider: 'apple', idToken: { token: 42, nonce: RAW_NONCE } }),
    ]
    expect(answers).toEqual([401, 401, 401].map((status) => ({ status, cookie: null })))
    expect(await usersWithEmail('nonce-shape@example.com')).toEqual([])
    // A Google ID token body goes on to Better Auth's own check.
    const google = await post({ provider: 'google', idToken: { token: await googleIdToken({ sub: 'g-nonce-shape', email: 'g-nonce-shape@example.com' }), nonce: RAW_NONCE } })
    expect(google.status).toBe(200)
    expect(google.cookie).not.toBeNull()
  })
})

describe('Better Auth endpoints that the app does not use', () => {
  it('are refused, so a session never reads the refresh token or removes an Apple sign-in without revoking it', async () => {
    const userId = await googleUser({ sub: 'g-unused', email: 'unused@example.com', name: 'Uma Unused' })
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-unused', email: 'unused@example.com' }) })
    expect(signedIn.userId).toBe(userId)
    const sealed = await sealToken({ secret: SECRET, token: 'refresh-of-apple-unused' })
    await h.withDb((db) => db.update(auth.account).set({ refreshToken: sealed, appleTokenClient: 'web' }).where(eq(auth.account.accountId, 'apple-unused')))
    tokenAnswer = () => Response.json({ access_token: 'access', refresh_token: 'refresh-of-apple-unused', id_token: 'x.y.z', token_type: 'bearer', expires_in: 3600 })
    const call = (method: 'GET' | 'POST', path: string, body?: object) =>
      h.fetch(
        new Request(`${BASE}/api/auth${path}`, {
          method,
          headers: { 'content-type': 'application/json', origin: BASE, cookie: signedIn.cookie ?? '' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      )
    // Better Auth names an account by its row ID.
    const [before] = await appleRows(userId)
    const accountId = before?.id ?? ''
    const answers = []
    for (const [method, path, body] of [
      ['POST', '/refresh-token', { accountId }],
      ['POST', '/get-access-token', { accountId }],
      ['GET', `/account-info?accountId=${accountId}`, undefined],
      ['POST', '/unlink-account', { accountId }],
    ] as const) {
      const response = await call(method, path, body)
      answers.push({ path, status: response.status, showsToken: (await response.text()).includes('refresh-of-apple-unused') })
    }
    expect(answers).toEqual(['/refresh-token', '/get-access-token', `/account-info?accountId=${accountId}`, '/unlink-account'].map((path) => ({ path, status: 404, showsToken: false })))
    const [row] = await appleRows(userId)
    expect(row?.refreshToken).toBe(sealed)
  })
})

describe('the first-time Apple name', () => {
  it('is cut to the name limit, because the client sends it unsigned', async () => {
    const signedIn = await signInWith({
      provider: 'apple',
      token: await appleIdToken({ sub: 'apple-long-name', email: 'long-name@example.com' }),
      name: { firstName: 'L'.repeat(5_000), lastName: 'Long' },
    })
    expect(signedIn.status).toBe(200)
    const [stored] = await usersWithEmail('long-name@example.com')
    expect(stored?.name).toBe('L'.repeat(LIMITS.nameMax))
  })
})

describe('tokens for revocation', () => {
  it("stores the app's refresh token only for the caller's own Apple sign-in, and deletion revokes it after the commit", async () => {
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-delete', email: 'delete-me@example.com' }) })
    const userId = signedIn.userId ?? ''
    const sendCode = () =>
      h.fetch(
        new Request(`${BASE}/api/auth/apple/authorization-code`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, cookie: signedIn.cookie ?? '' },
          body: JSON.stringify({ code: 'code-from-the-app' }),
        }),
      )

    // An outage at Apple is worth a retry from the app (a 5xx answer). Apple's refusal is not.
    tokenAnswer = () => new Response(null, { status: 503 })
    expect((await sendCode()).status).toBe(502)
    // So is a connection that fails before Apple answers.
    tokenAnswer = () => {
      throw new TypeError('fetch failed')
    }
    expect((await sendCode()).status).toBe(502)
    // And one that Apple never finishes. The stand-in fails as the request's timeout does; a request without one would wait forever.
    tokenAnswer = (signal) => (signal ? Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')) : new Promise<Response>(() => {}))
    expect((await sendCode()).status).toBe(502)
    // And an answer that breaks off, or that is not Apple's JSON.
    tokenAnswer = () => new Response(new ReadableStream({ start: (controller) => controller.error(new TypeError('terminated')) }))
    expect((await sendCode()).status).toBe(502)
    tokenAnswer = () => new Response('<html>Bad gateway</html>', { status: 200 })
    expect((await sendCode()).status).toBe(502)
    tokenAnswer = () => Response.json({ refresh_token: 'refresh', id_token: 'not-a-jwt' })
    expect((await sendCode()).status).toBe(502)
    tokenAnswer = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
    expect((await sendCode()).status).toBe(400)

    // A code of another Apple ID is refused, and nothing is stored.
    tokenAnswer = () => Response.json({ refresh_token: 'stolen', id_token: `${part({ alg: 'none' })}.${part({ iss: APPLE_ISSUER, aud: BUNDLE_ID, sub: 'someone-else' })}.` })
    expect((await sendCode()).status).toBe(403)
    expect((await appleRows(userId))[0]?.refreshToken ?? null).toBeNull()

    tokenAnswer = () => Response.json({ access_token: 'access', refresh_token: 'refresh-of-apple-delete', id_token: `${part({ alg: 'none' })}.${part({ iss: APPLE_ISSUER, aud: BUNDLE_ID, sub: 'apple-delete' })}.` })
    expect((await sendCode()).status).toBe(200)
    // The app's code is exchanged as the app's own client.
    expect(appleCalls.at(-1)?.body.get('client_id')).toBe(BUNDLE_ID)
    // Only the refresh token stays, encrypted.
    const [row] = await appleRows(userId)
    expect(row).toMatchObject({ accessToken: null, idToken: null, appleTokenClient: 'app' })
    expect(await openToken({ secret: SECRET, stored: row?.refreshToken ?? '' })).toEqual({ state: 'sealed', token: 'refresh-of-apple-delete' })

    // Apple sees the revoke only after the rows are gone, and a refusal keeps the deletion.
    // The token is the app's, so only the bundle ID's answer counts: the Services ID may answer 200 for a token it does not own.
    const rowsAtRevoke: Promise<number>[] = []
    revokeAnswer = (body) => {
      rowsAtRevoke.push(appleRows(userId).then((rows) => rows.length))
      return new Response(null, { status: body.get('client_id') === SERVICES_ID ? 200 : 400 })
    }
    appleCalls.length = 0
    const { exit } = await webRpc(h, { tag: 'account.delete', payload: null, cookie: signedIn.cookie ?? '' })
    // Apple refused, so the person learns how to stop the sign-in themselves.
    expect(exit).toMatchObject({ _tag: 'Success', value: { deleted: true, appleSignIn: 'manual' } })
    expect(await Promise.all(rowsAtRevoke)).toEqual([0])
    const revokes = appleCalls.filter((call) => call.url === APPLE_REVOKE_URL)
    expect(revokes.map((call) => [call.body.get('client_id'), call.body.get('token')])).toEqual([[BUNDLE_ID, 'refresh-of-apple-delete']])
    expect(await h.withDb((db) => db.select({ verified: auth.user.emailVerified }).from(auth.user).where(eq(auth.user.id, userId)))).toEqual([{ verified: false }])
  })

  it('says that revocation is up to the person when the server never got a refresh token, and still deletes', async () => {
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-no-code', email: 'no-code@example.com' }) })
    revokeAnswer = () => new Response(null, { status: 200 })
    const { exit } = await webRpc(h, { tag: 'account.delete', payload: null, cookie: signedIn.cookie ?? '' })
    expect(exit).toMatchObject({ _tag: 'Success', value: { deleted: true, appleSignIn: 'manual' } })
    expect(appleCalls.filter((call) => call.url === APPLE_REVOKE_URL)).toEqual([])
  })

  it('answers manual on both deletion paths when one of two Apple sign-ins has no token, after it revokes the token there is', async () => {
    const db = makeDb(h.pool)
    revokeAnswer = () => new Response(null, { status: 200 })
    /** A Google user with two Apple sign-ins: one linked from Settings under another email, with a token, and one whose code exchange never reached the server. */
    const twoAppleSignIns = async (name: string) => {
      const google = await h.account(name)
      const [{ email } = { email: '' }] = await h.withDb((d) => d.select({ email: auth.user.email }).from(auth.user).where(eq(auth.user.id, google.id)))
      await h.withDb((d) => d.insert(auth.account).values({ id: `acct-${name}`, accountId: `g-${name}`, providerId: 'google', userId: google.id, createdAt: new Date(), updatedAt: new Date() }))
      tokenAnswer = await webTokens({ sub: `apple-${name}-linked`, email: `${name}-other@example.com`, refreshToken: `refresh-of-${name}` })
      expect(await webApple({ cookie: google.cookie })).toMatchObject({ status: 302 })
      const second = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: `apple-${name}-no-token`, email }) })
      expect(second.userId).toBe(google.id)
      expect((await appleRows(google.id)).map((row) => row.refreshToken !== null).sort()).toEqual([false, true])
      appleCalls.length = 0
      return google
    }
    const revokedTokens = () => appleCalls.filter((call) => call.url === APPLE_REVOKE_URL).map((call) => [call.body.get('client_id'), call.body.get('token')])

    const own = await twoAppleSignIns('two-apple-own')
    const { exit } = await webRpc(h, { tag: 'account.delete', payload: null, cookie: own.cookie })
    expect(exit).toMatchObject({ _tag: 'Success', value: { deleted: true, appleSignIn: 'manual' } })
    // The linked token came from the web flow, so it goes to the Services ID only.
    expect(revokedTokens()).toEqual([[SERVICES_ID, 'refresh-of-two-apple-own']])

    const operated = await twoAppleSignIns('two-apple-operator')
    const result = await deleteAccountCommand({ db, who: operated.id, revokeApple: appleRevoker({ settings: apple.settings, secret: SECRET }) })
    expect(result).toEqual({ exitCode: 0, out: [`Deleted account ${operated.id}. It left 0 group(s).`], err: [expect.stringContaining(APPLE_MANUAL_REVOKE)] })
    expect(revokedTokens()).toEqual([[SERVICES_ID, 'refresh-of-two-apple-operator']])
  })

  it('revokes for the operator command too, after the commit, and says what to tell the person when it cannot', async () => {
    const db = makeDb(h.pool)
    const appleUser = async (sub: string) => {
      const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub, email: `${sub}@example.com` }) })
      const token = await sealToken({ secret: SECRET, token: `refresh-of-${sub}` })
      await h.withDb((d) => d.update(auth.account).set({ refreshToken: token }).where(and(eq(auth.account.accountId, sub), eq(auth.account.providerId, 'apple'))))
      return signedIn.userId ?? ''
    }
    const userId = await appleUser('apple-operator')
    const rowsAtRevoke: Promise<number>[] = []
    revokeAnswer = (body) => {
      rowsAtRevoke.push(appleRows(userId).then((rows) => rows.length))
      return new Response(null, { status: body.get('client_id') === BUNDLE_ID ? 200 : 400 })
    }
    const revoked = await deleteAccountCommand({ db, who: 'apple-operator@example.com', revokeApple: appleRevoker({ settings: apple.settings, secret: SECRET }) })
    expect(revoked).toEqual({ exitCode: 0, out: [`Deleted account ${userId}. It left 0 group(s).`, 'Apple revoked the Sign in with Apple tokens.'], err: [] })
    expect(await Promise.all(rowsAtRevoke)).toEqual([0, 0])
    // Apple gets the token itself, decrypted from the row.
    expect(appleCalls.filter((call) => call.url === APPLE_REVOKE_URL).map((call) => call.body.get('token'))).toEqual(['refresh-of-apple-operator', 'refresh-of-apple-operator'])

    // Without the Apple settings, the deletion still happens, and the operator learns what to tell the person.
    const other = await appleUser('apple-operator-unset')
    const unset = await deleteAccountCommand({ db, who: other, revokeApple: appleRevoker(undefined) })
    expect(unset).toEqual({ exitCode: 0, out: [`Deleted account ${other}. It left 0 group(s).`], err: [expect.stringContaining(APPLE_MANUAL_REVOKE)] })

    // A row from before the client was recorded goes to both clients. A 200 from one counts only when the other answered too.
    const legacy = await appleUser('apple-operator-outage')
    revokeAnswer = (body) => {
      if (body.get('client_id') === BUNDLE_ID) throw new TypeError('fetch failed')
      return new Response(null, { status: 200 })
    }
    const outage = await deleteAccountCommand({ db, who: legacy, revokeApple: appleRevoker({ settings: apple.settings, secret: SECRET }) })
    expect(outage).toEqual({ exitCode: 0, out: [`Deleted account ${legacy}. It left 0 group(s).`], err: [expect.stringContaining(APPLE_MANUAL_REVOKE)] })
    // So does an answer that asks for a later try.
    for (const status of [408, 429]) {
      const later = await appleUser(`apple-operator-${status}`)
      revokeAnswer = (body) => new Response(null, { status: body.get('client_id') === BUNDLE_ID ? status : 200 })
      const answer = await deleteAccountCommand({ db, who: later, revokeApple: appleRevoker({ settings: apple.settings, secret: SECRET }) })
      expect({ status, answer }).toEqual({ status, answer: { exitCode: 0, out: [`Deleted account ${later}. It left 0 group(s).`], err: [expect.stringContaining(APPLE_MANUAL_REVOKE)] } })
    }
  })
})

describe('the client of a stored Apple token', () => {
  it('follows the latest write: web over app on a returning web sign-in, and unknown after /link-social with an ID token', async () => {
    const sub = 'apple-client-switch'
    const email = 'client-switch@example.com'
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub, email }) })
    tokenAnswer = () => Response.json({ refresh_token: 'refresh-from-app', id_token: `${part({ alg: 'none' })}.${part({ iss: APPLE_ISSUER, aud: BUNDLE_ID, sub })}.` })
    const exchanged = await h.fetch(
      new Request(`${BASE}/api/auth/apple/authorization-code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, cookie: signedIn.cookie ?? '' },
        body: JSON.stringify({ code: 'code-from-the-app' }),
      }),
    )
    expect(exchanged.status).toBe(200)
    const stored = async () => {
      const [row] = await appleRows(signedIn.userId ?? '')
      return { client: row?.appleTokenClient ?? null, token: await openToken({ secret: SECRET, stored: row?.refreshToken ?? '' }) }
    }
    expect(await stored()).toEqual({ client: 'app', token: { state: 'sealed', token: 'refresh-from-app' } })

    // The same person signs in on the web: the new token is the Services ID's.
    tokenAnswer = await webTokens({ sub, email, refreshToken: 'refresh-from-web' })
    expect(await webApple({})).toMatchObject({ status: 302 })
    expect(await stored()).toEqual({ client: 'web', token: { state: 'sealed', token: 'refresh-from-web' } })

    // Better Auth's /link-social takes a refresh token next to an ID token, and nothing says which client issued it.
    await h.withDb((db) => db.delete(auth.rateLimit))
    const linked = await h.fetch(
      new Request(`${BASE}/api/auth/link-social`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, cookie: signedIn.cookie ?? '' },
        body: JSON.stringify({ provider: 'apple', idToken: { token: await appleIdToken({ sub, email }), nonce: RAW_NONCE, refreshToken: 'refresh-from-link' } }),
      }),
    )
    expect(linked.status).toBe(200)
    expect(await stored()).toEqual({ client: null, token: { state: 'sealed', token: 'refresh-from-link' } })
  })
})

describe('stored tokens', () => {
  it('encrypts the rows from before encryption, clears the unused tokens, changes nothing on a second run, and sign-in still works', async () => {
    const googleId = await googleUser({ sub: 'g-plain', email: 'plain@example.com', name: 'Pia Plain' })
    const appleId = (await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-plain', email: 'apple-plain@example.com' }) })).userId ?? ''
    const foreign = await sealToken({ secret: 'another-secret-of-at-least-32-characters', token: 'refresh-of-another-server' })
    await h.withDb(async (db) => {
      await db.update(auth.account).set({ accessToken: 'ya29.plain-access', idToken: 'plain.id.token', refreshToken: '1//plain-google-refresh' }).where(eq(auth.account.userId, googleId))
      await db.update(auth.account).set({ accessToken: 'plain-apple-access', idToken: 'plain.apple.id', refreshToken: 'r0123.0.plain-apple-refresh' }).where(eq(auth.account.userId, appleId))
    })
    // Decrypting a plain row must never fail a sign-in.
    expect((await signInWith({ provider: 'google', token: await googleIdToken({ sub: 'g-plain', email: 'plain@example.com' }) })).status).toBe(200)

    const db = makeDb(h.pool)
    // Other tests' rows count too: those with a plain refresh token.
    const others = await h.withDb((d) => d.execute<{ token: string }>(sql`SELECT refresh_token AS token FROM account WHERE refresh_token IS NOT NULL AND user_id NOT IN (${googleId}, ${appleId})`))
    const before = (await Promise.all(others.rows.map((row) => openToken({ secret: SECRET, stored: row.token })))).filter((o) => o.state === 'plain').length
    await h.withDb((d) => d.insert(auth.account).values({ id: 'acct-foreign', accountId: 'apple-foreign', providerId: 'apple', userId: appleId, refreshToken: foreign, createdAt: new Date(), updatedAt: new Date() }))
    const first = await protectStoredTokens(db, { secret: SECRET })
    expect(first).toMatchObject({ sealed: 2 + before, unreadable: 1 })
    expect(await protectStoredTokens(db, { secret: SECRET })).toEqual({ sealed: 0, cleared: 0, unreadable: 1 })
    for (const [userId, refresh] of [
      [googleId, '1//plain-google-refresh'],
      [appleId, 'r0123.0.plain-apple-refresh'],
    ] as const) {
      const [row] = (await accountRows(userId)).filter((r) => r.accountId !== 'apple-foreign')
      expect(row).toMatchObject({ accessToken: null, idToken: null })
      expect(await openToken({ secret: SECRET, stored: row?.refreshToken ?? '' })).toEqual({ state: 'sealed', token: refresh })
    }
    expect((await accountRows(appleId)).find((r) => r.accountId === 'apple-foreign')?.refreshToken).toBe(foreign)
    // Both kinds of sign-in work on the protected rows.
    expect((await signInWith({ provider: 'google', token: await googleIdToken({ sub: 'g-plain', email: 'plain@example.com' }) })).userId).toBe(googleId)
    expect((await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-plain', email: 'apple-plain@example.com' }) })).userId).toBe(appleId)
  })
})

describe('blank names', () => {
  it('show the participant name where a sign-in gave the account no name', async () => {
    const blank = await h.account('blank-name', { name: '' })
    await h.group({ id: 'g-blank', people: ['p-blank'], members: [[blank.id, 'p-blank', 'admin']] })
    const rows = await h.withDb((db) => db.execute<{ id: string; name: string }>(displayNames(sql`${'g-blank'}`)))
    expect(rows.rows.map((row) => row.name)).toEqual(['Name p-blank'])
  })

  it('show as participantNameOf shows them in member lists and contacts', async () => {
    const friend = await h.account('named-friend', { name: 'Fay Friend' })
    const bound = await h.account('blank-bound', { name: '' })
    const unbound = await h.account('blank-unbound', { name: '  ' })
    await h.group({ id: 'g-blank-members', people: ['p-friend', 'p-bound'], members: [[friend.id, 'p-friend', 'admin'], [bound.id, 'p-bound', 'member'], [unbound.id, null, 'member']] })
    const principal = await principalOf(friend.cookie)
    if (!principal) throw new Error('The test session did not sign in')
    const details = await h.withDb((db) => getGroupDetails(db, { principal, groupId: 'g-blank-members' }))
    expect(details.members.map((m) => m.name).sort()).toEqual(['Fay Friend', participantNameOf(''), participantNameOf('')].sort())
    expect(details.unboundMembers.map((m) => m.name)).toEqual([participantNameOf('')])
    const known = await h.withDb((db) => contacts(db, { userId: friend.id }))
    expect(known.map((c) => [c.id, c.name]).sort()).toEqual([
      [bound.id, participantNameOf('')],
      [friend.id, 'Fay Friend'],
    ])
  })

  it('show as participantNameOf shows them in the access texts that history keeps', () => {
    const unnamed = participantNameOf('')
    expect([
      accessText.joined(''),
      accessText.bound({ member: '  ', participant: 'Pat' }),
      accessText.role({ name: '', role: 'admin' }),
      accessText.left(' '),
      accessText.removed(''),
    ]).toEqual([`${unnamed} joined`, `Member identity of ${unnamed} bound to Pat`, `${unnamed} made an admin`, `${unnamed} left`, `${unnamed} removed`])
  })
})

describe('the Apple relay', () => {
  const relay = { url: RELAY, secret: RELAY_SECRET }
  beforeAll(async () => {
    await startAppleSignIn({ settings: { ...apple.settings, relay }, now: new Date() })
  })
  afterAll(async () => {
    await startAppleSignIn({ settings: apple.settings, now: new Date() })
  })

  // A host without a route to Apple hangs on each of these calls; one that goes direct is a sign-in that never finishes.
  it("carries Better Auth's keys and token calls and the app's own token and revoke calls with its secret, and nothing goes to Apple directly", async () => {
    // Better Auth checks a native ID token against Apple's keys.
    const native = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-relay-native', email: 'relay-native@example.com' }) })
    expect(native.status).toBe(200)
    // Better Auth exchanges the code of the web flow.
    tokenAnswer = await webTokens({ sub: 'apple-relay-web', email: 'relay-web@example.com', refreshToken: 'refresh-of-relay-web' })
    expect((await webApple({})).cookie).toMatch(/^better-auth\.session_token=/)
    // The app exchanges its own code, and the deletion revokes the token that it gets.
    tokenAnswer = () =>
      Response.json({ refresh_token: 'refresh-of-relay-native', id_token: `${part({ alg: 'none' })}.${part({ iss: APPLE_ISSUER, aud: BUNDLE_ID, sub: 'apple-relay-native' })}.` })
    const code = await h.fetch(
      new Request(`${BASE}/api/auth/apple/authorization-code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, cookie: native.cookie ?? '' },
        body: JSON.stringify({ code: 'code-from-the-app' }),
      }),
    )
    expect(code.status).toBe(200)
    revokeAnswer = () => new Response(null, { status: 200 })
    const { exit } = await webRpc(h, { tag: 'account.delete', payload: null, cookie: native.cookie ?? '' })
    expect(exit).toMatchObject({ _tag: 'Success', value: { deleted: true, appleSignIn: 'revoked' } })

    expect(new Set(outbound.map((call) => new URL(call.url).pathname))).toEqual(new Set(['/auth/keys', '/auth/token', '/auth/revoke']))
    expect(outbound.filter((call) => !call.url.startsWith(`${RELAY}/`) || call.relaySecret !== RELAY_SECRET)).toEqual([])
    // A redirect would carry the secret to another host.
    expect(outbound.filter((call) => call.redirect !== 'error')).toEqual([])
  })

  it('keeps the secret from every other host', async () => {
    expect((await fetch(GOOGLE_KEYS_URL)).status).toBe(200)
    expect(googleSecrets).toEqual([null])
  })

  it.each([
    ['through the relay', relay],
    ['directly', undefined],
  ])("ends Better Auth's calls at the time limit when Apple never answers, %s", async (_, through) => {
    installAppleFetch({ relay: through, timeoutMs: 100 })
    try {
      const started = performance.now()
      keysAnswer = unanswered
      expect((await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-relay-slow-keys', email: 'slow-keys@example.com' }) })).cookie).toBeNull()
      tokenAnswer = unanswered
      expect((await webApple({})).cookie).toBeNull()
      expect(performance.now() - started).toBeLessThan(3_000)
      expect(outbound.map((call) => new URL(call.url).origin)).toEqual([through?.url ?? APPLE_ISSUER, through?.url ?? APPLE_ISSUER])
    } finally {
      installAppleFetch({ relay })
    }
  })
})

describe('Apple calls without a relay', () => {
  beforeAll(async () => {
    await startAppleSignIn({ settings: apple.settings, now: new Date() })
  })

  it('go to Apple without the relay secret, and with the time limit of the wrapper that the start installs', async () => {
    // Better Auth's own signal never fires, so only the wrapper's time limit ends a call that Apple never answers.
    const limits = vi.spyOn(AbortSignal, 'timeout')
    try {
      expect((await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-direct', email: 'direct@example.com' }) })).status).toBe(200)
      expect(limits).toHaveBeenCalledWith(APPLE_FETCH_TIMEOUT_MS)
    } finally {
      limits.mockRestore()
    }
    // Better Auth refuses redirects itself.
    expect(outbound).toEqual([{ url: KEYS_URL, relaySecret: null, redirect: 'manual' }])
  })
})
