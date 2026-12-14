// Sign in with Apple: what Better Auth's Apple provider does not do. The
// provider itself signs people in (auth.ts). This module adds the client
// secrets, the native app's code exchange, Apple's server-to-server
// notifications and token revocation (TN3194). AUTH.md ("Sign in with Apple")
// describes them.
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api'
import { getApplePublicKey } from 'better-auth/social-providers'
import { and, eq, sql } from 'drizzle-orm'
import { Option, Schema } from 'effect'
import { decodeJwt, importPKCS8, jwtVerify, SignJWT, type JWTPayload } from 'jose'
import { account } from '../../../db/schema/auth'
import type { AppleSettings } from '../core/config'
import type { Db } from '../core/db'
import type { AppleRevocation } from '../../shared/vocabulary'
import { APPLE_ORIGIN, installAppleFetch } from './apple-fetch'
import { openToken, sealToken } from './stored-tokens'

export const APPLE_ISSUER = APPLE_ORIGIN
/** Apple's endpoints. Tests stub them. */
export const APPLE_TOKEN_URL = `${APPLE_ISSUER}/auth/token`
export const APPLE_REVOKE_URL = `${APPLE_ISSUER}/auth/revoke`
const PROVIDER = 'apple'
/** Apple gets this long per request, so a slow answer never holds a request for long. */
const APPLE_TIMEOUT_MS = 5_000

/**
 * The client that a stored Apple refresh token belongs to: `web` (the Services
 * ID, from Better Auth's web flow) or `app` (the bundle ID, from the app's code
 * exchange). Apple revokes a token only at its own client. A row from before
 * this column has none.
 */
const APPLE_TOKEN_CLIENTS = ['web', 'app'] as const
export type AppleTokenClient = (typeof APPLE_TOKEN_CLIENTS)[number]
const knownClient = (client: string | null): client is AppleTokenClient => APPLE_TOKEN_CLIENTS.some((known) => known === client)

/** The account column that records it. auth-options.ts adds it to Better Auth's account table. */
export const APPLE_ACCOUNT_FIELDS = { appleTokenClient: { type: 'string', required: false, input: false } } as const

const DAY_SECONDS = 24 * 60 * 60
/** Apple refuses a client secret that expires more than about 6 months ahead. */
const SECRET_DAYS = 180
/** The hourly job warns this long after start, a month before the web secret expires. */
export const SECRET_ALERT_DAYS = 150

/** The Apple settings and the web client's secret, which the server signs once at start. Each deploy renews it. */
export type AppleSignIn = { readonly settings: AppleSettings; readonly webSecret: string; readonly signedAt: Date }

/**
 * A client secret for `clientId`: an ES256 JWT that the team's Sign in with
 * Apple key signs. Its subject must be the client that uses it: the Services
 * ID for the web flow, the bundle ID for the app's codes.
 */
export async function appleClientSecret(data: { settings: AppleSettings; clientId: string; now: Date }): Promise<string> {
  const key = await importPKCS8(data.settings.privateKey, 'ES256')
  const issuedAt = Math.floor(data.now.getTime() / 1000)
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: data.settings.keyId })
    .setIssuer(data.settings.teamId)
    .setSubject(data.clientId)
    .setAudience(APPLE_ISSUER)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + SECRET_DAYS * DAY_SECONDS)
    .sign(key)
}

/** Signs the web secret. A key that cannot sign stops the start. */
export async function startAppleSignIn(data: { settings: AppleSettings; now: Date }): Promise<AppleSignIn> {
  // Better Auth's own calls to Apple go through the global fetch, so the relay and the time limit are installed there.
  installAppleFetch({ relay: data.settings.relay })
  const webSecret = await appleClientSecret({ settings: data.settings, clientId: data.settings.servicesId, now: data.now })
  return { settings: data.settings, webSecret, signedAt: data.now }
}

/**
 * Better Auth's Apple provider options. The Services ID comes first: it runs
 * the web flow. ID tokens for either client sign in. No bundle option is set,
 * because the provider would then accept the app's audience only.
 */
