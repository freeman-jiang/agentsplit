import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import pg from 'pg'
import { makeDb } from '../src/server/core/db'
import { hashReviewerPassword, parseReviewerPasswordHash, REVIEWER_USER_ID } from '../src/server/core/reviewer'
import { createApp } from '../src/server/main/app'
import { seedReviewerAccount } from '../src/server/reviewer'
import { fakeBucket } from '../test/db/fake-bucket'
import { testSettings } from '../test/kit/config'
import { signIn } from '../test/kit/session'

const REVIEWER_EMAIL = 'reviewer@agentsplit.test'
const REVIEWER_PASSWORD = 'correct-horse-battery-staple-reviewer'

async function toWebRequest(data: { req: IncomingMessage; origin: string }): Promise<Request> {
  const { req, origin } = data
  const method = req.method ?? 'GET'
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else if (value !== undefined) {
      headers.set(key, value)
    }
  }
  const hasBody = method !== 'GET' && method !== 'HEAD'
  const chunks: Buffer[] = []
  if (hasBody) {
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return new Request(new URL(req.url ?? '/', origin), {
    method,
    headers,
    ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
  })
}

async function writeWebResponse(data: { res: ServerResponse; response: Response }): Promise<void> {
  const { res, response } = data
  res.statusCode = response.status
  const setCookies = response.headers.getSetCookie()
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() !== 'set-cookie') res.setHeader(key, value)
  }
  if (setCookies.length > 0) res.setHeader('set-cookie', setCookies)
  res.end(Buffer.from(await response.arrayBuffer()))
}

