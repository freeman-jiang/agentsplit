// OAuth on the MCP endpoint, in process: Better Auth's real authorization
// server and the v2 MCP endpoint on one database. The first block emulates
// Claude Code step by step, as docs/history/v2/OAUTH-CLAUDE-CODE.md reproduced it.
// Each test connects its own account, because a consent, a revocation or a
// membership change applies to every token of that account.
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GROUP_DENIED } from '~/shared/errors'
import { LEGACY_MCP_PATH, MCP_PATH } from '~/shared/mcp'
import { receiptDownloadPath } from '~/shared/paths'
import { expenses, memberships, oauthConnections } from '../../db/schema/app'
import { oauthClientResource, oauthConsent, oauthRefreshToken, oauthResource, user as accounts } from '../../db/schema/auth'
import { OAUTH_CONNECTION_CLAIM } from '~/server/auth/constants'
import { assertOAuthWrite, revokeOAuthConnection } from '~/server/auth/oauth-connections'
import { removeExpiredDpopProofs } from '~/server/auth/oauth'
import { sha256Base64url } from '~/server/core/ids'
import { mcpExpense } from '../kit/drafts'
import { counter } from '../kit/ids'
import { png } from '../kit/images'
import { mcpChallenge, mcpClient, OAUTH_SCOPES } from '../kit/mcp'
import { principal } from '../kit/people'
import { receiptUpload } from '../kit/upload'
import { BASE, LEGACY_MCP_URL, MCP_URL, startHarness, type Harness } from './harness'

/** Synthetic and published CIMD metadata documents served in-process for OAuth tests. */
const { CLAUDE_CODE, CLAUDE_CODE_METADATA, DUAL_AUTH_CLIENT, DUAL_AUTH_METADATA, PRIVATE_KEY_ONLY_CLIENT, PRIVATE_KEY_ONLY_METADATA } = vi.hoisted(() => {
  const clientId = 'https://claude.ai/oauth/claude-code-client-metadata'
  const dualClientId = 'https://dual-client.example/oauth/client-metadata.json'
  const jwtOnlyClientId = 'https://jwt-only.example/oauth/client-metadata.json'
  return {
    CLAUDE_CODE: clientId,
    CLAUDE_CODE_METADATA: {
      client_id: clientId,
      client_name: 'Claude Code',
      client_uri: 'https://claude.ai',
      redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    DUAL_AUTH_CLIENT: dualClientId,
    DUAL_AUTH_METADATA: {
      client_id: dualClientId,
      client_name: 'Dual Auth CIMD Client',
      client_uri: 'https://dual-client.example',
      redirect_uris: ['https://dual-client.example/oauth/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      jwks_uri: 'https://dual-client.example/.well-known/jwks.json',
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    },
    PRIVATE_KEY_ONLY_CLIENT: jwtOnlyClientId,
    PRIVATE_KEY_ONLY_METADATA: {
      client_id: jwtOnlyClientId,
      client_name: 'Private Key JWT Only Client',
      client_uri: 'https://jwt-only.example',
      redirect_uris: ['https://jwt-only.example/oauth/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      jwks_uri: 'https://jwt-only.example/.well-known/jwks.json',
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['private_key_jwt'],
    },
  }
})
// The app fetches CIMD documents with Better Auth's Node transport (node:https, not fetch).
// Here it answers only the test documents above, so the tests never reach the network.
vi.mock('@better-auth/cimd/node', () => ({
  fetchClientMetadataResource: async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === CLAUDE_CODE) return Response.json(CLAUDE_CODE_METADATA)
    if (url === DUAL_AUTH_CLIENT) return Response.json(DUAL_AUTH_METADATA)
    if (url === PRIVATE_KEY_ONLY_CLIENT) return Response.json(PRIVATE_KEY_ONLY_METADATA)
    throw new Error(`Unexpected network request: ${url}`)
  },
}))
const RESOURCE_METADATA = `${BASE}/.well-known/oauth-protected-resource${MCP_PATH}`
const CHALLENGE = mcpChallenge(BASE)
const LEGACY_CHALLENGE = mcpChallenge(BASE, LEGACY_MCP_PATH)
const ALL = OAUTH_SCOPES.join(' ')
/** A group of another account, which no test's account can read. */
const FOREIGN_GROUP = 'g-foreign'

let h: Harness
const nextUser = counter('oauth-user')

/** An account with a web session, admin of its own group of two people. */
type Member = { readonly id: string; readonly ip: string; readonly cookie: string; readonly groupId: string; readonly participantId: string; readonly otherId: string }

let nextIp = 1
async function member(): Promise<Member> {
  const id = nextUser()
  const ip = `198.51.100.${nextIp++}`
  const { cookie } = await h.account(id, { name: `Name ${id}` })
  const groupId = `g-${id}`
  await h.group({ id: groupId, name: 'Home', people: [`p-${id}`, `q-${id}`], members: [[id, `p-${id}`, 'admin']] })
  return { id, ip, cookie, groupId, participantId: `p-${id}`, otherId: `q-${id}` }
}

beforeAll(async () => {
  h = await startHarness()
  await h.account('stranger')
  await h.group({ id: FOREIGN_GROUP, name: 'Not yours', people: ['ps'], members: [['stranger', 'ps', 'admin']] })
})
afterAll(() => h.close())
afterEach(() => {
  vi.useRealTimers()
})

// ---------- a client, step by step ----------

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)))
const sha256 = async (text: string) => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))

type Tokens = { access_token: string; refresh_token?: string; expires_in: number; token_type: string; scope: string }

/** Authorization of `user` with PKCE (S256) and optional resource indicator, through the consent page’s API. */
async function authorize(data: { user: Member; clientId?: string; redirectUri?: string; resource?: string | null; scope?: string; consentScope?: string; accept?: boolean; prompt?: 'consent' }) {
  const clientId = data.clientId ?? CLAUDE_CODE
  // Claude Code listens on a random loopback port; the registered URI has none.
  const redirectUri = data.redirectUri ?? `http://localhost:${40000 + Math.floor(Math.random() * 20000)}/callback`
  const resource = data.resource === undefined ? MCP_URL : data.resource
  const verifier = random()
  const state = random(12)
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: data.scope ?? ALL,
    ...(resource !== null ? { resource } : {}),
    code_challenge: await sha256(verifier),
    code_challenge_method: 'S256',
    state,
    ...(data.prompt ? { prompt: data.prompt } : {}),
  })
  const { cookie, ip } = data.user
  const start = await h.fetch(new Request(`${BASE}/api/auth/oauth2/authorize?${query}`, { headers: { cookie, accept: 'text/html', 'sec-fetch-mode': 'navigate', 'x-forwarded-for': ip } }))
  expect(start.status, await start.clone().text()).toBe(302)
  const consentPage = new URL(start.headers.get('location') ?? '', BASE)
  // A consent that already covers the scopes is remembered: the code comes back at once.
  if (consentPage.pathname === '/callback') {
    expect(data.accept ?? true).toBe(true)
    expect(consentPage.searchParams.get('state')).toBe(state)
    return { code: consentPage.searchParams.get('code') ?? '', error: consentPage.searchParams.get('error'), verifier, redirectUri, clientId, resource, ip }
  }
  expect(consentPage.pathname).toBe('/settings/connections/consent')
  const consent = await h.fetch(
    new Request(`${BASE}/api/auth/oauth2/consent`, {
      method: 'POST',
      headers: { cookie, origin: BASE, 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ accept: data.accept ?? true, oauth_query: consentPage.search.slice(1), ...(data.consentScope ? { scope: data.consentScope } : {}) }),
    }),
  )
  expect(consent.status, await consent.clone().text()).toBe(200)
  const target = new URL(((await consent.json()) as { url: string }).url)
  expect(target.searchParams.get('state')).toBe(state)
  return { code: target.searchParams.get('code') ?? '', error: target.searchParams.get('error'), verifier, redirectUri, clientId, resource, ip }
}