export const appleProviderOptions = (apple: AppleSignIn) => ({
  clientId: [apple.settings.servicesId, apple.settings.bundleId],
  clientSecret: apple.webSecret,
})

/** The error text of the hourly check, or null while the web secret is young enough. */
export function appleSecretAgeProblem(data: { apple: AppleSignIn; now: Date }): string | null {
  const days = Math.floor((data.now.getTime() - data.apple.signedAt.getTime()) / (DAY_SECONDS * 1000))
  if (days < SECRET_ALERT_DAYS) return null
  return `Sign in with Apple: the web client secret is ${days} days old and expires after ${SECRET_DAYS} days. Restart the server to sign a new one.`
}

const audiences = (aud: string | string[] | undefined) => (aud === undefined ? [] : typeof aud === 'string' ? [aud] : aud)

const TokenAnswer = Schema.Struct({
  refresh_token: Schema.String,
  id_token: Schema.String,
})

/**
 * The code exchange failed in a way that a new try can fix: no answer in time,
 * a lost or unreadable answer, or an outage at Apple. The code is still unused,
 * so the app may send it again (502).
 */
const exchangeUnavailable = (reason: string, detail?: object) => {
  console.error(`Sign in with Apple: the code exchange ${reason}`, detail ?? {})
  return new APIError('BAD_GATEWAY', { message: 'Apple did not answer the code exchange. Try again.' })
}

/** The claims of the code exchange's ID token. One that does not decode is an unreadable answer, as a broken body is. */
const decodedIdToken = (idToken: string) => {
  try {
    return decodeJwt(idToken)
  } catch (error) {
    throw exchangeUnavailable('got an ID token that does not decode', { error: error instanceof Error ? error.name : 'an error' })
  }
}

/** Exchanges an authorization code of the iPhone app at Apple, as the app's own client. */
async function exchangeAppCode(data: { settings: AppleSettings; code: string; now: Date }) {
  const clientId = data.settings.bundleId
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: await appleClientSecret({ settings: data.settings, clientId, now: data.now }),
    code: data.code,
    grant_type: 'authorization_code',
  })
  let response: Response
  let text: string
  try {
    response = await fetch(APPLE_TOKEN_URL, { method: 'POST', body, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(APPLE_TIMEOUT_MS) })
    text = await response.text()
  } catch (error) {
    throw exchangeUnavailable('got no answer from Apple', { error: error instanceof Error ? error.name : 'an error' })
  }
  // Apple's error body names only the reason, such as invalid_grant for a used or old code.
  if (response.status >= 500) throw exchangeUnavailable('met an outage at Apple', { status: response.status, body: text })
  if (!response.ok) {
    console.error('Sign in with Apple: Apple refused the code', { status: response.status, body: text })
    throw new APIError('BAD_REQUEST', { message: 'Apple refused the authorization code. Sign in with Apple again.' })
  }
  const answer = Schema.decodeUnknownOption(Schema.fromJsonString(TokenAnswer))(text)
  if (Option.isNone(answer)) throw exchangeUnavailable('got an answer without tokens')
  return answer.value
}

/** The event in a notification's `events` claim. Apple has sent it as a JSON string and as an object. Its time is in milliseconds. */
const NotificationEvent = Schema.Struct({ type: Schema.String, sub: Schema.String, event_time: Schema.optional(Schema.Number) })
const eventOf = (events: unknown) => {
  if (typeof events !== 'string') return Schema.decodeUnknownOption(NotificationEvent)(events)
  try {
    return Schema.decodeUnknownOption(NotificationEvent)(JSON.parse(events))
  } catch {
    return Option.none()
  }
}

/**
 * What each notification does. Revoked consent and a deleted Apple Account
 * end the Apple sign-in. The email events change nothing: AgentSplit sends
 * no mail, and a verified email must stay verified (session.ts). Apple's
 * documents name the deletion both account-delete and account-deleted.
 */
