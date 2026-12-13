// Sign in with Apple and account linking, through the app. Apple's keys,
// token endpoint and revoke endpoint are local stand-ins, and so are
// Google's keys. Each failure here is silent in development: a second
// account with the same person's email, a stranger who takes over an
// account, a notification that nobody checks, or a token that stays live at
// Apple after the account is gone.
import { and, eq } from 'drizzle-orm'
import { exportPKCS8, generateKeyPair } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as auth from '../../db/schema/auth'
import { APPLE_ISSUER, APPLE_REVOKE_URL, APPLE_TOKEN_URL, startAppleSignIn, type AppleSignIn } from '~/server/auth/apple'
import { sessionPrincipal } from '~/server/auth/session'
import { BASE, SECRET, testSettings } from '../kit/config'
import { startHarness, testApp, webRpc, type Harness } from './harness'

const SERVICES_ID = 'test.services'
const BUNDLE_ID = 'test.bundle'
const GOOGLE_WEB = 'test-google'
const GOOGLE_IOS = 'test-google-ios'
const KEYS_URL = `${APPLE_ISSUER}/auth/keys`
const GOOGLE_KEYS_URL = 'https://www.googleapis.com/oauth2/v3/certs'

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
let tokenAnswer: () => Response = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
let revokeAnswer: (body: URLSearchParams) => Response = () => new Response(null, { status: 200 })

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

/** A native ID-token sign-in through the whole app, as the iPhone app sends it. */
async function signInWith(data: { provider: 'apple' | 'google'; token: string; name?: { firstName: string; lastName: string } }) {
  await h.withDb((db) => db.delete(auth.rateLimit))
  const response = await h.fetch(
    new Request(`${BASE}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({
        provider: data.provider,
        idToken: { token: data.token, nonce: RAW_NONCE, ...(data.name ? { user: { name: data.name } } : {}) },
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

beforeAll(async () => {
  ;[appleKey, googleKey, forgerKey] = await Promise.all([rsa(), rsa(), rsa()])
  const ec = await generateKeyPair('ES256', { extractable: true })
  apple = await startAppleSignIn({
    settings: { teamId: 'TEAMID0000', keyId: 'KEYID00000', privateKey: await exportPKCS8(ec.privateKey), servicesId: SERVICES_ID, bundleId: BUNDLE_ID },
    now: new Date(),
  })
  const appleJwks = { keys: [await publicJwk(appleKey, 'apple-key')] }
  const googleJwks = { keys: [await publicJwk(googleKey, 'google-key')] }
  const realFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === KEYS_URL) return Response.json(appleJwks)
    if (url === GOOGLE_KEYS_URL) return Response.json(googleJwks)
    if (url === APPLE_TOKEN_URL || url === APPLE_REVOKE_URL) {
      const body = new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : String(init?.body ?? ''))
      appleCalls.push({ url, body })
      return url === APPLE_TOKEN_URL ? tokenAnswer() : revokeAnswer(body)
    }
    return realFetch(input, init)
  })
  h = await startHarness({ apple })
})
afterEach(() => {
  appleCalls.length = 0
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
    }
  })
})

/** Apple's notification body. */
const notify = async (data: { keys?: CryptoKeyPair; audience?: string; event: object }) => {
  const now = Math.floor(Date.now() / 1000)
  const payload = await jwt({
    keys: data.keys ?? appleKey,
    kid: 'apple-key',
    claims: { iss: APPLE_ISSUER, aud: data.audience ?? BUNDLE_ID, iat: now, jti: crypto.randomUUID(), events: JSON.stringify({ ...data.event, event_time: now }) },
  })
  return h.fetch(new Request(`${BASE}/api/auth/apple/notifications`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload }) }))
}

describe('notifications', () => {
  it('refuses a forged or misaddressed notification and changes nothing', async () => {
    const signedIn = await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-forged', email: 'forged@example.com' }) })
    const userId = signedIn.userId ?? ''
    expect((await notify({ keys: forgerKey, event: { type: 'consent-revoked', sub: 'apple-forged' } })).status).toBe(400)
    expect((await notify({ audience: SERVICES_ID, event: { type: 'consent-revoked', sub: 'apple-forged' } })).status).toBe(400)
    expect(await appleRows(userId)).toHaveLength(1)
    expect(await sessionCount(userId)).toBe(1)
  })

  it('removes the Apple sign-in on revoked consent, and keeps the sessions of a person who also signs in with Google', async () => {
    const both = await googleUser({ sub: 'g-both', email: 'both@example.com', name: 'Bo Both' })
    expect((await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-both', email: 'both@example.com' }) })).userId).toBe(both)
    const appleOnly = (await signInWith({ provider: 'apple', token: await appleIdToken({ sub: 'apple-only', email: 'only@example.com' }) })).userId ?? ''

    expect((await notify({ event: { type: 'consent-revoked', sub: 'apple-both' } })).status).toBe(200)
    expect(await appleRows(both)).toEqual([])
    expect(await sessionCount(both)).toBe(1)

    expect((await notify({ event: { type: 'account-deleted', sub: 'apple-only' } })).status).toBe(200)
    expect(await appleRows(appleOnly)).toEqual([])
    expect(await sessionCount(appleOnly)).toBe(0)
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

    // A code of another Apple ID is refused, and nothing is stored.
    tokenAnswer = () => Response.json({ refresh_token: 'stolen', id_token: `${part({ alg: 'none' })}.${part({ iss: APPLE_ISSUER, aud: BUNDLE_ID, sub: 'someone-else' })}.` })
    expect((await sendCode()).status).toBe(403)
    expect((await appleRows(userId))[0]?.refreshToken ?? null).toBeNull()

    tokenAnswer = () => Response.json({ access_token: 'access', refresh_token: 'refresh-of-apple-delete', id_token: `${part({ alg: 'none' })}.${part({ iss: APPLE_ISSUER, aud: BUNDLE_ID, sub: 'apple-delete' })}.` })
    expect((await sendCode()).status).toBe(200)
    // The app's code is exchanged as the app's own client.
    expect(appleCalls.at(-1)?.body.get('client_id')).toBe(BUNDLE_ID)
    expect((await appleRows(userId))[0]?.refreshToken).toBe('refresh-of-apple-delete')

    // Apple sees the revoke only after the rows are gone, and a refusal keeps the deletion.
    const rowsAtRevoke: Promise<number>[] = []
    revokeAnswer = () => {
      rowsAtRevoke.push(appleRows(userId).then((rows) => rows.length))
      return new Response(null, { status: 400 })
    }
    appleCalls.length = 0
    const { exit } = await webRpc(h, { tag: 'account.delete', payload: null, cookie: signedIn.cookie ?? '' })
    expect(exit._tag).toBe('Success')
    await vi.waitFor(() => expect(rowsAtRevoke).toHaveLength(2))
    expect(await Promise.all(rowsAtRevoke)).toEqual([0, 0])
    const revokes = appleCalls.filter((call) => call.url === APPLE_REVOKE_URL)
    expect(revokes.map((call) => [call.body.get('client_id'), call.body.get('token')])).toEqual([
      [SERVICES_ID, 'refresh-of-apple-delete'],
      [BUNDLE_ID, 'refresh-of-apple-delete'],
    ])
    expect(await h.withDb((db) => db.select({ verified: auth.user.emailVerified }).from(auth.user).where(eq(auth.user.id, userId)))).toEqual([{ verified: false }])
  })
})