async function token(body: Record<string, string | null>, headers: Record<string, string> = {}) {
  const params = new URLSearchParams()
  const entries = body['resource'] === undefined ? { resource: MCP_URL, ...body } : body
  for (const [k, v] of Object.entries(entries)) if (v !== null) params.set(k, v)
  return h.fetch(new Request(`${BASE}/api/auth/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: params }))
}

async function connect(data: Parameters<typeof authorize>[0]): Promise<Tokens> {
  const a = await authorize(data)
  const r = await token({ grant_type: 'authorization_code', client_id: a.clientId, redirect_uri: a.redirectUri, code: a.code, code_verifier: a.verifier, resource: a.resource }, { 'x-forwarded-for': a.ip })
  expect(r.status, await r.clone().text()).toBe(200)
  return (await r.json()) as Tokens
}

/** The token endpoint's refusal of a refresh with `t`'s refresh token. */
async function refusedRefresh(t: Tokens) {
  const r = await token({ grant_type: 'refresh_token', client_id: CLAUDE_CODE, refresh_token: t.refresh_token ?? '' })
  return { status: r.status, body: (await r.json()) as { error?: string } }
}

const bearer = (t: Tokens | string) => ({ authorization: `Bearer ${typeof t === 'string' ? t : t.access_token}` })
const expense = (user: Member, title: string) => ({ groupId: user.groupId, expense: mcpExpense({ paidBy: user.participantId, people: [user.participantId, user.otherId], title }) })
const countExpenses = (groupId: string) => h.withDb(async (db) => (await db.select().from(expenses).where(eq(expenses.groupId, groupId))).length)
const setConsent = (user: Member, scopes: string[]) =>
  h.withDb((db) => db.update(oauthConsent).set({ scopes }).where(and(eq(oauthConsent.userId, user.id), eq(oauthConsent.clientId, CLAUDE_CODE))))
/** The ID of `user`'s consent for Claude Code; fails the test when there is none. */
async function consentId(user: Member): Promise<string> {
  const rows = await h.withDb((db) => db.select({ id: oauthConsent.id }).from(oauthConsent).where(and(eq(oauthConsent.userId, user.id), eq(oauthConsent.clientId, CLAUDE_CODE))))
  expect(rows).toHaveLength(1)
  return rows[0]?.id ?? ''
}

// ---------- Claude Code ----------

describe('Claude Code flow emulation', () => {
  // One test: each step uses the tokens and the consent that the steps before it left, as Claude Code does.
  it('challenges, discovers, connects, reads and writes, steps up a read-only grant, and refreshes', async () => {
    const user = await member()
    const initialize = { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.314' } } }

    // 1. An unauthenticated call gets the 401 challenge for read, write and offline_access.
    const unauthenticated = await h.mcp.rpc(initialize)
    expect(unauthenticated.status).toBe(401)
    expect(unauthenticated.headers.get('www-authenticate')).toBe(CHALLENGE)

    // 2. Discovery lists offline_access and the authorization server, and that server's metadata (RFC 8414) names the endpoints of step 3.
    const resource = await h.fetch(new Request(RESOURCE_METADATA))
    expect(resource.status).toBe(200)
    const meta = (await resource.json()) as { scopes_supported: string[]; authorization_servers: string[] }
    expect(meta.scopes_supported).toEqual([...OAUTH_SCOPES])
    expect(meta.authorization_servers).toEqual([`${BASE}/api/auth`])
    const issuer = new URL(meta.authorization_servers[0] ?? '')
    const server = await h.fetch(new Request(new URL(`/.well-known/oauth-authorization-server${issuer.pathname}`, issuer)))
    expect(server.status).toBe(200)
    const serverMeta = (await server.json()) as Record<string, unknown>
    expect(serverMeta).toMatchObject({
      issuer: `${BASE}/api/auth`,
      authorization_endpoint: `${BASE}/api/auth/oauth2/authorize`,
      token_endpoint: `${BASE}/api/auth/oauth2/token`,
      registration_endpoint: `${BASE}/api/auth/oauth2/register`,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    })
    expect(serverMeta['code_challenge_methods_supported']).toContain('S256')
    expect(serverMeta['token_endpoint_auth_methods_supported']).toEqual(['none', 'client_secret_basic', 'client_secret_post'])
    expect(serverMeta['token_endpoint_auth_methods_supported']).not.toContain('private_key_jwt')

    // 3. Authorize, consent and token with the challenge’s scope give a write token with a refresh token.
    const tokens = await connect({ user, scope: ALL })
    expect(tokens.scope.split(' ').sort()).toEqual([...OAUTH_SCOPES])
    expect(tokens.refresh_token).toBeTruthy()
    expect(tokens.expires_in).toBe(300)
    expect(tokens).not.toHaveProperty('id_token')

    // 4. Reads and writes work.
    expect((await h.mcp.rpc({ ...initialize, headers: bearer(tokens) })).status).toBe(200)
    const groups = await h.mcp.ok({ name: 'list_groups', headers: bearer(tokens) })
    expect((groups['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])
    const created = await h.mcp.ok({ name: 'create_expense', args: expense(user, 'OAuth dinner'), headers: bearer(tokens) })
    expect(created['revision']).toBe(1)
    // The audit row names the OAuth connection.
    const [row] = await h.withDb((db) => db.execute<{ agent_key_id: string; actor_user_id: string }>(sql`SELECT agent_key_id, actor_user_id FROM activities WHERE expense_id = ${created['expenseId'] as string}`)).then((r) => r.rows)
    expect(row?.actor_user_id).toBe(user.id)
    expect(row?.agent_key_id).toMatch(/^oauth:/)

    // 5. A read-only grant gets an HTTP 403 step-up challenge before the write runs, then re-authorizes.
    const readOnly = await connect({ user, scope: ALL, consentScope: 'agentsplit:read offline_access', prompt: 'consent' })
    expect(readOnly.scope.split(' ')).not.toContain('agentsplit:write')
    expect((await h.mcp.callTool({ name: 'list_groups', headers: bearer(readOnly) })).status).toBe(200)
    const before = await countExpenses(user.groupId)
    const blocked = await h.mcp.callTool({ name: 'create_expense', args: expense(user, 'Blocked'), headers: bearer(readOnly) })
    expect(blocked.status).toBe(403)
    expect(blocked.headers.get('www-authenticate')).toBe(`${CHALLENGE}, error="insufficient_scope"`)
    expect(await countExpenses(user.groupId)).toBe(before)
    // The client asks again; this time the user allows changes.
    const upgraded = await connect({ user, scope: ALL })
    expect((await h.mcp.ok({ name: 'create_expense', args: expense(user, 'After step-up'), headers: bearer(upgraded) }))['revision']).toBe(1)

    // 6. After the access token of step 3 expires, a refresh keeps the connection working.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 301_000)
    const expired = await h.mcp.rpc({ method: 'tools/list', headers: bearer(tokens) })
    expect(expired.status).toBe(401)
    expect(expired.headers.get('www-authenticate')).toBe(CHALLENGE)
    const r = await token({ grant_type: 'refresh_token', client_id: CLAUDE_CODE, refresh_token: tokens.refresh_token ?? '' })
    expect(r.status, await r.clone().text()).toBe(200)
    const refreshed = (await r.json()) as Tokens
    expect(refreshed.refresh_token).toBeTruthy()
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token)
    expect((await h.mcp.ok({ name: 'create_expense', args: expense(user, 'After refresh'), headers: bearer(refreshed) }))['revision']).toBe(1)
  })
})

// ---------- discovery ----------

describe('OAuth discovery', () => {
  // The app serves these documents itself: Better Auth's version lacks offline_access (src/server/main/app.ts).
  it.each([
    ['/.well-known/oauth-protected-resource', MCP_URL],
    ['/.well-known/oauth-protected-resource/mcp', MCP_URL],
    ['/.well-known/oauth-protected-resource/api/mcp', LEGACY_MCP_URL],
  ])('serves %s through the app with resource %s, on GET and HEAD', async (path, resource) => {
    const response = await h.fetch(new Request(`${BASE}${path}`))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      resource,
      authorization_servers: [`${BASE}/api/auth`],
      bearer_methods_supported: ['header'],
      dpop_signing_alg_values_supported: ['EdDSA', 'ES256', 'ES512', 'PS256', 'RS256'],
      scopes_supported: [...OAUTH_SCOPES],
    })
    expect((await h.fetch(new Request(`${BASE}${path}`, { method: 'HEAD' }))).status).toBe(200)
  })
})

// ---------- token checks ----------

describe('access tokens', () => {
  it('fail closed on a bad signature, an unknown key, a wrong scheme and a missing token', async () => {
    const t = await connect({ user: await member() })
    const [head, body, signature] = t.access_token.split('.')
    const flipped = `${head}.${body}.${signature?.startsWith('A') ? 'B' : 'A'}${signature?.slice(1)}`
    const forged = `${b64url(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', kid: 'nope' })))}.${body}.${random(64)}`
    for (const headers of [bearer(flipped), bearer(forged), { authorization: `Token ${t.access_token}` }, { authorization: 'Bearer ' }]) {
      const r = await h.mcp.rpc({ method: 'tools/list', headers })
      expect(r.status).toBe(401)
      expect(r.headers.get('www-authenticate')).toBe(CHALLENGE)
    }
  })

  it('end with revocation, and revocation leaves API keys working', async () => {
    const user = await member()
    const t = await connect({ user })
    const key = await h.apiKey(user.id)
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(t) })).status).toBe(200)
    await h.withDb((db) => revokeOAuthConnection(db, { userId: user.id, clientId: CLAUDE_CODE }))
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(t) })).status).toBe(401)
    expect(await refusedRefresh(t)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } })
    expect((await h.mcp.rpc({ method: 'tools/list', headers: { 'x-api-key': key } })).status).toBe(200)
    // Reconnecting never revives the old token.
    const again = await connect({ user })
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(again) })).status).toBe(200)
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(t) })).status).toBe(401)
  })

  it('follow the current consent: write removed means step-up, read removed means 403', async () => {
    const user = await member()
    const t = await connect({ user })
    expect((await h.mcp.ok({ name: 'create_expense', args: expense(user, 'Before reduce'), headers: bearer(t) }))['revision']).toBe(1)
    await setConsent(user, ['agentsplit:read', 'offline_access'])
    const write = await h.mcp.callTool({ name: 'create_expense', args: expense(user, 'After reduce'), headers: bearer(t) })
    expect(write.status).toBe(403)
    expect(write.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
    expect((await h.mcp.callTool({ name: 'list_groups', headers: bearer(t) })).status).toBe(200)
    await setConsent(user, ['offline_access'])
    const read = await h.mcp.rpc({ method: 'tools/list', headers: bearer(t) })
    expect(read.status).toBe(403)
    expect(read.body).toEqual({ error: 'Read permission is no longer granted' })
    expect(read.headers.get('www-authenticate')).toBe(`${CHALLENGE}, error="insufficient_scope"`)
  })

  it('see membership changes at once', async () => {
    const user = await member()
    const t = await connect({ user })
    expect((await h.mcp.ok({ name: 'get_group', args: { groupId: user.groupId }, headers: bearer(t) }))['group']).toMatchObject({ id: user.groupId })
    expect((await h.mcp.failure({ name: 'get_group', args: { groupId: FOREIGN_GROUP }, headers: bearer(t) })).code).toBe('FORBIDDEN')
    await h.withDb((db) => db.update(memberships).set({ active: false }).where(eq(memberships.userId, user.id)))
    expect((await h.mcp.failure({ name: 'get_group', args: { groupId: user.groupId }, headers: bearer(t) })).code).toBe('FORBIDDEN')
  })

  it('refuse a denied consent without tokens', async () => {
    const a = await authorize({ user: await member(), accept: false, prompt: 'consent' })
    expect(a.error).toBe('access_denied')
    expect(a.code).toBe('')
  })
})