const EVENT_ACTIONS: Readonly<Record<string, 'unlink' | 'log'>> = {
  'consent-revoked': 'unlink',
  'account-delete': 'unlink',
  'account-deleted': 'unlink',
  'email-disabled': 'log',
  'email-enabled': 'log',
}

/**
 * Removes the Apple sign-in `sub` that existed at the event's time `at`. A
 * sign-in made after the event is a new consent, so an old or replayed event
 * never removes it. When the account has no other sign-in left, its sessions
 * end too; a person who also signs in with Google stays signed in. One
 * statement, so a concurrent sign-in sees both or neither.
 */
async function unlinkApple(db: Db, data: { sub: string; at: Date }) {
  const result = await db.execute<{ user_id: string; sessions: number }>(sql`
    WITH gone AS (
      DELETE FROM account WHERE provider_id = ${PROVIDER} AND account_id = ${data.sub} AND created_at <= ${data.at} RETURNING id, user_id
    ), ended AS (
      DELETE FROM session s USING gone
      WHERE s.user_id = gone.user_id
        AND NOT EXISTS (SELECT 1 FROM account a WHERE a.user_id = gone.user_id AND a.id NOT IN (SELECT id FROM gone))
      RETURNING s.id
    )
    SELECT gone.user_id, (SELECT count(*)::int FROM ended) AS sessions FROM gone
  `)
  return result.rows[0] ?? null
}

/**
 * What a deletion leaves for Apple, read before the account rows go
 * (deleteAccount): no Apple sign-in, or the stored refresh tokens of its Apple
 * sign-ins, each with the client its row recorded, and the count of those
 * without a token. A sign-in without a token (the app's code exchange never
 * reached the server) cannot be revoked.
 */
export type ApplePending =
  | { readonly signIn: false }
  | {
      readonly signIn: true
      readonly refreshTokens: readonly { readonly token: string; readonly client: string | null }[]
      readonly withoutToken: number
    }

/** What revocation answers for a deleted account; the deletion has committed before it runs. */
export type RevokeApple = (pending: ApplePending) => Promise<AppleRevocation>

/** Apple's answer to one revoke request: its HTTP status, or the name of the error when none came. */
type RevokeAnswer = number | string

/** Statuses that ask for a later try: a request timeout (408) and too many requests (429). */
const TRY_LATER = [408, 429]
/** No answer, an outage, or a request to try later: Apple may still hold the token. */
const unsettled = (answer: RevokeAnswer) => typeof answer === 'string' || answer >= 500 || TRY_LATER.includes(answer)

/**
 * True when Apple revoked a token. A token with a known client went to that
 * client only, and its 200 counts. A token from before the client was recorded
 * went to both. Apple can answer 200 for a token that the client does not own
 * (RFC 7009), so a 200 counts only when no request was left unsettled.
 */
const tokenRevoked = (answers: readonly RevokeAnswer[]) => answers.includes(200) && !answers.some(unsettled)

/**
 * The one revocation of a deleted account's Apple sign-in (TN3194), for every
 * path that deletes an account. It never throws. Each failure is logged, and the
 * answer is `manual`: the person must stop the sign-in in their Apple Account
 * settings, and the caller says how.
 */