test('reviewer sign-in continues into OAuth authorize and cross-origin callback under strict form-action CSP', async ({ page }) => {
  const dbUrl = process.env['E2E_DATABASE_URL']
  const secret = process.env['E2E_SECRET']
  if (!dbUrl || !secret) throw new Error('E2E_DATABASE_URL and E2E_SECRET are required')

  const passwordHash = parseReviewerPasswordHash(hashReviewerPassword(REVIEWER_PASSWORD))
  if (!passwordHash) throw new Error('Generated reviewer hash failed to parse')

  const pool = new pg.Pool({ connectionString: dbUrl })
  let app: ReturnType<typeof createApp> | undefined
  let origin = ''
  let receivedCallbackPath = ''
  const callbackServer = createServer((req, res) => {
    if (req.url?.startsWith('/oauth/callback')) receivedCallbackPath = req.url
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>OAuth Callback</title><p>Done</p>')
  })
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (!app) {
          res.statusCode = 503
          res.end('Not ready')
          return
        }
        const response = await app.fetch(await toWebRequest({ req, origin }))
        await writeWebResponse({ res, response })
      } catch {
        res.statusCode = 500
        res.end('Internal error')
      }
    })()
  })

  try {
    await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
    const callbackPort = (callbackServer.address() as AddressInfo).port
    // Distinct host and port from `origin` so Chromium enforces CSP `form-action 'self'` as cross-origin.
    const callbackOrigin = `http://127.0.0.1:${callbackPort}`
    const callbackUrl = `${callbackOrigin}/oauth/callback`

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    origin = `http://localhost:${port}`

    const db = makeDb(pool)
    await seedReviewerAccount(db, { email: REVIEWER_EMAIL })

    const settings = testSettings({
      baseUrl: origin,
      secret,
      reviewerLogin: { email: REVIEWER_EMAIL, passwordHash },
    })
    app = createApp({
      config: settings,
      connect: () => pool.connect(),
      pool: db,
      bucket: fakeBucket().bucket,
      assets: async () => new Response('<!doctype html><title>SPA</title>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
      apple: null,
    })

    // Register an external OAuth client and record consent once so /api/auth/oauth2/authorize
    // redirects directly cross-origin (302) to callbackUrl after reviewer sign-in.
    const register = await app.fetch(
      new Request(`${origin}/api/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.70' },
        body: JSON.stringify({
          client_name: 'Reviewer CSP Test Client',
          redirect_uris: ['http://127.0.0.1/oauth/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          application_type: 'native',
        }),
      }),
    )
    expect(register.status).toBe(201)
    const { client_id: clientId } = (await register.json()) as { client_id: string }

    const verifier = 'reviewer-csp-pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz'
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const setupCookie = (await signIn(db, { userId: REVIEWER_USER_ID, secret, baseUrl: origin })).header
    const setupQuery = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      scope: 'openid profile email offline_access agentsplit:read agentsplit:write',
      resource: `${origin}/mcp`,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'setup-consent',
    })
    const firstAuthorize = await app.fetch(
      new Request(`${origin}/api/auth/oauth2/authorize?${setupQuery}`, {
        headers: { cookie: setupCookie, accept: 'text/html', 'sec-fetch-mode': 'navigate' },
      }),
    )
    expect(firstAuthorize.status).toBe(302)
    const consentTarget = new URL(firstAuthorize.headers.get('location') ?? '', origin)
    expect(consentTarget.pathname).toBe('/settings/connections/consent')

    const grantConsent = await app.fetch(
      new Request(`${origin}/api/auth/oauth2/consent`, {
        method: 'POST',
        headers: { cookie: setupCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ accept: true, oauth_query: consentTarget.search.slice(1) }),
      }),
    )
    expect(grantConsent.status).toBe(200)

    // Keep special characters (&, =, %2F, +, ;) in the OAuth query to prove Chromium's
    // meta-refresh parser preserves them verbatim.
    const authorizeNext =
      `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(callbackUrl)}` +
      `&response_type=code` +
      `&scope=openid+profile+email+offline_access+agentsplit%3Aread+agentsplit%3Awrite` +
      `&resource=${encodeURIComponent(`${origin}/mcp`)}` +
      `&code_challenge=${encodeURIComponent(challenge)}` +
      `&code_challenge_method=S256` +
      `&state=rev;alpha+beta%2Fgamma`

    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => pageErrors.push(err.message))

    let postStatus = 0
    let postCsp = ''
    let authorizeStatus = 0
    let authorizeLocation = ''
    page.on('response', (res) => {
      const url = new URL(res.url())
      if (url.origin === origin && url.pathname === '/api/auth/reviewer-sign-in' && res.request().method() === 'POST') {
        postStatus = res.status()
        postCsp = res.headers()['content-security-policy'] ?? ''
      }
      if (url.origin === origin && url.pathname === '/api/auth/oauth2/authorize') {
        authorizeStatus = res.status()
        authorizeLocation = res.headers()['location'] ?? ''
      }
    })

    const signInPageResponse = await page.goto(`${origin}/reviewer-sign-in?next=${encodeURIComponent(authorizeNext)}`)
    expect(signInPageResponse?.status()).toBe(200)
    expect(signInPageResponse?.headers()['content-security-policy']).toContain("form-action 'self'")

    await page.getByLabel('Email').fill(REVIEWER_EMAIL)
    await page.getByLabel('Password').fill(REVIEWER_PASSWORD)
    await Promise.all([
      page.waitForURL((url) => url.origin === callbackOrigin && url.pathname === '/oauth/callback'),
      page.getByRole('button', { name: 'Sign in' }).click(),
    ])

    await expect(page).toHaveTitle('OAuth Callback')
    expect(postStatus).toBe(200)
    expect(postCsp).toContain("form-action 'self'")
    expect(postCsp).toContain("script-src 'self'")
    expect(authorizeStatus).toBe(302)
    expect(authorizeLocation.startsWith(`${callbackUrl}?`)).toBe(true)
    expect(receivedCallbackPath.startsWith('/oauth/callback?')).toBe(true)

    const finalUrl = new URL(page.url())
    expect(finalUrl.searchParams.get('code')?.length ?? 0).toBeGreaterThan(0)
    expect(finalUrl.searchParams.get('state')).toBe('rev;alpha beta/gamma')
    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
    await pool.end()
  }
})
