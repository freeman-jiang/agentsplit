// Auth route surface checks: only the Better Auth routes that AgentSplit uses
// are reachable, bodies stay within the auth envelope, and authenticated auth
// writes share the account's per-minute write budget.
import { count, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apikey, oauthClient, user } from '../../db/schema/auth'
import { hashReviewerPassword, parseReviewerPasswordHash } from '~/server/core/reviewer'
import { takeWrite } from '~/server/rate-limit'
import { LIMITS, tooManyWritesMessage } from '~/shared/limits'
import { testSettings } from '../kit/config'
import { BASE, startHarness, testApp, type Harness } from './harness'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})
afterAll(() => h.close())

describe('auth route allowlist and limits', () => {
  it('refuses unused Better Auth routes with 404 and writes nothing', async () => {
    const alice = await h.account('alice', { name: 'Alice' })
    const key = await h.apiKeyWithId('alice')
    const headers = { 'content-type': 'application/json', cookie: alice.cookie, origin: BASE }

    const unused: readonly [string, string, object | undefined][] = [
      ['POST', '/api/auth/update-user', { name: 'x'.repeat(200), image: 'https://evil.example/a.png' }],
      [
        'POST',
        '/api/auth/oauth2/create-client',
        {
          client_name: 'x'.repeat(200),
          redirect_uris: ['http://127.0.0.1/callback'],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code'],
          response_types: ['code'],
        },
      ],
      ['POST', '/api/auth/oauth2/update-client', { client_id: 'missing', update: { client_name: 'Changed' } }],
      ['POST', '/api/auth/oauth2/delete-client', { client_id: 'missing' }],
      ['GET', '/api/auth/oauth2/get-clients', undefined],
      ['GET', '/api/auth/oauth2/get-consents', undefined],
      ['POST', '/api/auth/oauth2/update-consent', { id: 'missing', update: { scopes: ['openid'] } }],
      ['POST', '/api/auth/oauth2/introspect', { token: 'fake' }],
      ['POST', '/api/auth/oauth2/continue', { selected: true }],
      ['GET', '/api/auth/api-key/list', undefined],
      ['POST', '/api/auth/api-key/update', { keyId: key.id, name: 'Renamed' }],
      ['POST', '/api/auth/api-key/delete', { keyId: key.id }],
      ['GET', '/api/auth/token', undefined],
      ['GET', '/api/auth/list-sessions', undefined],
      ['GET', '/api/auth/list-accounts', undefined],
      ['POST', '/api/auth/revoke-sessions', {}],
      ['POST', '/api/auth/admin/oauth2/create-client', { redirect_uris: ['http://127.0.0.1/callback'] }],
      ['GET', '/api/auth/ok', undefined],
      ['GET', '/.well-known/openid-configuration/api/auth', undefined],
    ]

    for (const [method, path, body] of unused) {
      const response = await h.fetch(
        new Request(`${BASE}${path}`, {
          method,
          headers: body === undefined ? { cookie: alice.cookie } : headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
      expect(response.status, `${method} ${path}`).toBe(404)
    }

    // Direct Better Auth handler calls (hooks.before) also refuse unused routes.
    const directUpdate = await h.betterAuth(
      new Request(`${BASE}/api/auth/update-user`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Changed' }),
      }),
    )
    expect(directUpdate.status).toBe(404)

    const [row] = await h.withDb((db) => db.select({ name: user.name, image: user.image }).from(user).where(eq(user.id, 'alice')))
    expect(row).toEqual({ name: 'Alice', image: null })

    const [clients] = await h.withDb((db) => db.select({ n: count() }).from(oauthClient))
    expect(clients?.n).toBe(0)

    const [storedKey] = await h.withDb((db) => db.select({ id: apikey.id, name: apikey.name }).from(apikey).where(eq(apikey.id, key.id)))
    expect(storedKey).toEqual({ id: key.id, name: null })
  })

  it('refuses auth request bodies over 16 KiB with 413', async () => {
    const oversized = JSON.stringify({
      client_name: 'a'.repeat(17 * 1024),
      redirect_uris: ['http://127.0.0.1/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      application_type: 'native',
    })
    const response = await h.fetch(
      new Request(`${BASE}/api/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.42' },
        body: oversized,
      }),
    )
    expect(response.status).toBe(413)
    const [clients] = await h.withDb((db) => db.select({ n: count() }).from(oauthClient))
    expect(clients?.n).toBe(0)
  })

  it('charges the account write budget on authenticated auth write routes', async () => {
    const bob = await h.account('bob')
    const ahead = new Date(Date.now() + 60_000)
    for (let i = 0; i < LIMITS.writesPerMinute; i++) await h.withDb((db) => takeWrite(db, { userId: 'bob', at: ahead }))

    const headers = { 'content-type': 'application/json', cookie: bob.cookie, origin: BASE }
    const calls: readonly [string, object][] = [
      ['/api/auth/api-key/create', { name: 'Agent' }],
      ['/api/auth/oauth2/consent', { accept: true }],
      ['/api/auth/oauth2/delete-consent', { id: 'missing' }],
      ['/api/auth/link-social', { provider: 'google' }],
    ]
    for (const [path, body] of calls) {
      const response = await h.fetch(new Request(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) }))
      expect(response.status, path).toBe(429)
      const payload = (await response.json()) as { message?: string }
      expect(payload.message).toBe(tooManyWritesMessage(1))
    }

    const [keys] = await h.withDb((db) => db.select({ n: count() }).from(apikey).where(eq(apikey.referenceId, 'bob')))
    expect(keys?.n).toBe(0)
  })

  it('enforces API key name length and never checks another account from an unauthenticated body', async () => {
    const carol = await h.account('carol')
    const headers = { 'content-type': 'application/json', cookie: carol.cookie, origin: BASE }

    const tooLong = await h.fetch(
      new Request(`${BASE}/api/auth/api-key/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'x'.repeat(LIMITS.apiKeyNameMax + 1) }),
      }),
    )
    expect(tooLong.status).toBe(400)

    const valid = await h.fetch(
      new Request(`${BASE}/api/auth/api-key/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Claude Code' }),
      }),
    )
    expect(valid.status).toBe(200)

    // Fill carol to the key cap, then confirm an unauthenticated request naming carol gets 401, not 403.
    for (let i = 1; i < LIMITS.apiKeys; i++) await h.apiKey('carol')
    const unauth = await h.fetch(
      new Request(`${BASE}/api/auth/api-key/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ userId: 'carol', name: 'Probe' }),
      }),
    )
    expect(unauth.status).toBe(401)
  })

  it('keeps discovery, JWKS, session lookup and sign-out reachable with safe cache headers', async () => {
    const dave = await h.account('dave')
    const protectedResource = await h.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource/api/mcp`))
    expect(protectedResource.status).toBe(200)
    expect(protectedResource.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=300, stale-while-revalidate=60, stale-if-error=86400')
    const discovery = await h.fetch(new Request(`${BASE}/.well-known/oauth-authorization-server/api/auth`))
    expect(discovery.status).toBe(200)
    expect(discovery.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=300, stale-while-revalidate=60')
    const jwks = await h.fetch(new Request(`${BASE}/api/auth/jwks`))
    expect(jwks.status).toBe(200)
    expect(jwks.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=300, stale-while-revalidate=60')
    const session = await h.fetch(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie: dave.cookie } }))
    expect(session.status).toBe(200)
    expect(session.headers.get('cache-control')).toBe('no-store')
    const out = await h.fetch(
      new Request(`${BASE}/api/auth/sign-out`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: dave.cookie, origin: BASE },
        body: '{}',
      }),
    )
    expect(out.status).toBe(200)
    expect(out.headers.get('cache-control')).toBe('no-store')
  })

  it('keeps reviewer sign-in routes 404 when disabled and enforces the 16 KiB body cap when enabled', async () => {
    const disabledPage = await h.fetch(new Request(`${BASE}/reviewer-sign-in`))
    expect(disabledPage.status).toBe(404)
    expect(disabledPage.headers.get('cache-control')).toContain('no-store')

    const disabledPost = await h.fetch(
      new Request(`${BASE}/api/auth/reviewer-sign-in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ email: 'reviewer@agentsplit.test', password: 'password-123456' }),
      }),
    )
    expect(disabledPost.status).toBe(404)
    expect(disabledPost.headers.get('cache-control')).toContain('no-store')

    const passwordHash = parseReviewerPasswordHash(hashReviewerPassword('reviewer-test-password-123'))
    if (!passwordHash) throw new Error('Expected valid scrypt hash')
    const enabled = testApp({
      pool: h.pool,
      settings: testSettings({ reviewerLogin: { email: 'reviewer@agentsplit.test', passwordHash } }),
    })

    const enabledPage = await enabled.fetch(new Request(`${BASE}/reviewer-sign-in`))
    expect(enabledPage.status).toBe(200)
    expect(enabledPage.headers.get('cache-control')).toBe('no-store')

    const oversized = await enabled.fetch(
      new Request(`${BASE}/api/auth/reviewer-sign-in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, 'x-forwarded-for': '203.0.113.55' },
        body: JSON.stringify({ email: 'reviewer@agentsplit.test', password: 'p'.repeat(17 * 1024) }),
      }),
    )
    expect(oversized.status).toBe(413)
  })
})
