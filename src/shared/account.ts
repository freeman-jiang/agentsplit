// Pure account rules shared by the client and the server. No Effect import here:
// the client bundle must stay free of the Effect runtime (docs/BUILDING.md).
import { invitationTokenOfPath } from './paths'
import type { AppleRevocation, SignInProvider } from './vocabulary'

export const OAUTH_READ_SCOPE = 'agentsplit:read'
export const OAUTH_WRITE_SCOPE = 'agentsplit:write'
export const OAUTH_SCOPES = ['openid', 'profile', 'email', 'offline_access', OAUTH_READ_SCOPE, OAUTH_WRITE_SCOPE] as const
export type OAuthScope = (typeof OAUTH_SCOPES)[number]

/** Where a browser keeps the time of its last session refresh (refreshSession in src/client/queries/session.ts). */
export const SESSION_REFRESH_KEY = 'agentsplit.session-refreshed-at'

export const isInvitationPath = (path: string) => invitationTokenOfPath(path) !== null

/**
 * A path on this origin, normalized, or null. It refuses protocol-relative,
 * backslash, and dot-segment forms such as `//evil.example`, `/\evil.example`,
 * and `/.//evil.example`, which browsers resolve to another host.
 */
function sameOriginPath(value: string | null | undefined): string | null {
  if (!value || value.length > 2048 || !value.startsWith('/') || value.startsWith('//')) return null
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null
  const base = 'https://agentsplit.invalid'
  let url: URL
  try {
    url = new URL(value, base)
  } catch {
    return null
  }
  if (url.origin !== base || !url.pathname.startsWith('/') || url.pathname.startsWith('//')) return null
  const normalized = url.pathname + url.search + url.hash
  return normalized.startsWith('//') ? null : normalized
}

/** Whether a path, with or without a query or a fragment, is `page` or below it: /sign-in-trip is not /sign-in. */
export const isWithinPage = (data: { path: string; page: string }) => `${data.path.split(/[?#]/, 1)[0] ?? ''}/`.startsWith(`${data.page}/`)

/** The page to open after sign-in: a same-origin path other than the sign-in page itself, or null. */
export function safeNextPath(value: string | null | undefined): string | null {
  const path = sameOriginPath(value)
  return path === null || isWithinPage({ path, page: '/sign-in' }) ? null : path
}

/** A sign-in callback: a same-origin path, or an absolute URL on `baseUrl`'s origin. */
export function isSafeCallback(value: unknown, baseUrl: string): boolean {
  if (typeof value !== 'string') return false
  if (value.startsWith('/')) return sameOriginPath(value) !== null
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return false
  try {
    return new URL(value).origin === new URL(baseUrl).origin
  } catch {
    return false
  }
}

/** The name that every view shows for a deleted account. */
export const DELETED_PERSON = 'Deleted person'

/**
 * The email that a deleted account keeps in place of its own. The `.invalid`
 * domain can never belong to a Google account, so no sign-in or invitation
 * matches it, and the address frees the real one for a new account.
 */
export const deletedAccountEmail = (userId: string) => `deleted-${userId}@agentsplit.invalid`

/**
 * What a person does when AgentSplit could not revoke their Sign in with Apple
 * at deletion (TN3194): Apple keeps the sign-in until they stop it. The steps
 * follow Apple's support article 102571.
 */
export const APPLE_MANUAL_REVOKE =
  'Apple did not confirm that it stopped Sign in with Apple for AgentSplit. To stop it on an iPhone, open Settings, tap your name, tap Sign in with Apple, choose AgentSplit, tap Delete and confirm. On the web, sign in at account.apple.com, open Sign-In & Security, then Sign in with Apple.'

/** What to show after a deletion: the steps to stop Sign in with Apple when Apple did not confirm it, otherwise nothing. */
export const appleRevokeNotice = (appleSignIn: AppleRevocation | undefined): string | null =>
  appleSignIn === 'manual' ? APPLE_MANUAL_REVOKE : null

/** The sign-in providers of the reference data. A server from before the field, or no answer yet, means Google only. */
export const signInProvidersOf = (reference: { readonly signInProviders?: readonly SignInProvider[] } | undefined): readonly SignInProvider[] =>
  reference?.signInProviders ?? ['google']
