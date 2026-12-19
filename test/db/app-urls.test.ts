// The app's routing that fails silently: the server's half of v1's
// group URLs (src/proxy.ts at bb26b78), the request ID of RPC responses,
// the origin rule, the hourly job and the maintenance switch. A wrong redirect breaks old links,
// a missing ID leaves a quoted error reference without a log line, and a broken
// switch lets writes in during a cutover.
import { count, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { expenses, groups, memberships } from '../../db/schema/app'
import { session } from '../../db/schema/auth'
import { createExpense } from '~/server/ledger'
import { draft } from '../kit/drafts'
import { principal } from '../kit/people'
import { signedSessionCookie } from '../kit/session'
import { testSettings } from '../kit/config'
import { BASE, SECRET, startHarness, testApp, type Harness } from './harness'

const SLUGGED = 'AbCdEfGhIjKlMnOpQrS_1'
const UNSLUGGED = 'ZyXwVuTsRqPoNmLkJiH_2'

let h: Harness
/** The session cookies of a member of both groups, of an account in neither, and of a member who left both. */
let member: string
let outsider: string
let former: string
/** The member's cookies that name no live session: a session that ended and a value that is not signed. */
let ended: string
let malformed: string

beforeAll(async () => {
  h = await startHarness()
  member = (await h.account('url-member')).cookie
  outsider = (await h.account('url-outsider')).cookie
  former = (await h.account('url-former')).cookie
  await h.withDb(async (db) => {
    await db.insert(groups).values([
      { id: SLUGGED, kind: 'named', slug: 'household', name: 'Household', defaultCurrency: 'USD' },
      { id: UNSLUGGED, kind: 'named', slug: null, name: 'Trip', defaultCurrency: 'USD' },
    ])
    await db.insert(memberships).values([SLUGGED, UNSLUGGED].map((groupId) => ({ userId: 'url-member', groupId, participantId: null, role: 'member' as const })))
    await db.insert(memberships).values([SLUGGED, UNSLUGGED].map((groupId) => ({ userId: 'url-former', groupId, participantId: null, role: 'member' as const, active: false })))
    const past = new Date(Date.now() - 86_400_000)
    await db.insert(session).values({ id: 's-url-ended', token: 'url-ended-token', userId: 'url-member', expiresAt: past, createdAt: past, updatedAt: past })
  })
  const cookie = await signedSessionCookie({ token: 'url-ended-token', secret: SECRET, baseUrl: BASE })
  ended = cookie.header
  malformed = `${cookie.name}=not-a-signed-value`
})
afterAll(() => h.close())

const get = (path: string, data: { method?: string; cookie?: string } = {}) =>
  h.fetch(new Request(`${BASE}${path}`, { method: data.method ?? 'GET', redirect: 'manual', headers: data.cookie ? { cookie: data.cookie } : {} }))
const asMember = (path: string) => get(path, { cookie: member })

describe('group URLs', () => {
  it('moves /groups/<id>/… of a group with a slug to /<slug>/… with a private, uncached 307, keeping the query', async () => {
    const response = await asMember(`/groups/${SLUGGED}/balances?sort=updated`)
    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe('/household/balances?sort=updated')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect((await asMember(`/groups/${SLUGGED}`)).headers.get('location')).toBe('/household')
  })

  it('keeps /groups/<id>/… of a group without a slug, and opens /groups/<id> on its expenses', async () => {
    const page = await asMember(`/groups/${UNSLUGGED}/expenses`)
    expect(page.status).toBe(200)
    expect(await page.text()).toBe('SPA page')
    const root = await asMember(`/groups/${UNSLUGGED}`)
    expect(root.status).toBe(307)
    expect(root.headers.get('location')).toBe(`/groups/${UNSLUGGED}/expenses`)
  })

  it('moves v2’s first URLs, /<id>/…, to the group’s URL', async () => {
    expect((await asMember(`/${UNSLUGGED}/stats`)).headers.get('location')).toBe(`/groups/${UNSLUGGED}/stats`)
    expect((await asMember(`/${SLUGGED}/stats`)).headers.get('location')).toBe('/household/stats')
  })

  it('serves the page for slugs, unknown IDs and writes', async () => {
    for (const path of ['/household', '/household/expenses', `/groups/${'x'.repeat(21)}/expenses`, `/${'Y'.repeat(21)}/expenses`]) {
      const response = await asMember(path)
      expect(response.status, path).toBe(200)
    }
    expect((await get(`/groups/${SLUGGED}/balances`, { method: 'POST', cookie: member })).status).toBe(200)
  })

  // Only a member learns where a group ID leads: everyone else gets the page, as for an unknown ID.
  it('moves a group ID only for its members', async () => {
    const answer = async (response: Response) => ({ status: response.status, location: response.headers.get('location'), cacheControl: response.headers.get('cache-control'), body: await response.text() })
    const unknown = await answer(await get(`/groups/${'Z'.repeat(21)}`))
    expect(unknown).toMatchObject({ status: 200, location: null, cacheControl: 'private, no-store', body: 'SPA page' })
    for (const path of [`/groups/${SLUGGED}`, `/groups/${SLUGGED}/balances`, `/groups/${UNSLUGGED}`, `/${SLUGGED}/stats`, `/${UNSLUGGED}/stats`])
      for (const [who, cookie] of [['signed out', undefined], ['outsider', outsider], ['former member', former], ['ended session', ended], ['malformed cookie', malformed]] as const)
        expect(await answer(await get(path, cookie ? { cookie } : {})), `${path} ${who}`).toEqual(unknown)
  })
})

describe('RPC request IDs', () => {
  it('returns the request ID in a header and logs a failed call with it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const response = await h.fetch(
        new Request(`${BASE}/api/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE },
          body: JSON.stringify([{ _tag: 'Request', id: '1', tag: 'groups.directory', payload: { offset: 0 }, headers: [] }]),
        }),
      )
      expect(response.status).toBe(200)
      const id = response.headers.get('x-request-id') ?? ''
      expect(id).toMatch(/^[0-9a-f-]{36}$/)
      // Signed out: the call answers Unauthorized, and the log line names the same ID.
      expect(JSON.stringify(await response.json())).toContain('Unauthorized')
      expect(warn).toHaveBeenCalledWith('RPC groups.directory answered Unauthorized', { requestId: id })
    } finally {
      warn.mockRestore()
    }
  })
})

describe('origins', () => {
  // The session cookie alone must never authorize a cross-site write.
  it('refuses RPC calls and receipt uploads from another origin, and from a request without one', async () => {
    for (const path of ['/api/rpc', '/api/receipts'])
      for (const headers of [{ origin: 'https://evil.example' }, {}]) {
        const response = await h.fetch(new Request(`${BASE}${path}`, { method: 'POST', headers, body: '[]' }))
        expect({ path, headers, status: response.status, body: await response.json() }).toEqual({ path, headers, status: 403, body: { error: 'Origin not allowed' } })
      }
  })
})

/** A daily series in a new group of `app`, due since 2026-11-01. Returns a count of the group's expenses. */
async function dailySeries(app: Harness, tag: string) {
  const [owner, groupId, pa] = [`${tag}-owner`, `g-${tag}`, `${tag}-pa`]
  await app.account(owner)
  await app.group({ id: groupId, people: [pa], members: [[owner, pa, 'admin']] })
  await app.tx((tx) =>
    createExpense(tx, { principal: principal(owner), groupId, expenseId: `${tag}-daily`, idempotencyKey: null, expense: draft({ payer: pa, people: [pa], recurrence: 'daily' }) }),
  )
  return async () => (await app.withDb((db) => db.select({ n: count() }).from(expenses).where(eq(expenses.groupId, groupId))))[0]?.n ?? 0
}
/** The hourly job's minute on 2026-12-01. */
const DECEMBER = new Date('2026-12-01T00:07:00Z')

describe('the hourly job', () => {
  it('creates the due occurrences of a recurring expense when the app is not paused', async () => {
    const expenseCount = await dailySeries(h, 'running')
    await h.app.scheduled(DECEMBER)
    expect(await expenseCount()).toBeGreaterThan(1)
  })
})

describe('maintenance', () => {
  // The cutover relies on this: users and agents get 503, the health check passes, and nothing writes.
  it('answers 503 to pages, RPC, MCP and uploads, lets the health checks through, and pauses the hourly job', async () => {
    const paused = await startHarness({ maintenance: true })
    try {
      for (const path of ['/api/health', '/api/health/readiness', '/api/health/liveness']) expect((await paused.fetch(new Request(`${BASE}${path}`))).status, path).toBe(200)
      const page = await paused.fetch(new Request(`${BASE}/household`, { headers: { accept: 'text/html,*/*' } }))
      expect(page.status).toBe(503)
      expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(page.headers.get('x-frame-options')).toBe('DENY')
      for (const path of ['/api/rpc', '/mcp', '/api/mcp', '/api/receipt-uploads/x']) {
        const response = await paused.fetch(new Request(`${BASE}${path}`, { method: 'POST', headers: { accept: 'application/json' } }))
        expect({ path, status: response.status, retryAfter: response.headers.get('retry-after') }).toEqual({ path, status: 503, retryAfter: '300' })
      }
      // A daily expense due since November: the paused job creates none of its occurrences.
      const expenseCount = await dailySeries(paused, 'paused')
      await paused.app.scheduled(DECEMBER)
      expect(await expenseCount()).toBe(1)
    } finally {
      await paused.close()
    }
  })
})

describe('OpenAI domain verification challenge', () => {
  const PATH = '/.well-known/openai-apps-challenge'

  it('answers 404 plain text without serving the SPA when OPENAI_APPS_CHALLENGE is unset', async () => {
    const response = await get(PATH)
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await response.text()).not.toContain('SPA page')

    const head = await get(PATH, { method: 'HEAD' })
    expect(head.status).toBe(404)
    expect(head.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(head.headers.get('cache-control')).toBe('no-store')
    expect(await head.text()).toBe('')

    const post = await get(PATH, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
  })

  it('serves the exact plain-text token on GET and empty 200 on HEAD without touching the database', async () => {
    const token = 'openai-challenge-token-example'
    const app = testApp({
      pool: h.pool,
      connect: () => Promise.reject(new Error('unexpected database connection')),
      settings: testSettings({ openaiAppsChallenge: token }),
    })

    const response = await app.fetch(new Request(`${BASE}${PATH}`, { headers: { cookie: member } }))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await response.text()).toBe(token)

    const head = await app.fetch(new Request(`${BASE}${PATH}`, { method: 'HEAD' }))
    expect(head.status).toBe(200)
    expect(head.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(head.headers.get('cache-control')).toBe('no-store')
    expect(await head.text()).toBe('')

    const post = await app.fetch(new Request(`${BASE}${PATH}`, { method: 'POST' }))
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
  })
})