export const appleRevoker =
  (apple: { readonly settings: AppleSettings; readonly secret: string } | undefined): RevokeApple =>
  async (pending) => {
    if (!pending.signIn) return 'none'
    if (pending.withoutToken > 0)
      console.error(`Sign in with Apple: a deleted account had ${pending.withoutToken} Apple sign-in(s) without a refresh token, which cannot be revoked`)
    if (!apple) {
      console.error('Sign in with Apple: a deleted account had an Apple sign-in, and the Apple settings are unset, so nothing was revoked')
      return 'manual'
    }
    const { settings, secret } = apple
    const now = new Date()
    const clientIds: Record<AppleTokenClient, string> = { web: settings.servicesId, app: settings.bundleId }
    const revokeAt = async (clientId: string, token: string): Promise<RevokeAnswer> => {
      try {
        const body = new URLSearchParams({ client_id: clientId, client_secret: await appleClientSecret({ settings, clientId, now }), token, token_type_hint: 'refresh_token' })
        const response = await fetch(APPLE_REVOKE_URL, { method: 'POST', body, signal: AbortSignal.timeout(APPLE_TIMEOUT_MS) })
        // Only the status counts. Cancelling the unread body frees the connection.
        await response.body?.cancel().catch(() => undefined)
        return response.status
      } catch (error) {
        return error instanceof Error ? error.name : 'an error'
      }
    }
    let revoked = 0
    for (const stored of pending.refreshTokens) {
      const opened = await openToken({ secret, stored: stored.token })
      if (opened.state === 'unreadable') {
        console.error('Sign in with Apple: a stored refresh token does not decrypt with BETTER_AUTH_SECRET, so it was not revoked')
        continue
      }
      const targets = knownClient(stored.client) ? [clientIds[stored.client]] : [settings.servicesId, settings.bundleId]
      const answers: RevokeAnswer[] = []
      for (const clientId of targets) answers.push(await revokeAt(clientId, opened.token))
      if (tokenRevoked(answers)) revoked++
      else console.error(`Sign in with Apple: Apple did not confirm a revocation: it answered ${answers.join(' and ')}`)
    }
    // Every token is tried, but one Apple sign-in left unrevoked means the person must stop it.
    return revoked === pending.refreshTokens.length && pending.withoutToken === 0 ? 'revoked' : 'manual'
  }

/**
 * The client column of an account row that Better Auth writes with a refresh
 * token. A token from the web callback (/callback/apple) belongs to the
 * Services ID. Better Auth also writes one in other routes, such as
 * /link-social with an ID token, where the client is unknown: the column is
 * then cleared, so deletion revokes at both clients. A write without a refresh
 * token leaves the column as it is. The app's code exchange records its own.
 */
export const appleTokenClientOf = (data: {
  refreshToken: string | null | undefined
  callbackProvider: string | undefined
}): { appleTokenClient?: AppleTokenClient | null } =>
  data.refreshToken ? { appleTokenClient: data.callbackProvider === PROVIDER ? 'web' : null } : {}

const sha256Hex = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex')

/**
 * Refuses an Apple ID token that comes without the raw nonce of the device
 * that asked Apple for it. Better Auth checks a nonce only when one is sent,
 * and accepts the claim itself as well as its SHA-256, so a copied token,
 * such as one from the web flow's form POST or one kept after a sign-out,
 * would sign in. The app gives Apple the SHA-256 of a random nonce and sends
 * the raw one here. The claim is only decoded: Better Auth checks the
 * signature afterwards. Google's ID token carries the raw nonce, so only a
 * nonce that the server issues could do the same for Google.
 */
export async function checkAppleIdTokenNonce(body: unknown) {
  // Only the provider and the presence of an ID token decide whether the check applies.
  // Any other shape of that ID token is refused here, never left to the validation after it.
  if (typeof body !== 'object' || body === null || !('provider' in body) || body.provider !== PROVIDER || !('idToken' in body)) return
  const refused = new APIError('UNAUTHORIZED', { message: 'Invalid token', code: 'INVALID_TOKEN' })
  const idToken: unknown = body.idToken
  if (typeof idToken !== 'object' || idToken === null) throw refused
  const token: unknown = 'token' in idToken ? idToken.token : undefined
  const nonce: unknown = 'nonce' in idToken ? idToken.nonce : undefined
  if (typeof token !== 'string' || typeof nonce !== 'string' || nonce === '') throw refused
  let claim: unknown
  try {
    claim = decodeJwt(token)['nonce']
  } catch {
    throw refused
  }
  if (typeof claim !== 'string' || claim !== (await sha256Hex(nonce))) throw refused
}

/** How old a notification may be (its iat). */
const NOTIFICATION_MAX_AGE = '48h'

