import { fetchClientMetadataResource } from '@better-auth/cimd/node'
import { betterAuth } from 'better-auth'
import { createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-call'
import { eq, sql } from 'drizzle-orm'
import * as authSchema from '../../../db/schema/auth'
import { isSafeCallback } from '../../shared/account'
import { apiKeyLimitMessage, LIMITS } from '../../shared/limits'
import { bootstrapOwner } from './owner-bootstrap'
import type { AuthSettings } from '../core/config'
import type { Db } from '../core/db'
import { apiKeyCount } from './api-key'
import { APPLE_ISSUER, applePlugin, appleProviderOptions, appleTokenClientOf, checkAppleIdTokenNonce, type AppleSignIn } from './apple'
import { ACCOUNT_FIELDS, AUTH_RATE_LIMIT, authPlugins, DAY_SECONDS } from './auth-options'
import { accountLinking } from './linking'
import { connectionClaims } from './oauth-connections'
import { TOKEN_ENCRYPTION, withoutUnusedTokens } from './stored-tokens'

/** Refuses a new API key for an account that has LIMITS.apiKeys keys. The caller is the session, or the userId of a server call. */
async function checkApiKeyLimit(db: Db, userId: string) {
  const result = await db.execute<{ keys: number }>(sql`SELECT ${apiKeyCount(userId)} AS keys`)
  if ((result.rows[0]?.keys ?? 0) >= LIMITS.apiKeys) throw new APIError('FORBIDDEN', { message: apiKeyLimitMessage })
}

/**
 * Better Auth endpoints that AgentSplit does not use. Each would break a rule
 * about provider tokens: the token endpoints hand out the stored refresh token
 * in plain text, and unlinking removes an Apple sign-in without revoking it at
 * Apple. Nothing in the web or the iPhone app calls them.
 */
const REFUSED_PATHS = new Set(['/refresh-token', '/get-access-token', '/account-info', '/unlink-account'])

/** The paths where Better Auth takes a provider's ID token. */
const ID_TOKEN_PATHS = new Set(['/sign-in/social', '/link-social'])

/**
 * A new user needs a verified email. An unverified one would hold the address
 * and refuse its real owner later: linking needs a verified email on both
 * sides (linking.ts). The name is cut to the app's limit, because Apple's
 * first-time name comes from the client unsigned.
 */
const newUser = <User extends { readonly emailVerified: boolean; readonly name: string }>(user: User) => {
  if (!user.emailVerified) throw new APIError('FORBIDDEN', { message: 'Your email is not verified with this sign-in provider. Verify it there, then sign in again.' })
  return { ...user, name: user.name.trim().slice(0, LIMITS.nameMax) }
}

/** Every account row that Better Auth writes: no unused token (stored-tokens.ts), and the client of an Apple web token (apple.ts). */
const accountRow = <Row extends { readonly refreshToken?: string | null | undefined }>(row: Row, context: { readonly params?: Record<string, string | undefined> | undefined } | null) => ({
  ...withoutUnusedTokens(row),
  ...appleTokenClientOf({ refreshToken: row.refreshToken, callbackProvider: context?.params?.['id'] }),
})

/**
 * Better Auth with the app's plugins and hooks. The settings were checked at
 * start (config.ts). `appleSignIn` is Sign in with Apple as the server
 * started it from the Apple settings (apple.ts); without it there is no
 * Apple provider.
 */
export function createAuth(config: AuthSettings & { readonly db: Db; readonly appleSignIn?: AppleSignIn | null }) {
  const apple = config.appleSignIn ?? null
  return betterAuth({
    appName: 'AgentSplit',
    baseURL: config.baseUrl,
    secret: config.secret,
    database: drizzleAdapter(config.db, { provider: 'pg', schema: authSchema }),
    telemetry: { enabled: false },
    // Apple's web flow returns with a form POST from its own origin.
    trustedOrigins: [new URL(config.baseUrl).origin, ...(apple ? [APPLE_ISSUER] : [])],
    socialProviders: {
      // The web client comes first: it runs the browser sign-in. The iPhone app signs in with an ID token for its own client.
      google: {
        clientId: config.googleIosClientId ? [config.googleClientId, config.googleIosClientId] : config.googleClientId,
        clientSecret: config.googleClientSecret,
        scope: ['openid', 'email', 'profile'],
      },
      ...(apple ? { apple: appleProviderOptions(apple) } : {}),
    },
    account: { accountLinking: accountLinking({ apple: apple !== null }), additionalFields: ACCOUNT_FIELDS, ...TOKEN_ENCRYPTION },
    session: { expiresIn: LIMITS.sessionDays * DAY_SECONDS, updateAge: DAY_SECONDS, cookieCache: { enabled: false } },
    rateLimit: AUTH_RATE_LIMIT,
    hooks: {
      // Better Auth accepts relative callbacks such as /\evil.example, which
      // browsers resolve to another host. Only same-origin targets pass here.
      before: createAuthMiddleware(async (ctx) => {
        const body: unknown = ctx.body
        if (REFUSED_PATHS.has(ctx.path)) throw new APIError('NOT_FOUND', { message: 'Not found' })
        if (apple && ID_TOKEN_PATHS.has(ctx.path)) await checkAppleIdTokenNonce(body)
        if (ctx.path === '/api-key/create') {
          const session = await getSessionFromCtx(ctx)
          const bodyUser = typeof body === 'object' && body !== null && 'userId' in body && typeof body.userId === 'string' ? body.userId : null
          const userId = session?.user.id ?? bodyUser
          if (userId) await checkApiKeyLimit(config.db, userId)
        }
        if (typeof body !== 'object' || body === null) return
        for (const field of ['callbackURL', 'errorCallbackURL', 'newUserCallbackURL']) {
          const value: unknown = (body as Record<string, unknown>)[field]
          if (value !== undefined && !isSafeCallback(value, config.baseUrl))
            throw new APIError('FORBIDDEN', { message: `Invalid ${field}` })
        }
      }),
    },
    databaseHooks: {
      user: { create: { before: async (user) => ({ data: newUser(user) }) } },
      account: {
        create: { before: async (row, context) => ({ data: accountRow(row, context) }) },
        update: { before: async (row, context) => ({ data: accountRow(row, context) }) },
      },
      session: {
        create: {
          // Runs once per sign-in, never on a session lookup. A failure is logged
          // and does not block sign-in; the next sign-in tries again.
          after: async (created) => {
            if (!config.bootstrapEmail) return
            try {
              const [owner] = await config.db
                .select({ id: authSchema.user.id, email: authSchema.user.email, emailVerified: authSchema.user.emailVerified })
                .from(authSchema.user)
                .where(eq(authSchema.user.id, created.userId))
              if (owner) await bootstrapOwner(config.db, { user: owner, bootstrapEmail: config.bootstrapEmail })
            } catch (error) {
              console.error('Owner bootstrap failed', error)
            }
          },
        },
      },
    },
    plugins: [
      ...authPlugins({
        baseUrl: config.baseUrl,
        // A container can reach the private networks around it (the database, the bucket), so the CIMD
        // metadata fetch uses Better Auth's Node fetcher: every DNS answer must be a public address, and
        // the connection is pinned to it, as in the current app. The plugin refuses redirects and any
        // status but 200, and limits the time (5 s) and the size (5 KiB).
        fetchClientMetadataResource,
        extensions: [connectionClaims(config.db)],
      }),
      // Tuples, so auth.api keeps the endpoint types of the other plugins.
      ...(apple ? ([applePlugin({ apple, db: config.db, secret: config.secret })] as const) : ([] as const)),
    ],
  })
}

export type Auth = ReturnType<typeof createAuth>
