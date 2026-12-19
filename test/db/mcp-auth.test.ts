// The MCP path verifies credentials without building Better Auth. These tests
// hold it to Better Auth's own answers on the same rows.
import { createDpopReplayStore, DPOP_SIGNING_ALGORITHMS } from 'better-auth/oauth2'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apikey, jwks } from '../../db/schema/auth'
import { verifyApiKey } from '~/server/auth/api-key'
import { readApiKey } from '~/server/auth/authenticate'
import { DPOP_ALGORITHMS, protectedResourceMetadata } from '~/server/auth/challenge'
import { createAuth } from '~/server/auth/auth'
import { loadJwks, replayStore } from '~/server/auth/oauth'
import { sha256Base64url } from '~/server/core/ids'
import { LIMITS } from '~/shared/limits'
import { testSettings } from '../kit/config'
import { counter } from '../kit/ids'
import { OAUTH_SCOPES } from '../kit/mcp'
import { BASE, startHarness, type Harness } from './harness'

let h: Harness
beforeAll(async () => {
  h = await startHarness()
  await h.account('alice')
})
afterAll(() => h.close())

describe('copied Better Auth values', () => {
  it('lists the DPoP algorithms Better Auth accepts', () => {
    expect([...DPOP_ALGORITHMS]).toEqual([...DPOP_SIGNING_ALGORITHMS])
  })

  it('reads the same JWKS that Better Auth publishes, rotated keys within the grace period included', async () => {
    const day = 24 * 60 * 60 * 1000
    const key = (id: string, x: string, data: { expiresAt: Date | null; alg: string | null; crv: string | null }) => ({
      id,
      publicKey: JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x }),
      privateKey: 'unused',
      createdAt: new Date(Date.now() - 60 * day),
      ...data,
    })
    await h.withDb((db) =>
      db.insert(jwks).values([
        key('jwk-current', 'a'.repeat(43), { expiresAt: null, alg: null, crv: null }),
        key('jwk-rotated', 'b'.repeat(43), { expiresAt: new Date(Date.now() - 10 * day), alg: 'EdDSA', crv: 'Ed25519' }),
        key('jwk-retired', 'c'.repeat(43), { expiresAt: new Date(Date.now() - 31 * day), alg: 'EdDSA', crv: null }),
      ]),
    )
    const published = (await (await h.betterAuth(new Request(`${BASE}/api/auth/jwks`))).json()) as { keys: { kid: string }[] }
    const ours = await h.withDb((db) => loadJwks(db))
    const byKid = (keys: readonly { kid: string }[]) => [...keys].sort((a, b) => a.kid.localeCompare(b.kid))
    expect(byKid(ours.keys)).toEqual(byKid(published.keys))
    expect(ours.keys.map((k) => k.kid)).not.toContain('jwk-retired')
  })

  it('reserves a DPoP proof in the same row as Better Auth, so each refuses a proof that the other saw', async () => {
    const theirs = await h.withDb(async (db) => createDpopReplayStore((await createAuth({ ...testSettings(), db }).$context).internalAdapter))
    const now = new Date()
    const proof = (key: string) => ({ key, now, expiresAt: new Date(now.getTime() + 60_000) })
    const ours = (key: string) => h.withDb(async (db) => replayStore(db).reserve(proof(key)))
    expect(await ours('proof-ours-first')).toBe(true)
    expect(await theirs.reserve(proof('proof-ours-first'))).toBe(false)
    expect(await theirs.reserve(proof('proof-theirs-first'))).toBe(true)
    expect(await ours('proof-theirs-first')).toBe(false)
  })
})

describe('protected-resource metadata', () => {
  it.each([
    ['/.well-known/oauth-protected-resource', `${BASE}/mcp`],
    ['/.well-known/oauth-protected-resource/mcp', `${BASE}/mcp`],
    ['/.well-known/oauth-protected-resource/api/mcp', `${BASE}/api/mcp`],
  ])('lists offline_access with the read and write scopes for %s, on GET and HEAD', async (path, resource) => {
    const r = protectedResourceMetadata(new Request(`${BASE}${path}`), BASE)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({
      resource,
      authorization_servers: [`${BASE}/api/auth`],
      bearer_methods_supported: ['header'],
      dpop_signing_alg_values_supported: ['EdDSA', 'ES256', 'ES512', 'PS256', 'RS256'],
      scopes_supported: [...OAUTH_SCOPES],
    })
    const head = protectedResourceMetadata(new Request(`${BASE}${path}`, { method: 'HEAD' }), BASE)
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    expect(protectedResourceMetadata(new Request(`${BASE}${path}`, { method: 'POST' }), BASE).status).toBe(405)
  })

  it('differs from Better Auth’s own document only by offline_access', async () => {
    const theirs = await h.betterAuth(new Request(`${BASE}/.well-known/oauth-protected-resource/mcp`))
    expect(theirs.status).toBe(200)
    const body = (await theirs.json()) as { scopes_supported: string[] }
    const ours = (await protectedResourceMetadata(new Request(`${BASE}/.well-known/oauth-protected-resource/mcp`), BASE).json()) as Record<string, unknown>
    expect({ ...body, scopes_supported: [...body.scopes_supported, 'offline_access'] }).toEqual(ours)
  })
})

