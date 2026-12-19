// 0026 on a database migrated up to 0025: existing DCR and warm-cache CIMD
// clients linked only to /api/mcp receive sibling /mcp oauth_resource and
// oauth_client_resource rows, so they can authorize for both /api/mcp and /mcp.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MIGRATIONS_DIR, runMigrations } from '../../db/migrate'
import { oauthClient, oauthClientResource, oauthResource, user } from '../../db/schema/auth'
import { makeDb } from '~/server/core/db'
import { LEGACY_MCP_PATH, MCP_PATH } from '~/shared/mcp'
import { emptyDatabase } from '../kit/database'
import { mcpClient, OAUTH_SCOPES } from '../kit/mcp'
import { principal, userRows } from '../kit/people'
import { seedGroup } from '../kit/seed'
import { signIn } from '../kit/session'
import { BASE, LEGACY_MCP_URL, MCP_URL, SECRET, testApp } from './harness'

const { CIMD_CLIENT_ID, CIMD_METADATA } = vi.hoisted(() => {
  const clientId = 'https://agent.example/oauth/client-metadata.json'
  return {
    CIMD_CLIENT_ID: clientId,
    CIMD_METADATA: {
      client_id: clientId,
      client_name: 'Cached CIMD Agent',
      client_uri: 'https://agent.example',
      redirect_uris: ['http://127.0.0.1/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  }
})

// A warm-cache CIMD client should not even need a network refetch during authorize,
// but mock the transport so no real network call can ever occur.
vi.mock('@better-auth/cimd/node', () => ({
  fetchClientMetadataResource: async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === CIMD_CLIENT_ID) return Response.json(CIMD_METADATA, { headers: { 'cache-control': 'max-age=3600' } })
    throw new Error(`Unexpected network request: ${url}`)
  },
}))

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)))
const sha256 = async (text: string) => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))

function migrationsUpTo(last: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentsplit-migrations-'))
  cpSync(MIGRATIONS_DIR, dir, { recursive: true })
  const journalPath = join(dir, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] }
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= last) }))
  return dir
}

let database: Awaited<ReturnType<typeof emptyDatabase>>
let before = ''

beforeAll(async () => {
  database = await emptyDatabase()
  before = migrationsUpTo(25)
  await runMigrations({ pool: database.pool, dir: before })
})

afterAll(async () => {
  rmSync(before, { recursive: true, force: true })
  await database.close()
})

