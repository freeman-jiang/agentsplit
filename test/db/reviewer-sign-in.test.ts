// Off-by-default directory review sign-in: disabled 404 behavior, strict lock
// to the single synthetic reviewer user, scrypt verification, per-IP and global
// rate limits, 16 KiB body cap, CSRF/origin enforcement, blast-radius invite
// containment, OAuth redirect continuity, and Demo Trip isolation.
import { count, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { deletedAccounts, groups, invitations } from '../../db/schema/app'
import * as auth from '../../db/schema/auth'
import { deleteAccount } from '~/server/account'
import { bootstrapOwner } from '~/server/auth/owner-bootstrap'
import { removeExpiredReviewerRateLimits, REVIEWER_GLOBAL_LIMIT, REVIEWER_IP_LIMIT, REVIEWER_RATE_WINDOW_MS } from '~/server/auth/reviewer-sign-in'
import { readSettings } from '~/server/core/config'
import { serializable } from '~/server/core/db'
import { hashReviewerPassword, parseReviewerPasswordHash, REVIEWER_DEMO_GROUP_ID, REVIEWER_USER_ID, type ReviewerLoginSettings } from '~/server/core/reviewer'
import { changeAccess, createGroup } from '~/server/groups'
import { seedReviewerCommand } from '~/server/main/admin-commands'
import { seedReviewerAccount } from '~/server/reviewer'
import { createUngroupedExpense } from '~/server/ungrouped'
import { Forbidden } from '~/shared/api'
import { draft } from '../kit/drafts'
import { BASE, testSettings } from '../kit/config'
import { principal } from '../kit/people'
import { checked, startHarness, testApp, webRpc, type Harness } from './harness'

const REVIEWER_EMAIL = 'reviewer@agentsplit.test'
const REVIEWER_PASSWORD = 'correct-horse-battery-staple-reviewer'
const REVIEWER_HASH = hashReviewerPassword(REVIEWER_PASSWORD)

const parsedHash = parseReviewerPasswordHash(REVIEWER_HASH)
if (!parsedHash) throw new Error('Generated reviewer hash failed to parse')

const REVIEWER_CONFIG: ReviewerLoginSettings = {
  email: REVIEWER_EMAIL,
  passwordHash: parsedHash,
}

const BASE_ENV = {
  BASE_URL: BASE,
  BETTER_AUTH_SECRET: 'test-secret-0123456789-0123456789-0123456789',
  GOOGLE_CLIENT_ID: 'test-google',
  GOOGLE_CLIENT_SECRET: 'test-google-secret',
  DATABASE_URL: 'postgresql://localhost/db',
  S3_UPLOAD_ENDPOINT: 'http://garage:3900',
  S3_UPLOAD_KEY: 'key',
  S3_UPLOAD_SECRET: 'secret',
}

let h: Harness

beforeAll(async () => {
  h = await startHarness()
  // Seed a real user and private group to verify complete isolation.
  await h.account('real-alice', { name: 'Alice Real' })
  await h.withDb((db) =>
    db.insert(auth.account).values({
      id: 'real-alice-google',
      accountId: 'google-sub-real-alice',
      providerId: 'google',
      userId: 'real-alice',
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  )
  await h.group({
    id: 'real-alice-group',
    name: 'Private Household',
    people: ['p-real-alice', 'p-real-bob'],
    members: [['real-alice', 'p-real-alice', 'admin']],
  })
})

afterAll(() => h.close())

beforeEach(async () => {
  await h.withDb((db) => db.delete(auth.rateLimit))
})

function appWith(reviewerLogin: ReviewerLoginSettings | undefined, baseUrl = BASE) {
  return testApp({
    pool: h.pool,
    settings: testSettings({ baseUrl, reviewerLogin }),
  })
}

function cookiePairOf(response: Response): string {
  const raw = response.headers.getSetCookie().find((c) => c.includes('better-auth.session_token='))
  if (!raw) throw new Error('Missing Better Auth session cookie')
  return raw.split(';')[0] ?? ''
}

describe('reviewer sign-in configuration and disabled 404 behavior', () => {
  it('returns 404 (no-store) on GET /reviewer-sign-in and POST /api/auth/reviewer-sign-in when unset, partially set, or malformed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const variants = [
        { label: 'both unset', env: BASE_ENV },
        { label: 'only email set', env: { ...BASE_ENV, REVIEWER_LOGIN_EMAIL: REVIEWER_EMAIL } },
        { label: 'only hash set', env: { ...BASE_ENV, REVIEWER_LOGIN_PASSWORD_HASH: REVIEWER_HASH } },
        { label: 'malformed email', env: { ...BASE_ENV, REVIEWER_LOGIN_EMAIL: 'not-an-email', REVIEWER_LOGIN_PASSWORD_HASH: REVIEWER_HASH } },
        { label: 'malformed hash', env: { ...BASE_ENV, REVIEWER_LOGIN_EMAIL: REVIEWER_EMAIL, REVIEWER_LOGIN_PASSWORD_HASH: 'bcrypt$invalid' } },
      ] as const

      for (const { label, env } of variants) {
        const settings = readSettings(env)
        expect(settings.app.reviewerLogin, label).toBeUndefined()
        const app = testApp({ pool: h.pool, settings: settings.app })

        const page = await app.fetch(new Request(`${BASE}/reviewer-sign-in`))
        expect(page.status, `${label} GET /reviewer-sign-in`).toBe(404)
        expect(page.headers.get('cache-control')).toContain('no-store')
        expect(await page.text()).not.toContain('SPA page')

        const post = await app.fetch(
          new Request(`${BASE}/api/auth/reviewer-sign-in`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: BASE },
            body: JSON.stringify({ email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD }),
          }),
        )
        expect(post.status, `${label} POST /api/auth/reviewer-sign-in`).toBe(404)
        expect(post.headers.get('cache-control')).toContain('no-store')
      }

      // Warnings must never leak the password hash or email.
      for (const call of warn.mock.calls) {
        const serialized = JSON.stringify(call)
        expect(serialized).not.toContain(REVIEWER_HASH)
        expect(serialized).not.toContain(REVIEWER_EMAIL)
      }
    } finally {
      warn.mockRestore()
    }
  })

  it('never exposes Better Auth email/password sign-in or public links in robots.txt and sitemap.xml', async () => {
    const app = appWith(REVIEWER_CONFIG)
    const baEmail = await app.fetch(
      new Request(`${BASE}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD }),
      }),
    )
    expect(baEmail.status).toBe(404)

    const robots = await (await app.fetch(new Request(`${BASE}/robots.txt`))).text()
    const sitemap = await (await app.fetch(new Request(`${BASE}/sitemap.xml`))).text()
    expect(robots).not.toContain('reviewer-sign-in')
    expect(sitemap).not.toContain('reviewer-sign-in')
  })
})

describe('hard refusal of real, OAuth-linked, and deleted accounts', () => {
  it('refuses seeding or signing in an existing real/Google account even if REVIEWER_LOGIN_EMAIL matches their email', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Seeder refuses Alice's email.
      const seedResult = await h.withDb((db) => seedReviewerCommand({ db, email: 'real-alice@example.com' }))
      expect(seedResult.exitCode).toBe(1)
      expect(seedResult.err[0]).toContain('email belongs to another account')

      // Sign-in handler refuses Alice's email even when password matches the configured hash.
      const misconfiguredApp = appWith({ email: 'real-alice@example.com', passwordHash: parsedHash })
      const response = await misconfiguredApp.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.10' },
          body: JSON.stringify({ email: 'real-alice@example.com', password: REVIEWER_PASSWORD }),
        }),
      )
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Invalid email or password' })
      expect(response.headers.getSetCookie()).toEqual([])

      // Confirm no new session was issued for real-alice.
      const [sessions] = await h.withDb((db) => db.select({ n: count() }).from(auth.session).where(eq(auth.session.userId, 'real-alice')))
      expect(sessions?.n).toBe(1) // only the initial fixture cookie from h.account
    } finally {
      warn.mockRestore()
    }
  })

  it('refuses sign-in when the reviewer user has not been seeded yet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = appWith(REVIEWER_CONFIG)
      const response = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.11' },
          body: JSON.stringify({ email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD }),
        }),
      )
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Invalid email or password' })
      expect(response.headers.getSetCookie()).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })
})

describe('seeding, authentication, rate limits, body cap, and blast-radius containment', () => {
  beforeAll(async () => {
    const first = await h.withDb((db) => seedReviewerAccount(db, { email: REVIEWER_EMAIL }))
    expect(first).toEqual({
      userId: REVIEWER_USER_ID,
      email: REVIEWER_EMAIL,
      groupId: REVIEWER_DEMO_GROUP_ID,
      userCreated: true,
      groupCreated: true,
      expensesCreated: 4,
    })
    // Re-running is idempotent and duplicates nothing.
    const second = await h.withDb((db) => seedReviewerCommand({ db, email: REVIEWER_EMAIL }))
    expect(second.exitCode).toBe(0)
    expect(second.out[0]).toContain('Seeded 0 sample expense(s).')
  })

  it('serves the reviewer HTML form with no-store, noindex, strict CSP, and sanitized next path', async () => {
    const app = appWith(REVIEWER_CONFIG)
    const ok = await app.fetch(new Request(`${BASE}/reviewer-sign-in?next=%2Fapi%2Fauth%2Foauth2%2Fauthorize%3Fclient_id%3Dchatgpt`))
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect(ok.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(ok.headers.get('content-security-policy')).toContain("script-src 'self'")
    const html = await ok.text()
    expect(html).toContain('action="/api/auth/reviewer-sign-in"')
    expect(html).toContain('value="/api/auth/oauth2/authorize?client_id=chatgpt"')
    expect(html).not.toContain('<script')

    const evilNext = await app.fetch(new Request(`${BASE}/reviewer-sign-in?next=https%3A%2F%2Fevil.example%2Fsteal`))
    expect(await evilNext.text()).toContain('name="next" value="/"')

    const badMethod = await app.fetch(new Request(`${BASE}/reviewer-sign-in`, { method: 'POST', headers: { origin: BASE } }))
    expect(badMethod.status).toBe(405)
  })

  it('enforces same-origin CSRF check and 16 KiB body cap on POST /api/auth/reviewer-sign-in', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = appWith(REVIEWER_CONFIG)
      for (const headers of [
        { 'content-type': 'application/json' },
        { 'content-type': 'application/json', origin: 'https://evil.example' },
      ]) {
        const res = await app.fetch(
          new Request(`${BASE}/api/auth/reviewer-sign-in`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD }),
          }),
        )
        expect(res.status).toBe(403)
      }

      const oversized = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.15' },
          body: JSON.stringify({ email: REVIEWER_EMAIL, password: 'x'.repeat(17 * 1024) }),
        }),
      )
      expect(oversized.status).toBe(413)
    } finally {
      warn.mockRestore()
    }
  })

  it('returns generic 401 on wrong email or wrong password and never logs password or hash', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const app = appWith(REVIEWER_CONFIG)
      const wrongEmail = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.20' },
          body: JSON.stringify({ email: 'other@agentsplit.test', password: REVIEWER_PASSWORD }),
        }),
      )
      expect(wrongEmail.status).toBe(401)
      expect(await wrongEmail.json()).toEqual({ error: 'Invalid email or password' })
      expect(wrongEmail.headers.getSetCookie()).toEqual([])

      const wrongPassword = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.20' },
          body: JSON.stringify({ email: REVIEWER_EMAIL, password: 'wrong-secret-password-999' }),
        }),
      )
      expect(wrongPassword.status).toBe(401)
      expect(await wrongPassword.json()).toEqual({ error: 'Invalid email or password' })

      const allLogs = JSON.stringify([...warn.mock.calls, ...info.mock.calls])
      expect(allLogs).toContain('Reviewer sign-in failed')
      expect(allLogs).not.toContain(REVIEWER_PASSWORD)
      expect(allLogs).not.toContain('wrong-secret-password-999')
      expect(allLogs).not.toContain(REVIEWER_HASH)
    } finally {
      warn.mockRestore()
      info.mockRestore()
    }
  })

  // Each attempt hashes a password, which is slow by design. On a busy machine 20 of them pass the default 5 seconds.
  it('enforces per-IP limit (5 / 15 min) and global attempt cap (20 / 15 min across IPs) with 429', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = appWith(REVIEWER_CONFIG)
      const attempt = (ip: string) =>
        app.fetch(
          new Request(`${BASE}/api/auth/reviewer-sign-in`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': ip },
            body: JSON.stringify({ email: REVIEWER_EMAIL, password: 'wrong-password' }),
          }),
        )

      // 5 attempts from one IP return 401; the 6th returns 429.
      for (let i = 0; i < REVIEWER_IP_LIMIT; i++) expect((await attempt('198.51.100.1')).status, `ip attempt ${i + 1}`).toBe(401)
      const sixth = await attempt('198.51.100.1')
      expect(sixth.status).toBe(429)
      expect(Number(sixth.headers.get('retry-after'))).toBeGreaterThan(0)

      // Reach global cap (20 total attempts across 4 distinct IPs: 5 each).
      for (const ip of ['198.51.100.2', '198.51.100.3', '198.51.100.4']) {
        for (let i = 0; i < REVIEWER_IP_LIMIT; i++) expect((await attempt(ip)).status, `${ip} attempt ${i + 1}`).toBe(401)
      }
      // 21st attempt from a brand-new 5th IP hits the global cap (20 / 15 min).
      const overGlobal = await attempt('198.51.100.5')
      expect(overGlobal.status).toBe(429)
      expect(Number(overGlobal.headers.get('retry-after'))).toBeGreaterThan(0)

      // Hourly cleanup removes expired counters after the 15-minute window elapses.
      const removed = await h.withDb((db) => removeExpiredReviewerRateLimits(db, new Date(Date.now() + REVIEWER_RATE_WINDOW_MS + 1000)))
      expect(removed).toBeGreaterThanOrEqual(5)
      expect(REVIEWER_GLOBAL_LIMIT).toBe(20)
    } finally {
      warn.mockRestore()
    }
  }, 30_000)

  it('signs in the seeded reviewer, issues a real Better Auth session cookie, honors safeNextPath, and isolates Demo Trip from real users', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      // Test HTTPS cookie flags (Secure, HttpOnly, SameSite=Lax, __Secure- prefix).
      const httpsOrigin = 'https://agentsplit.example'
      const httpsApp = appWith(REVIEWER_CONFIG, httpsOrigin)
      const httpsRes = await httpsApp.fetch(
        new Request(`${httpsOrigin}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: httpsOrigin, 'x-forwarded-for': '203.0.113.30' },
          body: new URLSearchParams({
            email: REVIEWER_EMAIL,
            password: REVIEWER_PASSWORD,
            next: '/api/auth/oauth2/authorize?client_id=test&state=xyz',
          }),
        }),
      )
      expect(httpsRes.status).toBe(200)
      expect(httpsRes.headers.get('location')).toBeNull()
      expect(httpsRes.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(httpsRes.headers.get('cache-control')).toBe('no-store')
      expect(httpsRes.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(httpsRes.headers.get('content-security-policy')).toContain("form-action 'self'")
      expect(httpsRes.headers.get('content-security-policy')).toContain("script-src 'self'")
      const httpsCookie = httpsRes.headers.getSetCookie()[0] ?? ''
      expect(httpsCookie).toContain('__Secure-better-auth.session_token=')
      expect(httpsCookie).toContain('HttpOnly')
      expect(httpsCookie).toContain('Secure')
      expect(httpsCookie).toContain('SameSite=Lax')
      const httpsHtml = await httpsRes.text()
      expect(httpsHtml).toContain('<meta http-equiv="refresh" content="0;url=/api/auth/oauth2/authorize?client_id=test&amp;state=xyz">')
      expect(httpsHtml).toContain('<a href="/api/auth/oauth2/authorize?client_id=test&amp;state=xyz">Continue</a>')
      expect(httpsHtml).not.toContain('<script')

      // Test form POST with unsafe next falls back to '/'.
      const app = appWith(REVIEWER_CONFIG)
      const loginRes = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, 'x-forwarded-for': '203.0.113.31' },
          body: new URLSearchParams({
            email: REVIEWER_EMAIL.toUpperCase(),
            password: REVIEWER_PASSWORD,
            next: '//evil.example/phish',
          }),
        }),
      )
      expect(loginRes.status).toBe(303)
      expect(loginRes.headers.get('location')).toBe('/')
      const cookie = cookiePairOf(loginRes)

      // Better Auth's /api/auth/get-session accepts the issued cookie.
      const sessionRes = await app.fetch(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie } }))
      expect(sessionRes.status).toBe(200)
      const sessionJson = (await sessionRes.json()) as { user?: { id: string; email: string } }
      expect(sessionJson.user?.id).toBe(REVIEWER_USER_ID)
      expect(sessionJson.user?.email).toBe(REVIEWER_EMAIL)

      // RPC directory sees ONLY Demo Trip and zero real users' groups.
      const { exit } = await webRpc(h, { tag: 'groups.directory', payload: { offset: 0 }, cookie })
      expect(exit._tag).toBe('Success')
      if (exit._tag === 'Success') {
        const value = exit.value as { groups: { id: string; name: string }[] }
        expect(value.groups.map((g) => ({ id: g.id, name: g.name }))).toEqual([{ id: REVIEWER_DEMO_GROUP_ID, name: 'Demo Trip' }])
      }

      // Full OAuth authorize → consent → token → MCP flow with the reviewer session cookie.
      const verifier = 'reviewer-pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz'
      const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url')
      const register = await app.fetch(
        new Request(`${BASE}/api/auth/oauth2/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.32' },
          body: JSON.stringify({
            client_name: 'Directory Review Client',
            redirect_uris: ['https://chatgpt.example/oauth/callback'],
            grant_types: ['authorization_code'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        }),
      )
      expect(register.status).toBe(201)
      const registered = (await register.json()) as { client_id: string }
      const oauthQuery = new URLSearchParams({
        client_id: registered.client_id,
        redirect_uri: 'https://chatgpt.example/oauth/callback',
        response_type: 'code',
        scope: 'openid profile email offline_access agentsplit:read agentsplit:write',
        resource: `${BASE}/api/mcp`,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'reviewer-state',
      })
      const authorize = await app.fetch(
        new Request(`${BASE}/api/auth/oauth2/authorize?${oauthQuery}`, {
          headers: { cookie, accept: 'text/html', 'sec-fetch-mode': 'navigate' },
        }),
      )
      expect(authorize.status).toBe(302)
      const consentTarget = new URL(authorize.headers.get('location') ?? '', BASE)
      expect(consentTarget.pathname).toBe('/settings/connections/consent')

      const consent = await app.fetch(
        new Request(`${BASE}/api/auth/oauth2/consent`, {
          method: 'POST',
          headers: { cookie, origin: BASE, 'content-type': 'application/json' },
          body: JSON.stringify({ accept: true, oauth_query: consentTarget.search.slice(1) }),
        }),
      )
      expect(consent.status).toBe(200)
      const callbackUrl = new URL(((await consent.json()) as { url: string }).url)
      const code = callbackUrl.searchParams.get('code') ?? ''
      expect(code.length).toBeGreaterThan(0)

      const tokenRes = await app.fetch(
        new Request(`${BASE}/api/auth/oauth2/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: registered.client_id,
            redirect_uri: 'https://chatgpt.example/oauth/callback',
            code,
            code_verifier: verifier,
            resource: `${BASE}/api/mcp`,
          }),
        }),
      )
      expect(tokenRes.status).toBe(200)
      const tokens = (await tokenRes.json()) as { access_token: string }
      const oauthHeaders = { authorization: `Bearer ${tokens.access_token}` }

      // MCP list_groups, get_balances, and list_expenses work on Demo Trip and never expose real-alice-group.
      const mcpGroups = (await checked(h, { name: 'list_groups', args: {}, headers: oauthHeaders })) as { groups: { id: string; name: string }[] }
      expect(mcpGroups.groups.map((g) => g.id)).toEqual([REVIEWER_DEMO_GROUP_ID])

      const balances = (await checked(h, { name: 'get_balances', args: { groupId: REVIEWER_DEMO_GROUP_ID }, headers: oauthHeaders })) as {
        currencies: { currencyCode: string; balances: Record<string, { paid: string; paidFor: string; total: string }> }[]
      }
      const usd = balances.currencies.find((b) => b.currencyCode === 'USD')
      expect(usd?.balances).toEqual({
        'reviewer-demo-p-reviewer': { paid: '37.00', paidFor: '0.00', total: '37.00' },
        'reviewer-demo-p-alex': { paid: '1.00', paidFor: '0.00', total: '1.00' },
        'reviewer-demo-p-sam': { paid: '0.00', paidFor: '3.00', total: '-3.00' },
        'reviewer-demo-p-priya': { paid: '0.00', paidFor: '35.00', total: '-35.00' },
      })

      const expensesList = (await checked(h, { name: 'list_expenses', args: { groupId: REVIEWER_DEMO_GROUP_ID }, headers: oauthHeaders })) as {
        expenses: { title: string }[]
      }
      expect(expensesList.expenses.map((e) => e.title).sort()).toEqual(['Airport taxi', 'Grocery run', 'Harbor Grill', 'Museum tickets'])

      // Direct read of a real user's group is denied.
      const denied = await h.mcp.failure({ name: 'get_balances', args: { groupId: 'real-alice-group' }, headers: oauthHeaders })
      expect(denied.code).toBe('FORBIDDEN')

      // Audit log recorded success without leaking credentials.
      expect(JSON.stringify(info.mock.calls)).toContain('Reviewer sign-in succeeded')
      expect(JSON.stringify(info.mock.calls)).not.toContain(REVIEWER_PASSWORD)
    } finally {
      info.mockRestore()
    }
  })

  it('uses 200 HTML meta-refresh only for HTML OAuth authorize continuations and keeps 303/JSON for other responses', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const app = appWith(REVIEWER_CONFIG)

      // Ordinary HTML form redirect (next=/) keeps 303 See Other.
      const rootRes = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, 'x-forwarded-for': '203.0.113.35' },
          body: new URLSearchParams({
            email: REVIEWER_EMAIL,
            password: REVIEWER_PASSWORD,
            next: '/',
          }),
        }),
      )
      expect(rootRes.status).toBe(303)
      expect(rootRes.headers.get('location')).toBe('/')
      expect(rootRes.headers.get('cache-control')).toBe('no-store')
      expect(cookiePairOf(rootRes)).toContain('better-auth.session_token=')

      // Bare /api/auth/oauth2/authorize (without query string) also uses 200 HTML handoff.
      const bareOAuthRes = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, 'x-forwarded-for': '203.0.113.35' },
          body: new URLSearchParams({
            email: REVIEWER_EMAIL,
            password: REVIEWER_PASSWORD,
            next: '/api/auth/oauth2/authorize',
          }),
        }),
      )
      expect(bareOAuthRes.status).toBe(200)
      expect(bareOAuthRes.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(bareOAuthRes.headers.get('cache-control')).toBe('no-store')
      expect(bareOAuthRes.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(cookiePairOf(bareOAuthRes)).toContain('better-auth.session_token=')
      const bareHtml = await bareOAuthRes.text()
      expect(bareHtml).toContain('<meta http-equiv="refresh" content="0;url=/api/auth/oauth2/authorize">')
      expect(bareHtml).toContain('<a href="/api/auth/oauth2/authorize">Continue</a>')

      // Special query characters (&, =, %2F, +, ;) survive intact and HTML attribute breakout is impossible.
      const specialNext = '/api/auth/oauth2/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fchatgpt.example%2Fcb&scope=openid+profile&state=a;b&bad="><script>'
      const specialRes = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, 'x-forwarded-for': '203.0.113.35' },
          body: new URLSearchParams({
            email: REVIEWER_EMAIL,
            password: REVIEWER_PASSWORD,
            next: specialNext,
          }),
        }),
      )
      expect(specialRes.status).toBe(200)
      const specialHtml = await specialRes.text()
      const expectedEscaped =
        '/api/auth/oauth2/authorize?client_id=c1&amp;redirect_uri=https%3A%2F%2Fchatgpt.example%2Fcb&amp;scope=openid+profile&amp;state=a;b&amp;bad=%22%3E%3Cscript%3E'
      expect(specialHtml).toContain(`<meta http-equiv="refresh" content="0;url=${expectedEscaped}">`)
      expect(specialHtml).toContain(`<a href="${expectedEscaped}">Continue</a>`)
      expect(specialHtml).not.toContain('<script')

      // JSON POST stays JSON even when next targets /api/auth/oauth2/authorize.
      const jsonRes = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.35' },
          body: JSON.stringify({
            email: REVIEWER_EMAIL,
            password: REVIEWER_PASSWORD,
            next: '/api/auth/oauth2/authorize?client_id=test&state=xyz',
          }),
        }),
      )
      expect(jsonRes.status).toBe(200)
      expect(jsonRes.headers.get('content-type')).toContain('application/json')
      expect(cookiePairOf(jsonRes)).toContain('better-auth.session_token=')
      expect(await jsonRes.json()).toEqual({ ok: true, redirectTo: '/api/auth/oauth2/authorize?client_id=test&state=xyz' })
    } finally {
      info.mockRestore()
    }
  })

  it('prevents the reviewer account from inviting non-example.com/agentsplit.test emails and from triggering owner bootstrap', async () => {
    const reviewer = { ...principal(REVIEWER_USER_ID, { name: 'Demo Reviewer' }), email: REVIEWER_EMAIL }

    // Group invitation to a real email domain is refused.
    for (const badEmail of ['person@gmail.com', 'person@evil-example.com', 'person@sub.example.com']) {
      await expect(
        h.tx((tx) =>
          changeAccess(tx, {
            principal: reviewer,
            baseUrl: BASE,
            idempotencyKey: null,
            request: { action: 'invite', groupId: REVIEWER_DEMO_GROUP_ID, participantId: 'reviewer-demo-p-alex', email: badEmail },
          }),
        ),
        badEmail,
      ).rejects.toBeInstanceOf(Forbidden)
    }

    // Creating a new group with a real invitee email is refused and rolls back.
    await expect(
      h.tx((tx) =>
        createGroup(tx, {
          principal: reviewer,
          baseUrl: BASE,
          groupId: 'reviewer-blocked-group',
          idempotencyKey: null,
          group: {
            name: 'Blocked Group',
            slug: null,
            information: '',
            defaultCurrency: 'USD',
            participants: [{ name: 'External', email: 'external@gmail.com' }],
          },
        }),
      ),
    ).rejects.toBeInstanceOf(Forbidden)
    const [rolledBackGroup] = await h.withDb((db) => db.select({ id: groups.id }).from(groups).where(eq(groups.id, 'reviewer-blocked-group')))
    expect(rolledBackGroup).toBeUndefined()

    // Creating an ungrouped expense inviting a real email is refused.
    await expect(
      h.tx((tx) =>
        createUngroupedExpense(tx, {
          principal: reviewer,
          baseUrl: BASE,
          expenseId: 'reviewer-blocked-priv',
          idempotencyKey: null,
          people: [
            { kind: 'account', id: 'me', userId: REVIEWER_USER_ID },
            { kind: 'email', id: 'friend', name: 'Friend', email: 'friend@gmail.com' },
          ],
          expense: draft({ payer: 'me', people: ['me', 'friend'], title: 'Coffee', amount: '10.00' }),
        }),
      ),
    ).rejects.toBeInstanceOf(Forbidden)

    // Inviting @example.com and @agentsplit.test addresses succeeds.
    const allowed1 = await h.tx((tx) =>
      changeAccess(tx, {
        principal: reviewer,
        baseUrl: BASE,
        idempotencyKey: null,
        request: { action: 'invite', groupId: REVIEWER_DEMO_GROUP_ID, participantId: 'reviewer-demo-p-alex', email: 'alex@example.com' },
      }),
    )
    expect(allowed1.invitation?.email).toBe('alex@example.com')

    const allowed2 = await h.tx((tx) =>
      changeAccess(tx, {
        principal: reviewer,
        baseUrl: BASE,
        idempotencyKey: null,
        request: { action: 'invite', groupId: REVIEWER_DEMO_GROUP_ID, participantId: 'reviewer-demo-p-sam', email: 'sam@agentsplit.test' },
      }),
    )
    expect(allowed2.invitation?.email).toBe('sam@agentsplit.test')

    // Ordinary real users can still invite arbitrary email domains.
    const realAlice = principal('real-alice', { name: 'Alice Real' })
    const normalInvite = await h.tx((tx) =>
      changeAccess(tx, {
        principal: realAlice,
        baseUrl: BASE,
        idempotencyKey: null,
        request: { action: 'invite', groupId: 'real-alice-group', participantId: 'p-real-bob', email: 'bob@gmail.com' },
      }),
    )
    expect(normalInvite.invitation?.email).toBe('bob@gmail.com')
    const [stored] = await h.withDb((db) => db.select({ email: invitations.email }).from(invitations).where(eq(invitations.id, normalInvite.invitation?.id ?? '')))
    expect(stored?.email).toBe('bob@gmail.com')

    // Reviewer user can never claim legacy groups via owner bootstrap.
    expect(
      await h.withDb((db) =>
        bootstrapOwner(db, {
          user: { id: REVIEWER_USER_ID, email: REVIEWER_EMAIL, emailVerified: true },
          bootstrapEmail: REVIEWER_EMAIL,
        }),
      ),
    ).toBe(false)
  })

  it('refuses sign-in if an OAuth account row is linked to reviewer-demo-account or after account deletion', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = appWith(REVIEWER_CONFIG)

      // Link a synthetic OAuth account row to reviewer-demo-account: sign-in and re-seed must refuse.
      await h.withDb((db) =>
        db.insert(auth.account).values({
          id: 'reviewer-oauth-link',
          accountId: 'google-sub-should-not-exist',
          providerId: 'google',
          userId: REVIEWER_USER_ID,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      )
      const withOauth = await app.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.40' },
          body: JSON.stringify({ email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD }),
        }),
      )
      expect(withOauth.status).toBe(401)
      expect(withOauth.headers.getSetCookie()).toEqual([])

      const seedWithOauth = await h.withDb((db) => seedReviewerCommand({ db, email: REVIEWER_EMAIL }))
      expect(seedWithOauth.exitCode).toBe(1)
      expect(seedWithOauth.err[0]).toContain('OAuth provider link')

      // Remove the OAuth row, then delete the reviewer account via deleteAccount (as agentsplit-delete-account does).
      await h.withDb((db) => db.delete(auth.account).where(eq(auth.account.id, 'reviewer-oauth-link')))
      await h.withDb((db) => serializable(db, (tx) => deleteAccount(tx, { userId: REVIEWER_USER_ID })))
      const [deletedRow] = await h.withDb((db) => db.select().from(deletedAccounts).where(eq(deletedAccounts.userId, REVIEWER_USER_ID)))
      expect(deletedRow?.userId).toBe(REVIEWER_USER_ID)

      // Even if someone points REVIEWER_LOGIN_EMAIL at the deleted account's tombstoned email, sign-in refuses.
      const deletedEmail = `deleted-${REVIEWER_USER_ID}@agentsplit.invalid`
      const deletedApp = appWith({ email: deletedEmail, passwordHash: parsedHash })
      const afterDelete = await deletedApp.fetch(
        new Request(`${BASE}/api/auth/reviewer-sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.41' },
          body: JSON.stringify({ email: deletedEmail, password: REVIEWER_PASSWORD }),
        }),
      )
      expect(afterDelete.status).toBe(401)
      expect(afterDelete.headers.getSetCookie()).toEqual([])

      // Re-seeding a deleted reviewer account also refuses.
      const seedAfterDelete = await h.withDb((db) => seedReviewerCommand({ db, email: REVIEWER_EMAIL }))
      expect(seedAfterDelete.exitCode).toBe(1)
      expect(seedAfterDelete.err[0]).toContain('previously deleted')
    } finally {
      warn.mockRestore()
    }
  })
})