// ---------- DPoP ----------

/** An ES256 DPoP proof signed with WebCrypto (RFC 9449). */
async function dpopKey() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const { kty, crv, x, y } = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey
  return async (data: { url: string; method?: string; accessToken?: string }) => {
    const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty, crv, x, y } }
    const payload = {
      htm: data.method ?? 'POST',
      htu: data.url,
      iat: Math.floor(Date.now() / 1000),
      jti: random(16),
      ...(data.accessToken ? { ath: await sha256(data.accessToken) } : {}),
    }
    const input = `${b64url(new TextEncoder().encode(JSON.stringify(header)))}.${b64url(new TextEncoder().encode(JSON.stringify(payload)))}`
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(input))
    return `${input}.${b64url(signature)}`
  }
}

describe('DPoP-bound tokens', () => {
  it('need the DPoP scheme and a fresh proof, and refuse a replayed proof', async () => {
    const proof = await dpopKey()
    const a = await authorize({ user: await member() })
    const r = await token(
      { grant_type: 'authorization_code', client_id: CLAUDE_CODE, redirect_uri: a.redirectUri, code: a.code, code_verifier: a.verifier },
      { DPoP: await proof({ url: `${BASE}/api/auth/oauth2/token` }) },
    )
    expect(r.status, await r.clone().text()).toBe(200)
    const issued = (await r.json()) as Tokens
    expect(issued.token_type.toLowerCase()).toBe('dpop')
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(issued) })).status).toBe(401)
    const headers = { authorization: `DPoP ${issued.access_token}`, DPoP: await proof({ url: MCP_URL, accessToken: issued.access_token }) }
    expect((await h.mcp.rpc({ method: 'tools/list', headers })).status).toBe(200)
    expect((await h.mcp.rpc({ method: 'tools/list', headers })).status).toBe(401)
    const fresh = { authorization: `DPoP ${issued.access_token}`, DPoP: await proof({ url: MCP_URL, accessToken: issued.access_token }) }
    expect((await h.mcp.rpc({ method: 'tools/list', headers: fresh })).status).toBe(200)
    const wrongUrl = { authorization: `DPoP ${issued.access_token}`, DPoP: await proof({ url: `${BASE}/elsewhere`, accessToken: issued.access_token }) }
    expect((await h.mcp.rpc({ method: 'tools/list', headers: wrongUrl })).status).toBe(401)
  })

  it('lose their replay rows an hour after the proof expires; other verification rows stay', async () => {
    const row = (data: { id: string; identifier: string; expiredHours: number }) =>
      sql`(${data.id}, ${data.identifier}, 'value', now() - make_interval(hours => ${data.expiredHours}), now(), now())`
    await h.withDb((db) =>
      db.execute(sql`INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES
        ${row({ id: 'old-proof', identifier: 'dpop-proof:old', expiredHours: 2 })},
        ${row({ id: 'recent-proof', identifier: 'dpop-proof:recent', expiredHours: 0 })},
        ${row({ id: 'old-other', identifier: 'state:old', expiredHours: 2 })}`),
    )
    expect(await h.withDb((db) => removeExpiredDpopProofs(db))).toBe(1)
    const left = await h.withDb((db) => db.execute<{ id: string }>(sql`SELECT id FROM verification WHERE id IN ('old-proof', 'recent-proof', 'old-other') ORDER BY id`))
    expect(left.rows.map((r) => r.id)).toEqual(['old-other', 'recent-proof'])
  })
})

