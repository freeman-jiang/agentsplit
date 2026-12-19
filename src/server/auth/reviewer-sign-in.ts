// Off-by-default directory review sign-in page and POST handler.
// Strictly locked to REVIEWER_USER_ID, rate-limited per IP and globally in
// PostgreSQL, origin-checked, and invisible (404) unless configured.
import { serializeSignedCookie } from 'better-call'
import { sql } from 'drizzle-orm'
import { safeNextPath } from '../../shared/account'
import { AUTH_PATH } from '../../shared/paths'
import type { Db } from '../core/db'
import { jsonError, noStore } from '../core/errors'
import {
  REVIEWER_SIGN_IN_API_PATH,
  REVIEWER_SIGN_IN_PAGE_PATH,
  REVIEWER_USER_ID,
  verifyReviewerCredentials,
  type ReviewerLoginSettings,
} from '../core/reviewer'
import type { Auth } from './auth'
import { originAllowed } from './origin'

/** Sliding/fixed window for reviewer sign-in attempts: 15 minutes. */
export const REVIEWER_RATE_WINDOW_MS = 15 * 60 * 1000
/** Maximum attempts per client IP within REVIEWER_RATE_WINDOW_MS. */
export const REVIEWER_IP_LIMIT = 5
/** Maximum attempts across all client IPs within REVIEWER_RATE_WINDOW_MS. */
export const REVIEWER_GLOBAL_LIMIT = 20

const RATE_KEY_PREFIX = 'reviewer-sign-in:'
const GLOBAL_RATE_KEY = `${RATE_KEY_PREFIX}global`
const OAUTH_AUTHORIZE_PATH = `${AUTH_PATH}/oauth2/authorize`
const GENERIC_AUTH_ERROR = 'Invalid email or password'
const RATE_LIMIT_ERROR = 'Too many sign-in attempts. Try again later.'
const IP_PATTERN = /^[a-f0-9.:]{1,64}$/i

/** Extracts a single client IP token from proxy headers, failing closed to 'unknown'. */
export function clientIpOf(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim()
  if (cfIp && IP_PATTERN.test(cfIp)) return cfIp.toLowerCase()
  const forwarded = request.headers.get('x-forwarded-for')?.trim()
  if (forwarded && !forwarded.includes(',') && IP_PATTERN.test(forwarded)) return forwarded.toLowerCase()
  return 'unknown'
}

type RateRow = {
  count: number
  last_request: string | number
}

/** Increments one fixed-window counter in PostgreSQL's `rate_limit` table atomically. */
async function incrementCounter(db: Db, data: { key: string; nowMs: number; windowMs: number }): Promise<{ count: number; windowStartMs: number }> {
  const result = await db.execute<RateRow>(sql`
    INSERT INTO rate_limit (id, key, count, last_request)
    VALUES (${data.key}, ${data.key}, 1, ${data.nowMs})
    ON CONFLICT (key) DO UPDATE SET
      count = CASE
        WHEN ${data.nowMs} - rate_limit.last_request >= ${data.windowMs} THEN 1
        ELSE rate_limit.count + 1
      END,
      last_request = CASE
        WHEN ${data.nowMs} - rate_limit.last_request >= ${data.windowMs} THEN ${data.nowMs}
        ELSE rate_limit.last_request
      END
    RETURNING count, last_request
  `)
  const row = result.rows[0]
  if (!row) throw new Error('Reviewer rate limit row missing')
  return { count: Number(row.count), windowStartMs: Number(row.last_request) }
}

/**
 * Enforces both the per-IP limit (5 / 15 min) and global attempt cap (20 / 15 min)
 * in PostgreSQL. Checks per-IP first so one noisy IP cannot starve the global budget.
 */
export async function takeReviewerAttempt(
  db: Db,
  data: { ip: string; now?: Date },
): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly scope: 'ip' | 'global'; readonly retryAfterSeconds: number }> {
  const nowMs = (data.now ?? new Date()).getTime()
  const ipState = await incrementCounter(db, {
    key: `${RATE_KEY_PREFIX}ip:${data.ip}`,
    nowMs,
    windowMs: REVIEWER_RATE_WINDOW_MS,
  })
  if (ipState.count > REVIEWER_IP_LIMIT) {
    const retryAfterSeconds = Math.max(1, Math.ceil((ipState.windowStartMs + REVIEWER_RATE_WINDOW_MS - nowMs) / 1000))
    return { allowed: false, scope: 'ip', retryAfterSeconds }
  }
  const globalState = await incrementCounter(db, {
    key: GLOBAL_RATE_KEY,
    nowMs,
    windowMs: REVIEWER_RATE_WINDOW_MS,
  })
  if (globalState.count > REVIEWER_GLOBAL_LIMIT) {
    const retryAfterSeconds = Math.max(1, Math.ceil((globalState.windowStartMs + REVIEWER_RATE_WINDOW_MS - nowMs) / 1000))
    return { allowed: false, scope: 'global', retryAfterSeconds }
  }
  return { allowed: true }
}

