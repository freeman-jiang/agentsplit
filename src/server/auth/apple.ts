// Sign in with Apple: what Better Auth's Apple provider does not do. The
// provider itself signs people in (auth.ts). This module adds the client
// secrets, the native app's code exchange, Apple's server-to-server
// notifications and token revocation (TN3194). AUTH.md ("Sign in with Apple")
// describes them.
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api'
import { getApplePublicKey } from 'better-auth/social-providers'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { Option, Schema } from 'effect'
import { decodeJwt, importPKCS8, jwtVerify, SignJWT } from 'jose'
import { account } from '../../../db/schema/auth'
import type { AppleSettings } from '../core/config'
import type { Db } from '../core/db'

export const APPLE_ISSUER = 'https://appleid.apple.com'
/** Apple's endpoints. Tests stub them. */
export const APPLE_TOKEN_URL = `${APPLE_ISSUER}/auth/token`
export const APPLE_REVOKE_URL = `${APPLE_ISSUER}/auth/revoke`
const PROVIDER = 'apple'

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
  access_token: Schema.optional(Schema.String),
  refresh_token: Schema.String,
  id_token: Schema.String,
})

/** Exchanges an authorization code of the iPhone app at Apple, as the app's own client. */
async function exchangeAppCode(data: { settings: AppleSettings; code: string; now: Date }) {
  const clientId = data.settings.bundleId
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: await appleClientSecret({ settings: data.settings, clientId, now: data.now }),
    code: data.code,
    grant_type: 'authorization_code',
  })
  const response = await fetch(APPLE_TOKEN_URL, { method: 'POST', body, headers: { accept: 'application/json' } })
  if (!response.ok) {
    // Apple's error body names only the reason, such as invalid_grant for a used or old code.
    console.error('Sign in with Apple: the code exchange failed', { status: response.status, body: await response.text() })
    throw new APIError('BAD_REQUEST', { message: 'Apple refused the authorization code. Sign in with Apple again.' })
  }
  const answer = Schema.decodeUnknownOption(TokenAnswer)(await response.json())
  if (Option.isNone(answer)) throw new APIError('BAD_GATEWAY', { message: 'Apple answered the code exchange without tokens' })
  return answer.value
}

/** The event in a notification's `events` claim. Apple has sent it as a JSON string and as an object. */
const NotificationEvent = Schema.Struct({ type: Schema.String, sub: Schema.String })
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
 * Removes the Apple sign-in `sub`. When the account has no other sign-in
 * left, its sessions end too; a person who also signs in with Google stays
 * signed in. One statement, so a concurrent sign-in sees both or neither.
 */
async function unlinkApple(db: Db, sub: string) {
  const result = await db.execute<{ user_id: string; sessions: number }>(sql`
    WITH gone AS (
      DELETE FROM account WHERE provider_id = ${PROVIDER} AND account_id = ${sub} RETURNING id, user_id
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

/** The refresh tokens of `userId`'s Apple sign-ins, which deleteAccount revokes after its commit. */
export async function appleRefreshTokens(db: Db, userId: string): Promise<string[]> {
  const rows = await db
    .select({ token: account.refreshToken })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, PROVIDER), isNotNull(account.refreshToken)))
  return rows.flatMap((row) => (row.token ? [row.token] : []))
}

export type AppleTokenRevoker = (data: { refreshTokens: readonly string[] }) => Promise<void>

/**
 * Revokes refresh tokens at Apple. A token belongs to the web client or to
 * the app, and the row does not say which, so each token goes to both: Apple
 * refuses the other client. Throws when Apple accepted none for a token.
 */
export const appleTokenRevoker =
  (settings: AppleSettings): AppleTokenRevoker =>
  async ({ refreshTokens }) => {
    const now = new Date()
    for (const token of refreshTokens) {
      const statuses: number[] = []
      for (const clientId of [settings.servicesId, settings.bundleId]) {
        const body = new URLSearchParams({
          client_id: clientId,
          client_secret: await appleClientSecret({ settings, clientId, now }),
          token,
          token_type_hint: 'refresh_token',
        })
        statuses.push((await fetch(APPLE_REVOKE_URL, { method: 'POST', body })).status)
      }
      if (!statuses.includes(200)) throw new Error(`Apple revoked no token: it answered ${statuses.join(' and ')}`)
    }
  }

const CodeBody = Schema.toStandardSchemaV1(Schema.Struct({ code: Schema.NonEmptyString }))
const NotificationBody = Schema.toStandardSchemaV1(Schema.Struct({ payload: Schema.NonEmptyString }))

/** The two Apple routes under /api/auth. */
export function applePlugin(data: { apple: AppleSignIn; db: Db }) {
  const { settings } = data.apple
  return {
    id: 'agentsplit-apple',
    endpoints: {
      /**
       * The iPhone app sends its authorization code after it signs in with
       * the ID token. The tokens from the exchange let deleteAccount revoke
       * the sign-in. The code must belong to the caller's own Apple sign-in.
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
          const claims = decodeJwt(tokens.id_token)
          const row = linked.find((one) => one.accountId === claims.sub)
          if (claims.iss !== APPLE_ISSUER || !audiences(claims.aud).includes(settings.bundleId) || !row)
            throw new APIError('FORBIDDEN', { message: 'This code belongs to another Apple sign-in' })
          await data.db
            .update(account)
            .set({ refreshToken: tokens.refresh_token, accessToken: tokens.access_token ?? null, idToken: tokens.id_token, updatedAt: new Date() })
            .where(eq(account.id, row.id))
          return ctx.json({ stored: true })
        },
      ),
      /** Apple's server-to-server notifications, registered for the app's primary App ID, so their audience is the bundle ID. */
      appleNotifications: createAuthEndpoint('/apple/notifications', { method: 'POST', body: NotificationBody }, async (ctx) => {
        let claims: Record<string, unknown>
        try {
          const verified = await jwtVerify(ctx.body.payload, (header) => getApplePublicKey(header.kid ?? ''), {
            issuer: APPLE_ISSUER,
            audience: settings.bundleId,
            algorithms: ['RS256'],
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
          const removed = await unlinkApple(data.db, sub)
          console.log('Sign in with Apple: notification', { type, unlinked: removed !== null, sessionsEnded: removed?.sessions ?? 0 })
        } else console.log('Sign in with Apple: notification', { type, known: action === 'log' })
        return ctx.json({ received: true })
      }),
    },
  } satisfies BetterAuthPlugin
}