// ---------- dynamic registration ----------

describe('dynamic client registration', () => {
  it('registers a public native client whose loopback callback works on any port', async () => {
    const r = await h.fetch(
      new Request(`${BASE}/api/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Mock agent',
          redirect_uris: ['http://127.0.0.1/callback'],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          application_type: 'native',
        }),
      }),
    )
    expect(r.status, await r.clone().text()).toBe(201)
    const client = (await r.json()) as { client_id: string; client_secret?: string }
    expect(client.client_secret).toBeUndefined()
    const user = await member()
    const t = await connect({ user, clientId: client.client_id, redirectUri: 'http://127.0.0.1:51234/callback' })
    expect(((await h.mcp.ok({ name: 'list_groups', headers: bearer(t) }))['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])
  })
})

describe('write recheck', () => {
  async function connectedAgent(user: Member) {
    const t = await connect({ user })
    const claims = JSON.parse(atob(t.access_token.split('.')[1]?.replace(/-/g, '+').replace(/_/g, '/') ?? '')) as Record<string, string>
    const connectionId = claims[OAUTH_CONNECTION_CLAIM] ?? ''
    return { ...principal(user.id, { source: 'agent', agentKeyId: `oauth:${connectionId}` }), scopes: ['agentsplit:read', 'agentsplit:write'], oauthConnectionId: connectionId }
  }

  it('tracks verification and consent changes between authentication and a write', async () => {
    const user = await member()
    const agent = await connectedAgent(user)
    const check = () => h.withDb((db) => assertOAuthWrite(db, agent))
    const verify = (emailVerified: boolean) => h.withDb((db) => db.update(accounts).set({ emailVerified }).where(eq(accounts.id, user.id)))
    await check()
    await verify(false)
    await expect(check()).rejects.toMatchObject({ _tag: 'Forbidden' })
    await verify(true)
    await check()
    await setConsent(user, ['agentsplit:read'])
    await expect(check()).rejects.toMatchObject({ _tag: 'Forbidden' })
    await setConsent(user, agent.scopes)
    await check()
  })

  it('refuses a write whose connection was revoked after authentication', async () => {
    const user = await member()
    const agent = await connectedAgent(user)
    await h.withDb((db) => assertOAuthWrite(db, agent))
    await h.withDb((db) => revokeOAuthConnection(db, { userId: user.id, clientId: CLAUDE_CODE }))
    await expect(h.withDb((db) => assertOAuthWrite(db, agent))).rejects.toThrow('no longer has write permission')
  })
})

// ---------- the OAuth route checks (src/server/auth/oauth-routes.ts) ----------

describe('OAuth routes', () => {
  const revoke = (t: Tokens) =>
    h.fetch(
      new Request(`${BASE}/api/auth/oauth2/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: t.refresh_token ?? '', token_type_hint: 'refresh_token', client_id: CLAUDE_CODE }),
      }),
    )
  const deleteConsent = (data: { id: string; cookie: string }) =>
    h.fetch(
      new Request(`${BASE}/api/auth/oauth2/delete-consent`, {
        method: 'POST',
        headers: { cookie: data.cookie, origin: BASE, 'content-type': 'application/json' },
        body: JSON.stringify({ id: data.id }),
      }),
    )
  const userinfo = (t: Tokens) => h.fetch(new Request(`${BASE}/api/auth/oauth2/userinfo`, { headers: bearer(t) }))

  it('an RFC 7009 revoke of the refresh token stops its access token at once (P-MCP-137)', async () => {
    const user = await member()
    const t = await connect({ user })
    const other = await connect({ user })
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(t) })).status).toBe(200)
    const r = await revoke(t)
    expect(r.status, await r.clone().text()).toBe(200)
    const after = await h.mcp.rpc({ method: 'tools/list', headers: bearer(t) })
    expect(after.status).toBe(401)
    expect(after.headers.get('www-authenticate')).toBe(CHALLENGE)
    // Only that grant ends; another connection of the same client keeps working.
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(other) })).status).toBe(200)
  })

  it('deleting the consent revokes the connections and refresh tokens of that client (P-MCP-138)', async () => {
    const user = await member()
    const t = await connect({ user })
    const r = await deleteConsent({ id: await consentId(user), cookie: user.cookie })
    expect(r.status, await r.clone().text()).toBe(200)
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(t) })).status).toBe(401)
    expect(await refusedRefresh(t)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } })
    const open = await h.withDb((db) => db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM oauth_connections WHERE user_id = ${user.id} AND client_id = ${CLAUDE_CODE} AND revoked_at IS NULL`))
    expect(open.rows[0]?.n).toBe(0)
  })

  it('a consent of someone else cannot be deleted, and revokes nothing (P-MCP-138)', async () => {
    const user = await member()
    const t = await connect({ user })
    const id = await consentId(user)
    const intruder = await member()
    // Better Auth answers 401 without a session too, so the intruder's session must be valid.
    const session = await h.fetch(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie: intruder.cookie } }))
    expect(((await session.json()) as { user: { id: string } }).user.id).toBe(intruder.id)
    expect((await deleteConsent({ id, cookie: intruder.cookie })).status).toBe(401)
    expect(await consentId(user)).toBe(id)
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(t) })).status).toBe(200)
  })

  it('UserInfo applies the MCP checks: a revoked connection gets the 401 challenge (P-MCP-139)', async () => {
    const user = await member()
    const t = await connect({ user, scope: `openid email ${ALL}`, prompt: 'consent' })
    const r = await userinfo(t)
    expect(r.status, await r.clone().text()).toBe(200)
    expect(await r.json()).toMatchObject({ sub: user.id, email: `${user.id}@example.com` })
    await h.withDb((db) => revokeOAuthConnection(db, { userId: user.id, clientId: CLAUDE_CODE }))
    const revoked = await userinfo(t)
    expect(revoked.status).toBe(401)
    expect(revoked.headers.get('www-authenticate')).toBe(CHALLENGE)
  })

  it('exports accept the OAuth bearer of a member, and refuse another account’s (P-TOOL-EXPORT-06)', async () => {
    const user = await member()
    const t = await connect({ user })
    const json = await h.fetch(new Request(`${BASE}/groups/${user.groupId}/expenses/export/json`, { headers: bearer(t) }))
    expect(json.status).toBe(200)
    expect(((await json.json()) as { id: string }).id).toBe(user.groupId)
    const denied = await h.fetch(new Request(`${BASE}/groups/${FOREIGN_GROUP}/expenses/export/csv`, { headers: bearer(t) }))
    expect(denied.status).toBe(403)
    expect(await denied.json()).toEqual({ error: GROUP_DENIED })
    // Read scope is required: without it the export gets the 403 of the MCP endpoint.
    await setConsent(user, ['offline_access'])
    const noRead = await h.fetch(new Request(`${BASE}/groups/${user.groupId}/expenses/export/json`, { headers: bearer(t) }))
    expect(noRead.status).toBe(403)
    expect(await noRead.json()).toEqual({ error: 'Read permission is no longer granted' })
  })
})

// ---------- dual-resource mount (/mcp and /api/mcp) ----------

describe('dual-resource mount (/mcp and /api/mcp)', () => {
  const legacyMcp = () => mcpClient({ baseUrl: BASE, send: h.fetch, path: LEGACY_MCP_PATH })

  it('serves the full OAuth authorization_code and refresh_token flow on /api/mcp with its own challenges', async () => {
    const user = await member()
    const legacy = legacyMcp()

    // Unauthenticated 401 points resource_metadata at /.well-known/oauth-protected-resource/api/mcp.
    const unauth = await legacy.rpc({ method: 'tools/list' })
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toBe(LEGACY_CHALLENGE)
    expect(unauth.headers.get('cache-control')).toBe('no-store')

    // Full authorize + token + read + write on /api/mcp.
    const tokens = await connect({ user, resource: LEGACY_MCP_URL, scope: ALL })
    expect(tokens.refresh_token).toBeTruthy()
    const groups = await legacy.ok({ name: 'list_groups', headers: bearer(tokens) })
    expect((groups['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])
    const created = await legacy.ok({ name: 'create_expense', args: expense(user, 'Legacy path'), headers: bearer(tokens) })
    expect(created['revision']).toBe(1)

    // Refresh stays bound to /api/mcp and keeps working there.
    const refreshedResponse = await token(
      {
        grant_type: 'refresh_token',
        client_id: CLAUDE_CODE,
        refresh_token: tokens.refresh_token ?? '',
        resource: LEGACY_MCP_URL,
      },
      { 'x-forwarded-for': user.ip },
    )
    expect(refreshedResponse.status, await refreshedResponse.clone().text()).toBe(200)
    const refreshed = (await refreshedResponse.json()) as Tokens
    expect(refreshed.refresh_token).toBeTruthy()
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token)
    expect((await legacy.ok({ name: 'list_groups', headers: bearer(refreshed) }))['groups']).toHaveLength(1)
    expect((await h.mcp.ok({ name: 'list_groups', headers: bearer(refreshed) }))['groups']).toHaveLength(1)

    // 403 step-up challenge on /api/mcp also points at /.well-known/oauth-protected-resource/api/mcp.
    const readOnly = await connect({ user, resource: LEGACY_MCP_URL, scope: ALL, consentScope: 'agentsplit:read offline_access', prompt: 'consent' })
    const blocked = await legacy.callTool({ name: 'create_expense', args: expense(user, 'Legacy blocked'), headers: bearer(readOnly) })
    expect(blocked.status).toBe(403)
    expect(blocked.headers.get('www-authenticate')).toBe(`${LEGACY_CHALLENGE}, error="insufficient_scope"`)
  })

  it('accepts both /mcp and /api/mcp audiences on both alias paths, and still refuses unrelated audiences', async () => {
    const user = await member()
    const legacy = legacyMcp()
    const primaryToken = await connect({ user, resource: MCP_URL })
    const legacyToken = await connect({ user, resource: LEGACY_MCP_URL })

    // Both alias paths accept tokens minted for either /mcp or /api/mcp.
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(primaryToken) })).status).toBe(200)
    expect((await legacy.rpc({ method: 'tools/list', headers: bearer(primaryToken) })).status).toBe(200)
    expect((await legacy.rpc({ method: 'tools/list', headers: bearer(legacyToken) })).status).toBe(200)
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(legacyToken) })).status).toBe(200)

    // Root metadata discovery (/.well-known/oauth-protected-resource -> /mcp) with resource omitted on /oauth2/token works on both paths.
    const rootUser = await member()
    const rootAuth = await authorize({ user: rootUser, resource: MCP_URL })
    const rootTokRes = await token(
      { grant_type: 'authorization_code', client_id: rootAuth.clientId, redirect_uri: rootAuth.redirectUri, code: rootAuth.code, code_verifier: rootAuth.verifier, resource: null },
      { 'x-forwarded-for': rootAuth.ip },
    )
    expect(rootTokRes.status, await rootTokRes.clone().text()).toBe(200)
    const rootTok = (await rootTokRes.json()) as Tokens
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(rootTok) })).status).toBe(200)
    expect((await legacy.rpc({ method: 'tools/list', headers: bearer(rootTok) })).status).toBe(200)

    // Omitting resource on /oauth2/authorize and supplying resource on /oauth2/token also works on both paths.
    const deferredUser = await member()
    const deferredAuth = await authorize({ user: deferredUser, resource: null })
    const deferredTokRes = await token(
      { grant_type: 'authorization_code', client_id: deferredAuth.clientId, redirect_uri: deferredAuth.redirectUri, code: deferredAuth.code, code_verifier: deferredAuth.verifier, resource: MCP_URL },
      { 'x-forwarded-for': deferredAuth.ip },
    )
    expect(deferredTokRes.status, await deferredTokRes.clone().text()).toBe(200)
    const deferredTok = (await deferredTokRes.json()) as Tokens
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(deferredTok) })).status).toBe(200)
    expect((await legacy.rpc({ method: 'tools/list', headers: bearer(deferredTok) })).status).toBe(200)

    // A signed JWT issued for an unrelated resource audience is still refused (401) with each path's own challenge.
    const unrelatedResource = 'https://other.example/mcp'
    await h.withDb(async (db) => {
      await db.insert(oauthResource).values({
        id: 'unrelated-mcp-resource',
        identifier: unrelatedResource,
        name: 'Unrelated',
        allowedScopes: [...OAUTH_SCOPES],
      })
      await db.insert(oauthClientResource).values({
        id: 'unrelated-mcp-link',
        clientId: CLAUDE_CODE,
        resourceId: unrelatedResource,
      })
    })
    try {
      const otherUser = await member()
      const unrelatedToken = await connect({ user: otherUser, resource: unrelatedResource })
      const atPrimary = await h.mcp.rpc({ method: 'tools/list', headers: bearer(unrelatedToken) })
      expect(atPrimary.status).toBe(401)
      expect(atPrimary.headers.get('www-authenticate')).toBe(CHALLENGE)
      const atLegacy = await legacy.rpc({ method: 'tools/list', headers: bearer(unrelatedToken) })
      expect(atLegacy.status).toBe(401)
      expect(atLegacy.headers.get('www-authenticate')).toBe(LEGACY_CHALLENGE)
    } finally {
      await h.withDb((db) => db.delete(oauthResource).where(eq(oauthResource.identifier, unrelatedResource)))
    }
  })

  it('lets a dynamically registered client obtain tokens for both /mcp and /api/mcp', async () => {
    const registered = await h.fetch(
      new Request(`${BASE}/api/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Dual resource DCR client',
          redirect_uris: ['http://127.0.0.1/callback'],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          application_type: 'native',
        }),
      }),
    )
    expect(registered.status, await registered.clone().text()).toBe(201)
    const client = (await registered.json()) as { client_id: string }
    const user = await member()
    const legacy = legacyMcp()

    const primaryToken = await connect({ user, clientId: client.client_id, redirectUri: 'http://127.0.0.1:52001/callback', resource: MCP_URL })
    const legacyToken = await connect({ user, clientId: client.client_id, redirectUri: 'http://127.0.0.1:52002/callback', resource: LEGACY_MCP_URL })

    expect((await h.mcp.ok({ name: 'list_groups', headers: bearer(primaryToken) }))['groups']).toHaveLength(1)
    expect((await legacy.ok({ name: 'list_groups', headers: bearer(primaryToken) }))['groups']).toHaveLength(1)
    expect((await legacy.ok({ name: 'list_groups', headers: bearer(legacyToken) }))['groups']).toHaveLength(1)
    expect((await h.mcp.ok({ name: 'list_groups', headers: bearer(legacyToken) }))['groups']).toHaveLength(1)
  })

  it('accepts both /mcp and /api/mcp tokens on UserInfo, group exports and receipt downloads', async () => {
    const user = await member()
    const upload = await h.fetch(await receiptUpload({ baseUrl: BASE, groupId: user.groupId, file: png({ width: 16, height: 16, bytes: 64 }), cookie: user.cookie }))
    expect(upload.status).toBe(200)
    const uploaded = (await upload.json()) as { url: string }
    const receiptUrl = `${BASE}${receiptDownloadPath({ groupId: user.groupId, url: uploaded.url })}`

    const primaryToken = await connect({ user, resource: MCP_URL, scope: `openid email ${ALL}`, prompt: 'consent' })
    const legacyToken = await connect({ user, resource: LEGACY_MCP_URL, scope: `openid email ${ALL}` })

    for (const [label, tok] of [
      ['/mcp', primaryToken],
      ['/api/mcp', legacyToken],
    ] as const) {
      const info = await h.fetch(new Request(`${BASE}/api/auth/oauth2/userinfo`, { headers: bearer(tok) }))
      expect(info.status, `${label} userinfo: ${await info.clone().text()}`).toBe(200)
      expect(await info.json()).toMatchObject({ sub: user.id, email: `${user.id}@example.com` })

      const exported = await h.fetch(new Request(`${BASE}/groups/${user.groupId}/expenses/export/json`, { headers: bearer(tok) }))
      expect(exported.status, `${label} export`).toBe(200)
      expect(((await exported.json()) as { id: string }).id).toBe(user.groupId)

      const receipt = await h.fetch(new Request(receiptUrl, { headers: bearer(tok) }))
      expect(receipt.status, `${label} receipt`).toBe(200)
      expect(receipt.headers.get('content-type')).toBe('image/png')
    }
  })

  it('binds DPoP proofs to the called path on both /mcp and /api/mcp', async () => {
    const user = await member()
    const legacy = legacyMcp()
    const proof = await dpopKey()

    // Mint a DPoP-bound token for /mcp.
    const aPrimary = await authorize({ user, resource: MCP_URL })
    const rPrimary = await token(
      { grant_type: 'authorization_code', client_id: CLAUDE_CODE, redirect_uri: aPrimary.redirectUri, code: aPrimary.code, code_verifier: aPrimary.verifier, resource: MCP_URL },
      { DPoP: await proof({ url: `${BASE}/api/auth/oauth2/token` }), 'x-forwarded-for': user.ip },
    )
    expect(rPrimary.status, await rPrimary.clone().text()).toBe(200)
    const primaryDpop = (await rPrimary.json()) as Tokens

    // Mint a DPoP-bound token for /api/mcp.
    const aLegacy = await authorize({ user, resource: LEGACY_MCP_URL })
    const rLegacy = await token(
      { grant_type: 'authorization_code', client_id: CLAUDE_CODE, redirect_uri: aLegacy.redirectUri, code: aLegacy.code, code_verifier: aLegacy.verifier, resource: LEGACY_MCP_URL },
      { DPoP: await proof({ url: `${BASE}/api/auth/oauth2/token` }), 'x-forwarded-for': user.ip },
    )
    expect(rLegacy.status, await rLegacy.clone().text()).toBe(200)
    const legacyDpop = (await rLegacy.json()) as Tokens

    // /mcp proof succeeds at /mcp; mismatched htu fails at /mcp and at /api/mcp.
    expect(
      (await h.mcp.rpc({ method: 'tools/list', headers: { authorization: `DPoP ${primaryDpop.access_token}`, DPoP: await proof({ url: MCP_URL, accessToken: primaryDpop.access_token }) } })).status,
    ).toBe(200)
    const primaryWithLegacyHtu = await h.mcp.rpc({
      method: 'tools/list',
      headers: { authorization: `DPoP ${primaryDpop.access_token}`, DPoP: await proof({ url: LEGACY_MCP_URL, accessToken: primaryDpop.access_token }) },
    })
    expect(primaryWithLegacyHtu.status).toBe(401)
    expect(primaryWithLegacyHtu.headers.get('www-authenticate')).toBe(CHALLENGE)
    const primaryMcpProofAtLegacy = await legacy.rpc({
      method: 'tools/list',
      headers: { authorization: `DPoP ${primaryDpop.access_token}`, DPoP: await proof({ url: MCP_URL, accessToken: primaryDpop.access_token }) },
    })
    expect(primaryMcpProofAtLegacy.status).toBe(401)
    expect(primaryMcpProofAtLegacy.headers.get('www-authenticate')).toBe(LEGACY_CHALLENGE)

    // /api/mcp proof succeeds at /api/mcp; mismatched htu fails at /api/mcp and at /mcp.
    expect(
      (await legacy.rpc({ method: 'tools/list', headers: { authorization: `DPoP ${legacyDpop.access_token}`, DPoP: await proof({ url: LEGACY_MCP_URL, accessToken: legacyDpop.access_token }) } })).status,
    ).toBe(200)
    const legacyWithPrimaryHtu = await legacy.rpc({
      method: 'tools/list',
      headers: { authorization: `DPoP ${legacyDpop.access_token}`, DPoP: await proof({ url: MCP_URL, accessToken: legacyDpop.access_token }) },
    })
    expect(legacyWithPrimaryHtu.status).toBe(401)
    expect(legacyWithPrimaryHtu.headers.get('www-authenticate')).toBe(LEGACY_CHALLENGE)
    const legacyApiProofAtPrimary = await h.mcp.rpc({
      method: 'tools/list',
      headers: { authorization: `DPoP ${legacyDpop.access_token}`, DPoP: await proof({ url: LEGACY_MCP_URL, accessToken: legacyDpop.access_token }) },
    })
    expect(legacyApiProofAtPrimary.status).toBe(401)
    expect(legacyApiProofAtPrimary.headers.get('www-authenticate')).toBe(CHALLENGE)
  })

  it('serves API keys and host/origin guards identically on /mcp and /api/mcp without redirecting', async () => {
    const user = await member()
    const key = await h.apiKey(user.id)
    const legacy = legacyMcp()

    for (const client of [h.mcp, legacy]) {
      const reply = await client.callTool({ name: 'list_groups', headers: { 'x-api-key': key } })
      expect(reply.status).toBe(200)
      expect(reply.headers.get('cache-control')).toBe('no-store')
      expect(reply.headers.get('location')).toBeNull()

      const badOrigin = await client.rpc({ method: 'tools/list', headers: { 'x-api-key': key, origin: 'https://evil.example' } })
      expect(badOrigin.status).toBe(403)
    }
  })
})