const CodeBody = Schema.toStandardSchemaV1(Schema.Struct({ code: Schema.NonEmptyString }))
const NotificationBody = Schema.toStandardSchemaV1(Schema.Struct({ payload: Schema.NonEmptyString }))

/** The two Apple routes under /api/auth. */
export function applePlugin(data: { apple: AppleSignIn; db: Db; secret: string }) {
  const { settings } = data.apple
  return {
    id: 'agentsplit-apple',
    endpoints: {
      /**
       * The iPhone app sends its authorization code after it signs in with
       * the ID token. The refresh token from the exchange, encrypted
       * (stored-tokens.ts), lets deletion revoke the sign-in. The code must
       * belong to the caller's own Apple sign-in.
       */
      appleAuthorizationCode: createAuthEndpoint(
        '/apple/authorization-code',
        { method: 'POST', body: CodeBody, use: [sessionMiddleware] },
        async (ctx) => {
          const userId = ctx.context.session.user.id
          const linked = await data.db
            .select({ id: account.id, accountId: account.accountId })
            .from(account)
            .where(and(eq(account.userId, userId), eq(account.providerId, PROVIDER)))
          if (linked.length === 0) throw new APIError('BAD_REQUEST', { message: 'This account has no Apple sign-in' })
          const tokens = await exchangeAppCode({ settings, code: ctx.body.code, now: new Date() })
          // The answer came straight from Apple over TLS to this client, so its claims need no signature check.
          const claims = decodedIdToken(tokens.id_token)
          const row = linked.find((one) => one.accountId === claims.sub)
          if (claims.iss !== APPLE_ISSUER || !audiences(claims.aud).includes(settings.bundleId) || !row)
            throw new APIError('FORBIDDEN', { message: 'This code belongs to another Apple sign-in' })
          await data.db
            .update(account)
            .set({ refreshToken: await sealToken({ secret: data.secret, token: tokens.refresh_token }), appleTokenClient: 'app', updatedAt: new Date() })
            .where(eq(account.id, row.id))
          return ctx.json({ stored: true })
        },
      ),
      /**
       * Apple's server-to-server notifications. Their audience is the client of
       * the sign-in: the bundle ID for the app, the Services ID for the web.
       */
      appleNotifications: createAuthEndpoint('/apple/notifications', { method: 'POST', body: NotificationBody }, async (ctx) => {
        let claims: JWTPayload
        try {
          const verified = await jwtVerify(ctx.body.payload, (header) => getApplePublicKey(header.kid ?? ''), {
            issuer: APPLE_ISSUER,
            audience: [settings.bundleId, settings.servicesId],
            algorithms: ['RS256'],
            // Apple's notification has no exp, so a captured one would work for ever. Its iat bounds it:
            // Apple retries a failed delivery for a while, and 48 hours covers that.
            requiredClaims: ['iat'],
            maxTokenAge: NOTIFICATION_MAX_AGE,
          })
          claims = verified.payload
        } catch (error) {
          console.error('Sign in with Apple: a notification failed its check', error)
          throw new APIError('BAD_REQUEST', { message: 'Invalid notification' })
        }
        const event = eventOf(claims['events'])
        if (Option.isNone(event)) throw new APIError('BAD_REQUEST', { message: 'Invalid notification event' })
        const { type, sub } = event.value
        const action = EVENT_ACTIONS[type]
        if (action === 'unlink') {
          // jwtVerify required iat. Apple's event_time is in milliseconds, iat in seconds.
          const at = new Date(event.value.event_time ?? (claims.iat ?? 0) * 1000)
          const removed = await unlinkApple(data.db, { sub, at })
          console.log('Sign in with Apple: notification', { type, unlinked: removed !== null, sessionsEnded: removed?.sessions ?? 0 })
        } else console.log('Sign in with Apple: notification', { type, known: action === 'log' })
        return ctx.json({ received: true })
      }),
    },
  } satisfies BetterAuthPlugin
}