/** Deletes expired reviewer rate-limit counters during the hourly cleanup job. */
export async function removeExpiredReviewerRateLimits(db: Db, now = new Date()): Promise<number> {
  const cutoffMs = now.getTime() - REVIEWER_RATE_WINDOW_MS
  const result = await db.execute(sql`DELETE FROM rate_limit WHERE key LIKE ${`${RATE_KEY_PREFIX}%`} AND last_request <= ${cutoffMs}`)
  return result.rowCount ?? 0
}

/** Same-origin post-login destination that cannot redirect back into sign-in pages. */
export function safeReviewerNext(value: string | null | undefined): string {
  const path = safeNextPath(value)
  if (path === null) return '/'
  if (path === REVIEWER_SIGN_IN_PAGE_PATH || path.startsWith(`${REVIEWER_SIGN_IN_PAGE_PATH}?`) || path.startsWith(`${REVIEWER_SIGN_IN_PAGE_PATH}/`)) return '/'
  return path
}

/** Resolves the safe post-login path from the reviewer page URL, including OAuth redirect params. */
export function reviewerNextFromUrl(url: URL): string {
  const explicit = url.searchParams.get('next')
  if (explicit !== null) return safeReviewerNext(explicit)
  // If a reviewer replaces /sign-in with /reviewer-sign-in on Better Auth's OAuth redirect,
  // continue straight back into /api/auth/oauth2/authorize with the signed query.
  if (url.searchParams.has('sig') && url.searchParams.has('client_id')) return safeReviewerNext(`${OAUTH_AUTHORIZE_PATH}${url.search}`)
  return '/'
}

function isOAuthAuthorizePath(path: string): boolean {
  return path === OAUTH_AUTHORIZE_PATH || path.startsWith(`${OAUTH_AUTHORIZE_PATH}?`)
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Renders the standalone reviewer sign-in HTML page. Uses semantic HTML form
 * controls with zero inline JavaScript so it complies with `script-src 'self'`
 * and adds nothing to the public client bundle.
 */
export function renderReviewerSignInPage(data: {
  nextPath: string
  error?: string
  email?: string
  status?: number
  retryAfterSeconds?: number
}): Response {
  const errorBlock = data.error ? `<p role="alert" class="alert">${escapeHtml(data.error)}</p>` : ''
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Reviewer sign-in · AgentSplit</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    line-height: 1.5;
    background: Canvas;
    color: CanvasText;
  }
  main {
    max-width: 26rem;
    margin: 4rem auto;
    padding: 0 1.25rem;
  }
  h1 {
    margin: 0 0 0.5rem;
    font-size: 1.75rem;
    line-height: 1.2;
  }
  p.note {
    margin: 0 0 1.5rem;
    color: GrayText;
    font-size: 0.9375rem;
  }
  .alert {
    margin: 0 0 1.25rem;
    padding: 0.75rem 1rem;
    border-radius: 0.5rem;
    border: 1px solid #b91c1c;
    background: color-mix(in srgb, #b91c1c 10%, transparent);
    font-size: 0.9375rem;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin-block-end: 1.25rem;
  }
  label {
    font-weight: 500;
    font-size: 0.9375rem;
  }
  input[type="email"],
  input[type="password"] {
    width: 100%;
    min-height: 48px;
    padding: 0.625rem 0.75rem;
    font: inherit;
    font-size: max(1rem, 1em);
    border-radius: 0.5rem;
    border: 1px solid #767676;
    background: Field;
    color: FieldText;
  }
  button[type="submit"] {
    width: 100%;
    min-height: 48px;
    padding: 0.75rem 1rem;
    font: inherit;
    font-size: 1rem;
    font-weight: 600;
    border-radius: 0.5rem;
    border: 1px solid transparent;
    background: ButtonText;
    color: ButtonFace;
    cursor: pointer;
  }
  input:focus-visible,
  button:focus-visible {
    outline: 3px solid Highlight;
    outline-offset: 2px;
  }
</style>
</head>
<body>
<main>
  <h1>Reviewer sign-in</h1>
  <p class="note">Directory review access for the seeded demo account.</p>
  ${errorBlock}
  <form method="post" action="${REVIEWER_SIGN_IN_API_PATH}">
    <input type="hidden" name="next" value="${escapeHtml(data.nextPath)}">
    <div class="field">
      <label for="email">Email</label>
      <input
        id="email"
        name="email"
        type="email"
        value="${escapeHtml(data.email ?? '')}"
        autocomplete="username"
        spellcheck="false"
        autocorrect="off"
        autocapitalize="none"
        enterkeyhint="next"
        required
      >
    </div>
    <div class="field">
      <label for="password">Password</label>
      <input
        id="password"
        name="password"
        type="password"
        autocomplete="current-password"
        enterkeyhint="done"
        required
      >
    </div>
    <button type="submit">Sign in</button>
  </form>
</main>
</body>
</html>`
  const headers: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    ...(data.retryAfterSeconds !== undefined ? { 'Retry-After': String(data.retryAfterSeconds) } : {}),
  }
  return new Response(html, { status: data.status ?? 200, headers })
}

/**
 * Renders a 200 HTML handoff page that breaks the POST form redirect chain
 * before continuing to `/api/auth/oauth2/authorize`. Chromium enforces
 * `form-action 'self'` across 3xx redirects from a form submission, which
 * blocks Better Auth's cross-origin redirect to an external OAuth `redirect_uri`.
 */
function renderReviewerOAuthContinuePage(data: { nextPath: string; setCookie: string }): Response {
  const safeHref = escapeHtml(data.nextPath)
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta http-equiv="refresh" content="0;url=${safeHref}">
<title>Continuing sign-in · AgentSplit</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    line-height: 1.5;
    background: Canvas;
    color: CanvasText;
  }
  main {
    max-width: 26rem;
    margin: 4rem auto;
    padding: 0 1.25rem;
  }
  h1 {
    margin: 0 0 0.5rem;
    font-size: 1.75rem;
    line-height: 1.2;
  }
  p.note {
    margin: 0 0 1.5rem;
    color: GrayText;
    font-size: 0.9375rem;
  }
  a {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    min-height: 48px;
    padding: 0.75rem 1rem;
    font: inherit;
    font-size: 1rem;
    font-weight: 600;
    text-decoration: none;
    border-radius: 0.5rem;
    border: 1px solid transparent;
    background: ButtonText;
    color: ButtonFace;
  }
  a:focus-visible {
    outline: 3px solid Highlight;
    outline-offset: 2px;
  }
</style>
</head>
<body>
<main>
  <h1>Continuing sign-in</h1>
  <p class="note">Redirecting to complete authorization.</p>
  <a href="${safeHref}">Continue</a>
</main>
</body>
</html>`
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'Set-Cookie': data.setCookie,
    },
  })
}