describe('API key headers', () => {
  const key = `agentsplit_${'k'.repeat(40)}`
  const other = `agentsplit_${'o'.repeat(40)}`
  const read = (headers: Record<string, string>) => readApiKey(new Headers(headers))
  it('reads the raw key from X-API-Key or Bearer, and refuses ambiguity', () => {
    expect(read({ 'x-api-key': key })).toBe(key)
    expect(read({ 'X-API-KEY': key })).toBe(key)
    expect(read({ authorization: `Bearer ${key}` })).toBe(key)
    expect(read({ authorization: `bearer ${key}` })).toBe(key)
    expect(read({ 'x-api-key': key, authorization: `Bearer ${key}` })).toBe(key)
    expect(read({ 'x-api-key': key, authorization: `Bearer ${other}` })).toBeUndefined()
    // A malformed second header never falls back to the valid one.
    for (const authorization of [`Basic ${key}`, `Bearer ${key} extra`, `Bearer a,b${key}`, 'Bearer short', `Bearer ${'x'.repeat(4097)}`])
      expect(read({ 'x-api-key': key, authorization })).toBeUndefined()
    expect(read({ 'x-api-key': `${key},${key}` })).toBeUndefined()
    expect(read({})).toBeUndefined()
  })
})

describe('API key verification', () => {
  const owners = counter('key-owner')
  /** Two keys with the same row state, of a new account so the key cap never applies: Better Auth verifies one, the MCP path the other. */
  async function twins(state: Partial<typeof apikey.$inferInsert>) {
    const { id: userId } = await h.account(owners())
    const created = await h.authApi(async (api) => [await api.createApiKey({ body: { userId } }), await api.createApiKey({ body: { userId } })])
    if (Object.keys(state).length) for (const k of created) await h.withDb((db) => db.update(apikey).set(state).where(eq(apikey.id, k.id)))
    return { theirs: created[0]!, ours: created[1]! }
  }
  const row = (id: string) => h.withDb(async (db) => (await db.select().from(apikey).where(eq(apikey.id, id)))[0] ?? null)
  /** The fields a verification may change, with times reduced to whether they moved. */
  const state = (r: typeof apikey.$inferSelect | null, before: typeof apikey.$inferSelect | null) =>
    r && {
      requestCount: r.requestCount,
      remaining: r.remaining,
      lastRequestMoved: r.lastRequest?.getTime() !== before?.lastRequest?.getTime(),
      lastRefillMoved: r.lastRefillAt?.getTime() !== before?.lastRefillAt?.getTime(),
      enabled: r.enabled,
    }

  const now = () => new Date()
  const ago = (ms: number) => new Date(Date.now() - ms)
  /** The window of LIMITS.apiKeyRequestsPerMinute. */
  const MINUTE = 60_000
  const cases: [string, Partial<typeof apikey.$inferInsert>][] = [
    ['a new key', {}],
    ['a disabled key', { enabled: false }],
    ['an expired key', { expiresAt: ago(1000) }],
    ['a key that expires later', { expiresAt: new Date(Date.now() + 3_600_000) }],
    ['a key inside its window', { lastRequest: ago(5_000), requestCount: 7 }],
    ['a key at its limit', { lastRequest: ago(5_000), requestCount: LIMITS.apiKeyRequestsPerMinute }],
    ['a key whose window has passed', { lastRequest: ago(MINUTE + 1_000), requestCount: LIMITS.apiKeyRequestsPerMinute }],
    ['a key without rate limiting', { rateLimitEnabled: false, lastRequest: ago(5_000), requestCount: 2 * LIMITS.apiKeyRequestsPerMinute }],
    ['a key without a limit window', { rateLimitTimeWindow: null }],
    ['a key with quota left', { remaining: 2 }],
    ['a key with no quota and no refill', { remaining: 0 }],
    ['a key whose quota refills', { remaining: 0, refillAmount: 5, refillInterval: 1000, lastRefillAt: ago(5_000) }],
    ['a key whose quota refills later', { remaining: 0, refillAmount: 5, refillInterval: 3_600_000, lastRefillAt: now() }],
  ]

  it.each(cases)('answers as Better Auth for %s', async (_name, initial) => {
    const { theirs, ours } = await twins(initial)
    const [beforeTheirs, beforeOurs] = [await row(theirs.id), await row(ours.id)]
    const expected = await h.authApi((api) => api.verifyApiKey({ body: { key: theirs.key } }))
    const actual = await h.withDb((db) => verifyApiKey(db, ours.key))
    expect(actual.valid).toBe(expected.valid)
    if (!actual.valid) {
      // Better Auth reports the reason through error.code.
      const code = (expected.error as { code?: string } | null)?.code
      expect({ ours: actual.code }).toEqual({ ours: code === 'KEY_NOT_FOUND' ? 'INVALID_API_KEY' : code })
    } else expect(actual.key.referenceId).toBe(expected.key?.referenceId)
    expect(state(await row(ours.id), beforeOurs)).toEqual(state(await row(theirs.id), beforeTheirs))
  })

  it('refuses an unknown key and stores the same hash Better Auth stores', async () => {
    expect(await h.withDb((db) => verifyApiKey(db, `agentsplit_${'z'.repeat(40)}`))).toEqual({ valid: false, code: 'INVALID_API_KEY' })
    const created = await h.authApi((api) => api.createApiKey({ body: { userId: 'alice' } }))
    expect((await row(created.id))?.key).toBe(sha256Base64url(created.key))
    expect(created.key.startsWith('agentsplit_')).toBe(true)
    expect((await row(created.id))?.expiresAt).toBeNull()
  })

  it('says how long a rate-limited key waits', async () => {
    const { ours } = await twins({ lastRequest: ago(20_000), requestCount: LIMITS.apiKeyRequestsPerMinute })
    const result = await h.withDb((db) => verifyApiKey(db, ours.key))
    expect(result).toMatchObject({ valid: false, code: 'RATE_LIMITED' })
    if (!result.valid && result.code === 'RATE_LIMITED') expect(result.tryAgainInMs).toBeGreaterThan(MINUTE - 21_000)
  })
})