describe('token rejection diagnostic logging', () => {
  it('never leaks credentials from mis-encoded form bodies through the real Better Auth token handler', async () => {
    const canaries = [
      'canary-refresh-token-111111',
      'canary-auth-code-222222',
      'canary-pkce-verifier-333333',
      'canary-path-refresh-444444',
    ] as const
    const bodies = [
      `grant_type=refresh_token%26refresh_token%3D${canaries[0]}`,
      `grant_type=authorization_code%26code%3D${canaries[1]}%26code_verifier%3D${canaries[2]}&client_id=x`,
      `grant_type=refresh_token&client_id=https%3A%2F%2Fagent.example%2Foauth%2Fclient%26refresh_token%3D${canaries[3]}`,
    ] as const

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const [index, body] of bodies.entries()) {
        const response = await h.fetch(
          new Request(`${BASE}/api/auth/oauth2/token`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-forwarded-for': `203.0.113.${200 + index}`,
            },
            body,
          }),
        )
        expect(response.ok, await response.clone().text()).toBe(false)
      }

      expect(warn).toHaveBeenCalledTimes(bodies.length)
      expect(warn.mock.calls[0]?.[1]).toMatchObject({
        grantType: 'other',
        error: 'unsupported_grant_type',
        errorReason: 'unsupported_grant_type',
        clientIdHost: null,
      })
      expect(warn.mock.calls[1]?.[1]).toMatchObject({
        grantType: 'other',
        error: 'unsupported_grant_type',
        errorReason: 'unsupported_grant_type',
        clientIdHost: null,
      })
      expect(warn.mock.calls[2]?.[1]).toMatchObject({
        grantType: 'refresh_token',
        clientIdHost: 'agent.example',
      })

      const logged = JSON.stringify(warn.mock.calls)
      for (const canary of canaries) expect(logged).not.toContain(canary)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('CIMD auth method negotiation', () => {
  it('connects a CIMD client advertising both private_key_jwt and none via none + PKCE S256', async () => {
    const user = await member()
    const redirectUri = 'https://dual-client.example/oauth/callback'
    const tokens = await connect({ user, clientId: DUAL_AUTH_CLIENT, redirectUri })
    expect(tokens.refresh_token).toBeTruthy()

    const groups = await h.mcp.ok({ name: 'list_groups', headers: bearer(tokens) })
    expect((groups['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])

    const refreshedResponse = await token(
      { grant_type: 'refresh_token', client_id: DUAL_AUTH_CLIENT, refresh_token: tokens.refresh_token ?? '' },
      { 'x-forwarded-for': user.ip },
    )
    expect(refreshedResponse.status, await refreshedResponse.clone().text()).toBe(200)
  })

  it('keeps rejecting client_auth none for a CIMD client advertising only private_key_jwt', async () => {
    const user = await member()
    const redirectUri = 'https://jwt-only.example/oauth/callback'
    const auth = await authorize({ user, clientId: PRIVATE_KEY_ONLY_CLIENT, redirectUri })
    expect(auth.code).toBeTruthy()

    const response = await token(
      {
        grant_type: 'authorization_code',
        client_id: PRIVATE_KEY_ONLY_CLIENT,
        redirect_uri: redirectUri,
        code: auth.code,
        code_verifier: auth.verifier,
        resource: auth.resource,
      },
      { 'x-forwarded-for': auth.ip },
    )
    expect(response.status, await response.clone().text()).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid_client' })
  })
})

describe('default MCP resource when omitted on authorize and token', () => {
  const legacyMcp = () => mcpClient({ baseUrl: BASE, send: h.fetch, path: LEGACY_MCP_PATH })

  function decodeJwtPayload(jwt: string): { readonly aud?: string | readonly string[]; readonly [OAUTH_CONNECTION_CLAIM]?: string } {
    const parts = jwt.split('.')
    expect(parts).toHaveLength(3)
    for (const part of parts) expect(part.length).toBeGreaterThan(0)
    return JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as {
      readonly aud?: string | readonly string[]
      readonly [OAUTH_CONNECTION_CLAIM]?: string
    }
  }

  it.each([
    ['Claude Code CIMD client', CLAUDE_CODE, undefined],
    ['dual-method CIMD client', DUAL_AUTH_CLIENT, 'https://dual-client.example/oauth/callback'],
  ] as const)('mints a revocable JWT for %s when resource is omitted on both authorize and token', async (_label, clientId, redirectUri) => {
    const user = await member()
    const legacy = legacyMcp()

    const auth = await authorize({ user, clientId, ...(redirectUri ? { redirectUri } : {}), resource: null, scope: ALL })
    const initialRes = await token(
      {
        grant_type: 'authorization_code',
        client_id: auth.clientId,
        redirect_uri: auth.redirectUri,
        code: auth.code,
        code_verifier: auth.verifier,
        resource: null,
      },
      { 'x-forwarded-for': auth.ip },
    )
    expect(initialRes.status, await initialRes.clone().text()).toBe(200)
    const initial = (await initialRes.json()) as Tokens
    const initialPayload = decodeJwtPayload(initial.access_token)
    expect(initialPayload['aud']).toBe(MCP_URL)
    expect(typeof initialPayload[OAUTH_CONNECTION_CLAIM]).toBe('string')
    expect(initial.refresh_token).toBeTruthy()

    const connections = await h.withDb((db) =>
      db.select().from(oauthConnections).where(and(eq(oauthConnections.userId, user.id), eq(oauthConnections.clientId, clientId))),
    )
    expect(connections).toHaveLength(1)
    expect(connections[0]?.id).toBe(initialPayload[OAUTH_CONNECTION_CLAIM])

    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(initial) })).status).toBe(200)
    expect((await legacy.rpc({ method: 'tools/list', headers: bearer(initial) })).status).toBe(200)
    expect(((await h.mcp.ok({ name: 'list_groups', headers: bearer(initial) }))['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])
    expect(((await legacy.ok({ name: 'list_groups', headers: bearer(initial) }))['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])

    const refreshRes = await token(
      {
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: initial.refresh_token ?? '',
        resource: null,
      },
      { 'x-forwarded-for': user.ip },
    )
    expect(refreshRes.status, await refreshRes.clone().text()).toBe(200)
    const refreshed = (await refreshRes.json()) as Tokens
    const refreshedPayload = decodeJwtPayload(refreshed.access_token)
    expect(refreshedPayload['aud']).toBe(MCP_URL)
    expect(refreshedPayload[OAUTH_CONNECTION_CLAIM]).toBe(initialPayload[OAUTH_CONNECTION_CLAIM])
    expect(((await h.mcp.ok({ name: 'list_groups', headers: bearer(refreshed) }))['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])
    expect(((await legacy.ok({ name: 'list_groups', headers: bearer(refreshed) }))['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])

    await h.withDb((db) => revokeOAuthConnection(db, { userId: user.id, clientId }))
    expect((await h.mcp.rpc({ method: 'tools/list', headers: bearer(refreshed) })).status).toBe(401)
    expect((await legacy.rpc({ method: 'tools/list', headers: bearer(refreshed) })).status).toBe(401)
  })

  it('upgrades a pre-existing refresh token with resources: null to a JWT when resource is omitted on refresh', async () => {
    const user = await member()
    const initial = await connect({ user, scope: ALL })
    const rawRefresh = initial.refresh_token ?? ''
    expect(rawRefresh).toBeTruthy()
    const hashedRefresh = sha256Base64url(rawRefresh)

    // Simulate a refresh token issued before defaulting existed: no bound resources and no oauth_connections row yet.
    await h.withDb(async (db) => {
      await db.update(oauthRefreshToken).set({ resources: null }).where(eq(oauthRefreshToken.token, hashedRefresh))
      await db.delete(oauthConnections).where(and(eq(oauthConnections.userId, user.id), eq(oauthConnections.clientId, CLAUDE_CODE)))
    })

    const refreshRes = await token(
      {
        grant_type: 'refresh_token',
        client_id: CLAUDE_CODE,
        refresh_token: rawRefresh,
        resource: null,
      },
      { 'x-forwarded-for': user.ip },
    )
    expect(refreshRes.status, await refreshRes.clone().text()).toBe(200)
    const refreshed = (await refreshRes.json()) as Tokens
    const payload = decodeJwtPayload(refreshed.access_token)
    expect(payload['aud']).toBe(MCP_URL)
    expect(typeof payload[OAUTH_CONNECTION_CLAIM]).toBe('string')
    expect(((await h.mcp.ok({ name: 'list_groups', headers: bearer(refreshed) }))['groups'] as { id: string }[]).map((g) => g.id)).toEqual([user.groupId])

    const rotatedHash = sha256Base64url(refreshed.refresh_token ?? '')
    const [rotated] = await h.withDb((db) => db.select({ resources: oauthRefreshToken.resources }).from(oauthRefreshToken).where(eq(oauthRefreshToken.token, rotatedHash)))
    expect(rotated?.resources).toEqual([MCP_URL])
  })

  it('preserves explicit and stored resources, malformed empty resource=, and unknown code errors', async () => {
    const user = await member()

    // /authorize with resource=/api/mcp + /token omitting resource keeps /api/mcp aud.
    const storedLegacyAuth = await authorize({ user, resource: LEGACY_MCP_URL, scope: ALL })
    const storedLegacyRes = await token(
      {
        grant_type: 'authorization_code',
        client_id: storedLegacyAuth.clientId,
        redirect_uri: storedLegacyAuth.redirectUri,
        code: storedLegacyAuth.code,
        code_verifier: storedLegacyAuth.verifier,
        resource: null,
      },
      { 'x-forwarded-for': storedLegacyAuth.ip },
    )
    expect(storedLegacyRes.status, await storedLegacyRes.clone().text()).toBe(200)
    const storedLegacyTokens = (await storedLegacyRes.json()) as Tokens
    expect(decodeJwtPayload(storedLegacyTokens.access_token)['aud']).toBe(LEGACY_MCP_URL)

    // Refreshing that /api/mcp token while omitting resource also keeps /api/mcp aud.
    const storedLegacyRefreshRes = await token(
      {
        grant_type: 'refresh_token',
        client_id: storedLegacyAuth.clientId,
        refresh_token: storedLegacyTokens.refresh_token ?? '',
        resource: null,
      },
      { 'x-forwarded-for': storedLegacyAuth.ip },
    )
    expect(storedLegacyRefreshRes.status, await storedLegacyRefreshRes.clone().text()).toBe(200)
    const storedLegacyRefreshed = (await storedLegacyRefreshRes.json()) as Tokens
    expect(decodeJwtPayload(storedLegacyRefreshed.access_token)['aud']).toBe(LEGACY_MCP_URL)

    // /authorize omitting resource + /token passing resource=/api/mcp keeps /api/mcp aud.
    const tokenLegacyAuth = await authorize({ user, resource: null, scope: ALL })
    const tokenLegacyRes = await token(
      {
        grant_type: 'authorization_code',
        client_id: tokenLegacyAuth.clientId,
        redirect_uri: tokenLegacyAuth.redirectUri,
        code: tokenLegacyAuth.code,
        code_verifier: tokenLegacyAuth.verifier,
        resource: LEGACY_MCP_URL,
      },
      { 'x-forwarded-for': tokenLegacyAuth.ip },
    )
    expect(tokenLegacyRes.status, await tokenLegacyRes.clone().text()).toBe(200)
    expect(decodeJwtPayload(((await tokenLegacyRes.json()) as Tokens).access_token)['aud']).toBe(LEGACY_MCP_URL)

    // /authorize with resource=/mcp + /token passing resource=/api/mcp stays 400 invalid_target.
    const mismatchAuth = await authorize({ user, resource: MCP_URL, scope: ALL })
    const mismatchRes = await token(
      {
        grant_type: 'authorization_code',
        client_id: mismatchAuth.clientId,
        redirect_uri: mismatchAuth.redirectUri,
        code: mismatchAuth.code,
        code_verifier: mismatchAuth.verifier,
        resource: LEGACY_MCP_URL,
      },
      { 'x-forwarded-for': mismatchAuth.ip },
    )
    expect(mismatchRes.status, await mismatchRes.clone().text()).toBe(400)
    expect(await mismatchRes.json()).toMatchObject({ error: 'invalid_target' })

    // /token with explicit empty resource= is not overridden.
    const emptyResourceAuth = await authorize({ user, resource: null, scope: ALL })
    const emptyResourceRes = await token(
      {
        grant_type: 'authorization_code',
        client_id: emptyResourceAuth.clientId,
        redirect_uri: emptyResourceAuth.redirectUri,
        code: emptyResourceAuth.code,
        code_verifier: emptyResourceAuth.verifier,
        resource: '',
      },
      { 'x-forwarded-for': emptyResourceAuth.ip },
    )
    expect(emptyResourceRes.status, await emptyResourceRes.clone().text()).toBe(400)
    expect(await emptyResourceRes.json()).toMatchObject({ error: 'invalid_request' })

    // /token with unknown/invalid code and omitted resource is forwarded untouched and stays 400 invalid_grant.
    const unknownCodeRes = await token(
      {
        grant_type: 'authorization_code',
        client_id: CLAUDE_CODE,
        redirect_uri: 'http://localhost:41234/callback',
        code: 'nonexistent-authorization-code',
        code_verifier: random(),
        resource: null,
      },
      { 'x-forwarded-for': user.ip },
    )
    expect(unknownCodeRes.status, await unknownCodeRes.clone().text()).toBe(400)
    expect(await unknownCodeRes.json()).toMatchObject({ error: 'invalid_grant' })
  })
})