type ParsedPayload =
  | { readonly ok: true; readonly wantsHtml: boolean; readonly email: string; readonly password: string; readonly nextPath: string }
  | { readonly ok: false; readonly wantsHtml: boolean; readonly nextPath: string }

async function parseSignInBody(request: Request): Promise<ParsedPayload> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
  const isForm = contentType.includes('application/x-www-form-urlencoded')
  const isJson = contentType.includes('application/json')
  if (isForm) {
    const text = await request.text()
    const params = new URLSearchParams(text)
    const email = params.get('email') ?? ''
    const password = params.get('password') ?? ''
    const nextPath = safeReviewerNext(params.get('next'))
    return { ok: true, wantsHtml: true, email, password, nextPath }
  }
  if (isJson) {
    let parsed: unknown
    try {
      parsed = JSON.parse(await request.text())
    } catch {
      return { ok: false, wantsHtml: false, nextPath: '/' }
    }
    if (typeof parsed !== 'object' || parsed === null) return { ok: false, wantsHtml: false, nextPath: '/' }
    const record = parsed as Record<string, unknown>
    const email = typeof record['email'] === 'string' ? record['email'] : ''
    const password = typeof record['password'] === 'string' ? record['password'] : ''
    const nextPath = safeReviewerNext(typeof record['next'] === 'string' ? record['next'] : null)
    return { ok: true, wantsHtml: false, email, password, nextPath }
  }
  const wantsHtml = request.headers.get('accept')?.includes('text/html') === true
  return { ok: false, wantsHtml, nextPath: '/' }
}

type ReviewerAccountRow = {
  id: string
  email_verified: boolean
  has_oauth_account: boolean
  is_deleted: boolean
}

/**
 * Verifies that `configuredEmail` belongs strictly to the single seeded
 * synthetic reviewer user with no OAuth link and no deletion record.
 */