describe('migration 0026', () => {
  it('backfills /mcp oauth_resource and oauth_client_resource rows idempotently for existing DCR and CIMD clients', async () => {
    const alice = principal('mig26-alice', { name: 'Alice' })
    const dcrClientId = 'legacy-dcr-client-1'
    const otherOriginLegacy = 'https://example.test/api/mcp'
    const otherOriginShort = 'https://example.test/mcp'
    const scopes = [...OAUTH_SCOPES]

    const db = makeDb(database.pool)
    await db.insert(user).values(userRows([alice], { verified: true }))
    const session = await signIn(db, { userId: alice.userId, secret: SECRET, baseUrl: BASE })
    await db.transaction((tx) =>
      seedGroup(tx, {
        groupId: 'mig26-group',
        slug: null,
        name: 'Mig26 Home',
        people: [{ id: 'mig26-p1', name: 'Alice' }],
        creator: alice,
        members: [{ userId: alice.userId, participantId: 'mig26-p1', role: 'admin' }],
      }),
    )

    // Pre-0026 state: only /api/mcp resource rows and /api/mcp client links exist (for BASE and another origin).
    const now = new Date()
    await db.insert(oauthResource).values([
      { id: 'res-legacy-base', identifier: LEGACY_MCP_URL, name: 'AgentSplit', allowedScopes: scopes, createdAt: now, updatedAt: now },
      { id: 'res-legacy-other', identifier: otherOriginLegacy, name: 'AgentSplit', allowedScopes: scopes, createdAt: now, updatedAt: now },
    ])
    await db.insert(oauthClient).values([
      {
        id: 'oc-dcr',
        clientId: dcrClientId,
        name: 'Legacy DCR',
        redirectUris: ['http://127.0.0.1/callback'],
        tokenEndpointAuthMethod: 'none',
        grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'],
        applicationType: 'native',
        scopes,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'oc-cimd',
        clientId: CIMD_CLIENT_ID,
        clientDiscoveryId: 'cimd',
        name: 'Cached CIMD Agent',
        redirectUris: ['http://127.0.0.1/callback'],
        tokenEndpointAuthMethod: 'none',
        grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'],
        scopes,
        metadata: {
          cimd: {
            cachedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
          },
        },
        createdAt: now,
        updatedAt: now,
      },
    ])
    await db.insert(oauthClientResource).values([
      { id: 'ocr-dcr-legacy', clientId: dcrClientId, resourceId: LEGACY_MCP_URL, createdAt: now },
      { id: 'ocr-cimd-legacy', clientId: CIMD_CLIENT_ID, resourceId: LEGACY_MCP_URL, createdAt: now },
    ])

    const app = testApp({ pool: database.pool })

    // Before migration 0026: authorizing the legacy DCR client for /mcp fails with invalid_target.
    const preQuery = new URLSearchParams({
      client_id: dcrClientId,
      redirect_uri: 'http://127.0.0.1:53000/callback',
      response_type: 'code',
      scope: scopes.join(' '),
      resource: MCP_URL,
      code_challenge: await sha256(random()),
      code_challenge_method: 'S256',
      state: random(8),
    })
    const preAuthorize = await app.fetch(
      new Request(`${BASE}/api/auth/oauth2/authorize?${preQuery}`, {
        headers: { cookie: session.header, accept: 'text/html', 'sec-fetch-mode': 'navigate', 'x-forwarded-for': '198.51.100.201' },
      }),
    )
    expect(preAuthorize.status).toBe(302)
    expect(new URL(preAuthorize.headers.get('location') ?? '', BASE).searchParams.get('error')).toBe('invalid_target')

    // Apply migration 0026 and confirm both resource and client-resource backfill rows exist.
    await runMigrations({ pool: database.pool })
    const resources = await db.select({ identifier: oauthResource.identifier }).from(oauthResource)
    expect(resources.map((r) => r.identifier).sort()).toEqual([LEGACY_MCP_URL, MCP_URL, otherOriginLegacy, otherOriginShort].sort())

    const linksAfterFirst = await db.select({ clientId: oauthClientResource.clientId, resourceId: oauthClientResource.resourceId }).from(oauthClientResource)
    const linkPairs = (rows: typeof linksAfterFirst) => rows.map((r) => `${r.clientId}|${r.resourceId}`).sort()
    expect(linkPairs(linksAfterFirst)).toEqual(
      [
        `${dcrClientId}|${LEGACY_MCP_URL}`,
        `${dcrClientId}|${MCP_URL}`,
        `${CIMD_CLIENT_ID}|${LEGACY_MCP_URL}`,
        `${CIMD_CLIENT_ID}|${MCP_URL}`,
      ].sort(),
    )

    // Re-running migration 0026 SQL directly is idempotent and changes no rows.
    const migrationSql = readFileSync(join(MIGRATIONS_DIR, '0026_mcp_short_path_resources.sql'), 'utf8')
    const statements = migrationSql
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean)
    const client = await database.pool.connect()
    try {
      for (const statement of statements) await client.query(statement)
    } finally {
      client.release()
    }
    const linksAfterSecond = await db.select({ clientId: oauthClientResource.clientId, resourceId: oauthClientResource.resourceId }).from(oauthClientResource)
    expect(linkPairs(linksAfterSecond)).toEqual(linkPairs(linksAfterFirst))

    // Both the legacy DCR client and the warm-cache CIMD client can now authorize and call both /mcp and /api/mcp.
    const primaryClient = mcpClient({ baseUrl: BASE, send: (req) => app.fetch(req), path: MCP_PATH })
    const legacyClient = mcpClient({ baseUrl: BASE, send: (req) => app.fetch(req), path: LEGACY_MCP_PATH })

    let ipCounter = 210
    for (const clientId of [dcrClientId, CIMD_CLIENT_ID]) {
      for (const resource of [LEGACY_MCP_URL, MCP_URL]) {
        const ip = `198.51.100.${ipCounter++}`
        const redirectUri = `http://127.0.0.1:${53100 + ipCounter}/callback`
        const verifier = random()
        const state = random(8)
        const query = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: scopes.join(' '),
          resource,
          code_challenge: await sha256(verifier),
          code_challenge_method: 'S256',
          state,
        })
        const authRes = await app.fetch(
          new Request(`${BASE}/api/auth/oauth2/authorize?${query}`, {
            headers: { cookie: session.header, accept: 'text/html', 'sec-fetch-mode': 'navigate', 'x-forwarded-for': ip },
          }),
        )
        expect(authRes.status, `${clientId} ${resource}`).toBe(302)
        const location = new URL(authRes.headers.get('location') ?? '', BASE)
        let code = location.searchParams.get('code') ?? ''
        if (location.pathname === '/settings/connections/consent') {
          const consent = await app.fetch(
            new Request(`${BASE}/api/auth/oauth2/consent`, {
              method: 'POST',
              headers: { cookie: session.header, origin: BASE, 'content-type': 'application/json', 'x-forwarded-for': ip },
              body: JSON.stringify({ accept: true, oauth_query: location.search.slice(1) }),
            }),
          )
          expect(consent.status, await consent.clone().text()).toBe(200)
          const target = new URL(((await consent.json()) as { url: string }).url)
          code = target.searchParams.get('code') ?? ''
        }
        expect(code, `${clientId} ${resource} code`).toBeTruthy()
        const tokenRes = await app.fetch(
          new Request(`${BASE}/api/auth/oauth2/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              client_id: clientId,
              redirect_uri: redirectUri,
              code,
              code_verifier: verifier,
              resource,
            }),
          }),
        )
        expect(tokenRes.status, await tokenRes.clone().text()).toBe(200)
        const issued = (await tokenRes.json()) as { access_token: string }
        const headers = { authorization: `Bearer ${issued.access_token}` }
        expect((await primaryClient.rpc({ method: 'tools/list', headers })).status).toBe(200)
        expect((await legacyClient.rpc({ method: 'tools/list', headers })).status).toBe(200)
      }
    }

    // Sanity-check the other origin's sibling resource preserved allowed_scopes.
    const [otherSibling] = await db.select().from(oauthResource).where(eq(oauthResource.identifier, otherOriginShort))
    expect(otherSibling?.allowedScopes).toEqual(scopes)
  })
})