async function checkReviewerAccountEligibility(db: Db, configuredEmail: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const result = await db.execute<ReviewerAccountRow>(sql`
    SELECT
      u.id,
      u.email_verified,
      EXISTS (SELECT 1 FROM account a WHERE a.user_id = u.id) AS has_oauth_account,
      EXISTS (SELECT 1 FROM deleted_accounts d WHERE d.user_id = u.id) AS is_deleted
    FROM "user" u
    WHERE lower(u.email) = lower(${configuredEmail})
  `)
  if (result.rows.length !== 1) return { ok: false, reason: 'account_missing_or_ambiguous' }
  const row = result.rows[0]
  if (!row) return { ok: false, reason: 'account_missing_or_ambiguous' }
  if (row.id !== REVIEWER_USER_ID) return { ok: false, reason: 'non_reviewer_account' }
  if (!row.email_verified) return { ok: false, reason: 'email_unverified' }
  if (row.has_oauth_account) return { ok: false, reason: 'oauth_account_present' }
  if (row.is_deleted) return { ok: false, reason: 'account_deleted' }
  return { ok: true }
}

/** Creates a Better Auth session row and signed Set-Cookie header for REVIEWER_USER_ID. */
export async function issueReviewerSessionCookie(data: { auth: Auth; ip: string; userAgent: string | null }): Promise<string> {
  const ctx = await data.auth.$context
  const created = await ctx.internalAdapter.createSession(REVIEWER_USER_ID, false, {
    ipAddress: data.ip === 'unknown' ? null : data.ip,
    userAgent: data.userAgent,
  })
  return serializeSignedCookie(ctx.authCookies.sessionToken.name, created.token, ctx.secret, ctx.authCookies.sessionToken.attributes)
}

/**
 * Handles `POST /api/auth/reviewer-sign-in` when reviewer sign-in is enabled.
 * Enforces same-origin CSRF check, per-IP and global rate limits, constant-time
 * scrypt verification, strict account eligibility, and Better Auth session issuance.
 */
export async function handleReviewerSignInPost(data: {
  db: Db
  request: Request
  baseUrl: string
  reviewerLogin: ReviewerLoginSettings
  getAuth: () => Auth
  now?: Date
}): Promise<Response> {
  const { db, request, baseUrl, reviewerLogin } = data
  const ip = clientIpOf(request)

  if (!originAllowed({ request, baseUrl, cookieWrite: true })) {
    console.warn('Reviewer sign-in refused', { ip, reason: 'origin_not_allowed' })
    return jsonError({ status: 403, message: 'Origin not allowed' })
  }

  const parsed = await parseSignInBody(request)
  const answerError = (status: number, message: string, retryAfterSeconds?: number) =>
    parsed.wantsHtml
      ? renderReviewerSignInPage({
          nextPath: parsed.nextPath,
          error: message,
          ...(parsed.ok ? { email: parsed.email } : {}),
          status,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        })
      : jsonError({
          status,
          message,
          ...(retryAfterSeconds !== undefined ? { headers: { 'Retry-After': String(retryAfterSeconds) } } : {}),
        })

  const limit = await takeReviewerAttempt(db, { ip, ...(data.now ? { now: data.now } : {}) })
  if (!limit.allowed) {
    console.warn('Reviewer sign-in rate-limited', { ip, scope: limit.scope, retryAfterSeconds: limit.retryAfterSeconds })
    return answerError(429, RATE_LIMIT_ERROR, limit.retryAfterSeconds)
  }

  if (!parsed.ok) {
    console.warn('Reviewer sign-in failed', { ip, reason: 'invalid_payload' })
    return answerError(401, GENERIC_AUTH_ERROR)
  }

  const valid = verifyReviewerCredentials({ email: parsed.email, password: parsed.password, configured: reviewerLogin })
  if (!valid) {
    console.warn('Reviewer sign-in failed', { ip, reason: 'invalid_credentials' })
    return answerError(401, GENERIC_AUTH_ERROR)
  }

  const eligible = await checkReviewerAccountEligibility(db, reviewerLogin.email)
  if (!eligible.ok) {
    console.warn('Reviewer sign-in refused', { ip, reason: eligible.reason })
    return answerError(401, GENERIC_AUTH_ERROR)
  }

  const setCookie = await issueReviewerSessionCookie({
    auth: data.getAuth(),
    ip,
    userAgent: request.headers.get('user-agent'),
  })
  console.info('Reviewer sign-in succeeded', { ip, userId: REVIEWER_USER_ID })

  if (parsed.wantsHtml) {
    if (isOAuthAuthorizePath(parsed.nextPath)) {
      return renderReviewerOAuthContinuePage({ nextPath: parsed.nextPath, setCookie })
    }
    return new Response(null, {
      status: 303,
      headers: {
        ...noStore,
        Location: parsed.nextPath,
        'Set-Cookie': setCookie,
      },
    })
  }
  return Response.json(
    { ok: true, redirectTo: parsed.nextPath },
    {
      status: 200,
      headers: {
        ...noStore,
        'Set-Cookie': setCookie,
      },
    },
  )
}
