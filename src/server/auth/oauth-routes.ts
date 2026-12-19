// The current app's wrapper around OAuth routes of Better Auth
// (src/app/api/auth/[...all]/route.ts). It ties each revocation to the agent
// connection (oauth-connections.ts), which every MCP request checks:
// - RFC 7009 revoke of a refresh token tombstones its connection (P-MCP-137).
// - Deleting a consent revokes the user's connections for that client (P-MCP-138).
// - UserInfo applies the MCP endpoint's connection, consent and verified-user checks (P-MCP-139).
// - Rejected token requests log non-secret diagnostic metadata without altering the response.
// - Form-encoded token requests that omit `resource` default to the canonical MCP resource when
//   the authorization code or refresh token has no bound resource, preventing opaque access tokens.
import { and, eq } from 'drizzle-orm'
import { Result, Schema } from 'effect'
import * as authSchema from '../../../db/schema/auth'
import { AUTH_PATH } from '../../shared/paths'
import type { Db } from '../core/db'
import { sha256Base64url } from '../core/ids'
import { oauthRefusal } from './authenticate'
import { mcpResource } from './constants'
import { verifyOAuthRequest } from './oauth'
import { refreshTokenOf, revokeOAuthConnection, tombstoneRevokedRefresh } from './oauth-connections'
import { requestSession } from './session'

const ConsentId = Schema.Struct({ id: Schema.String })
const TOKEN_ROUTE_PATH = `${AUTH_PATH}/oauth2/token`
const MAX_TOKEN_LOG_BODY_BYTES = 16 * 1024
const CLIENT_ID_HOST_PATTERN = /^[a-z0-9.-]{1,120}$/

type TokenGrantType = 'authorization_code' | 'refresh_token' | 'client_credentials' | 'urn:ietf:params:oauth:grant-type:jwt-bearer' | 'other'
type TokenClientAuth = 'basic' | 'client_assertion' | 'client_secret_post' | 'none'
type OAuthTokenError =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'invalid_scope'
  | 'invalid_target'
  | 'access_denied'
  | 'server_error'
  | 'other'
type TokenErrorReason =
  | 'private_key_jwt_required'
  | 'client_auth_method_mismatch'
  | 'client_assertion_missing_pair'
  | 'client_assertion_type_unsupported'
  | 'client_assertion_alg_unsupported'
  | 'client_assertion_malformed'
  | 'client_assertion_signature_failed'
  | 'client_assertion_aud_mismatch'
  | 'client_assertion_exp_invalid'
  | 'client_assertion_jti_invalid'
  | 'client_jwks_failed'
  | 'client_not_found'
  | 'client_disabled'
  | 'client_secret_invalid'
  | 'grant_not_allowed'
  | 'unsupported_grant_type'
  | 'invalid_code'
  | 'client_id_mismatch'
  | 'redirect_uri_required'
  | 'redirect_uri_mismatch'
  | 'resource_not_authorized'
  | 'resource_not_configured'
  | 'client_not_linked_to_resource'
  | 'pkce_required'
  | 'pkce_failed'
  | 'invalid_scope'
  | 'session_expired'
  | 'connection_revoked'
  | 'unsupported_media_type'
  | 'rate_limited'
  | 'other'

const ALLOWED_GRANT_TYPES: Readonly<Record<string, TokenGrantType>> = {
  authorization_code: 'authorization_code',
  refresh_token: 'refresh_token',
  client_credentials: 'client_credentials',
  'urn:ietf:params:oauth:grant-type:jwt-bearer': 'urn:ietf:params:oauth:grant-type:jwt-bearer',
}

const ALLOWED_OAUTH_ERRORS: Readonly<Record<string, OAuthTokenError>> = {
  invalid_request: 'invalid_request',
  invalid_client: 'invalid_client',
  invalid_grant: 'invalid_grant',
  unauthorized_client: 'unauthorized_client',
  unsupported_grant_type: 'unsupported_grant_type',
  invalid_scope: 'invalid_scope',
  invalid_target: 'invalid_target',
  access_denied: 'access_denied',
  server_error: 'server_error',
}

// Ordered from most specific to broadest so overlapping phrases (such as PKCE messages naming
// client_secret, or interpolated grant_type values) map to the right fixed label.
const ERROR_REASON_MATCHERS: readonly (readonly [RegExp, TokenErrorReason])[] = [
  [/^unsupported grant_type\b/i, 'unsupported_grant_type'],
  [/not authorized to use grant type/i, 'grant_not_allowed'],
  [/must use client_assertion/i, 'private_key_jwt_required'],
  [/cannot use |not registered for private_key_jwt/i, 'client_auth_method_mismatch'],
  [/client_assertion and client_assertion_type/i, 'client_assertion_missing_pair'],
  [/unsupported client_assertion_type/i, 'client_assertion_type_unsupported'],
  [/unsupported assertion signing algorithm/i, 'client_assertion_alg_unsupported'],
  [/malformed client assertion|must contain sub or iss|does not match assertion/i, 'client_assertion_malformed'],
  [/signature verification failed/i, 'client_assertion_signature_failed'],
  [/aud does not match/i, 'client_assertion_aud_mismatch'],
  [/must include exp|assertion has expired|exp is too far|iat is too far/i, 'client_assertion_exp_invalid'],
  [/must include jti|jti has already been used/i, 'client_assertion_jti_invalid'],
  [/failed to fetch client jwks|no jwks configured|jwks_uri is not trusted|jwks_uri must|metadata resource transport/i, 'client_jwks_failed'],
  [/client not found|client no longer exists/i, 'client_not_found'],
  [/client is disabled/i, 'client_disabled'],
  [/pkce is required|code_verifier required|code_verifier or client_secret|pkce \(code_verifier\)/i, 'pkce_required'],
  [/code verification failed|pkce was not used/i, 'pkce_failed'],
  [/client secret|client_secret/i, 'client_secret_invalid'],
  [/invalid code|malformed verification/i, 'invalid_code'],
  [/invalid client_id/i, 'client_id_mismatch'],
  [/redirect_uri is required/i, 'redirect_uri_required'],
  [/redirect_uri mismatch/i, 'redirect_uri_mismatch'],
  [/requested resource not authorized/i, 'resource_not_authorized'],
  [/is not linked to resource/i, 'client_not_linked_to_resource'],
  [/is not configured|is disabled/i, 'resource_not_configured'],
  [/scope|allowed for resource/i, 'invalid_scope'],
  [/session no longer exists|session not found|missing user|user not found/i, 'session_expired'],
  [/connection revoked|consent is no longer active|verified account grant/i, 'connection_revoked'],
]

type TokenBodyFields = {
  readonly grantType: string | null
  readonly clientId: string | null
  readonly hasClientAssertion: boolean
  readonly hasClientSecret: boolean
  readonly hasCodeVerifier: boolean
  readonly hasResource: boolean
  readonly hasRedirectUri: boolean
}

type TokenRequestMeta = {
  readonly grantType: TokenGrantType | null
  readonly clientAuth: TokenClientAuth
  readonly hasClientId: boolean
  readonly hasCodeVerifier: boolean
  readonly hasResource: boolean
  readonly hasRedirectUri: boolean
  readonly clientIdHost: string | null
}

const EMPTY_TOKEN_FIELDS: TokenBodyFields = {
  grantType: null,
  clientId: null,
  hasClientAssertion: false,
  hasClientSecret: false,
  hasCodeVerifier: false,
  hasResource: false,
  hasRedirectUri: false,
}

/** Reads up to `maxBytes` from a stream as UTF-8, or returns null when the stream exceeds the cap. */
async function readBoundedText(data: { body: ReadableStream<Uint8Array> | null; maxBytes: number }): Promise<string | null> {
  if (!data.body) return ''
  const reader = data.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let exceeded = false
  try {
    while (true) {
      const step = await reader.read()
      if (step.done) break
      total += step.value.byteLength
      if (total > data.maxBytes) {
        exceeded = true
        break
      }
      chunks.push(step.value)
    }
  } finally {
    reader.releaseLock()
  }
  if (exceeded) {
    // Do not await cancel on a cloned tee branch: WHATWG Streams resolves cancel only after both branches close.
    void data.body.cancel().catch(() => undefined)
    return null
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

/** Clones a request or response and reads its body text safely within the diagnostic byte cap. */
async function cloneBodyText(source: Request | Response): Promise<string | null> {
  const lengthHeader = source.headers.get('content-length')
  if (lengthHeader !== null) {
    const length = Number(lengthHeader)
    if (Number.isFinite(length) && length > MAX_TOKEN_LOG_BODY_BYTES) return null
  }
  try {
    const cloned = source.clone()
    return await readBoundedText({ body: cloned.body, maxBytes: MAX_TOKEN_LOG_BODY_BYTES })
  } catch {
    return null
  }
}

// Untyped JSON boundary values are narrowed field by field before use.
function asJsonObject(value: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Readonly<Record<string, unknown>>
}

/** Parses a JSON object body safely; returns null for malformed JSON or non-object values. */
function parseJsonObject(text: string): Readonly<Record<string, unknown>> | null {
  try {
    return asJsonObject(JSON.parse(text))
  } catch {
    return null
  }
}

// Boundary values from JSON payloads are narrowed individually before use.
const nonEmptyString = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null)

const mediaTypeOf = (contentType: string) => contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''

// Boundary values from Better Auth's verification JSON are narrowed before inspecting resources.
function hasBoundResource(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.some((item) => typeof item === 'string' && item.trim().length > 0)
  return false
}

function singleNonEmptyParam(data: { params: URLSearchParams; key: string }): string | null {
  const values = data.params.getAll(data.key)
  const value = values.length === 1 ? values[0] : undefined
  return value && value.length > 0 ? value : null
}

function parseFormTokenFields(text: string): TokenBodyFields {
  const params = new URLSearchParams(text)
  const first = (key: string) => params.getAll(key).find((value) => value.length > 0) ?? null
  const hasAny = (key: string) => params.getAll(key).some((value) => value.length > 0)
  return {
    grantType: first('grant_type'),
    clientId: first('client_id'),
    hasClientAssertion: hasAny('client_assertion') || hasAny('client_assertion_type'),
    hasClientSecret: hasAny('client_secret'),
    hasCodeVerifier: hasAny('code_verifier'),
    hasResource: hasAny('resource'),
    hasRedirectUri: hasAny('redirect_uri'),
  }
}

function parseTokenBodyFields(data: { contentType: string; text: string }): TokenBodyFields {
  if (data.text.length === 0) return EMPTY_TOKEN_FIELDS
  const mediaType = mediaTypeOf(data.contentType)
  if (mediaType === 'application/x-www-form-urlencoded' || mediaType === '') return parseFormTokenFields(data.text)
  return EMPTY_TOKEN_FIELDS
}

function safeGrantType(value: string | null): TokenGrantType | null {
  if (value === null) return null
  return Object.hasOwn(ALLOWED_GRANT_TYPES, value) ? (ALLOWED_GRANT_TYPES[value] ?? 'other') : 'other'
}

function safeOAuthError(value: string | null): OAuthTokenError | null {
  if (value === null) return null
  return Object.hasOwn(ALLOWED_OAUTH_ERRORS, value) ? (ALLOWED_OAUTH_ERRORS[value] ?? 'other') : 'other'
}

/** Maps a rejected token status and error_description to a fixed compile-time label, never raw text. */
function classifyTokenErrorReason(data: { status: number; description: string | null }): TokenErrorReason | null {
  if (data.status === 415) return 'unsupported_media_type'
  if (data.status === 429) return 'rate_limited'
  if (data.description === null) return null
  for (const [pattern, reason] of ERROR_REASON_MATCHERS) if (pattern.test(data.description)) return reason
  return 'other'
}

/** Keeps only the lowercase hostname of an https:// CIMD client_id, never pathname, userinfo, query or fragment. */
function safeClientIdHost(clientId: string | null): string | null {
  if (!clientId) return null
  try {
    const url = new URL(clientId)
    if (url.protocol !== 'https:') return null
    const host = url.hostname.toLowerCase()
    return CLIENT_ID_HOST_PATTERN.test(host) ? host : null
  } catch {
    return null
  }
}

function clientAuthOf(data: { request: Request; fields: TokenBodyFields }): TokenClientAuth {
  const authorization = data.request.headers.get('authorization')
  if (authorization !== null && /^basic(?:\s|$)/i.test(authorization.trim())) return 'basic'
  if (data.fields.hasClientAssertion) return 'client_assertion'
  if (data.fields.hasClientSecret) return 'client_secret_post'
  return 'none'
}

/** Extracts non-secret diagnostic metadata from a POST /oauth2/token request before Better Auth consumes it. */
function tokenRequestMeta(data: { request: Request; text: string | null }): TokenRequestMeta {
  const fields = data.text === null ? EMPTY_TOKEN_FIELDS : parseTokenBodyFields({ contentType: data.request.headers.get('content-type') ?? '', text: data.text })
  return {
    grantType: safeGrantType(fields.grantType),
    clientAuth: clientAuthOf({ request: data.request, fields }),
    hasClientId: fields.clientId !== null,
    hasCodeVerifier: fields.hasCodeVerifier,
    hasResource: fields.hasResource,
    hasRedirectUri: fields.hasRedirectUri,
    clientIdHost: safeClientIdHost(fields.clientId),
  }
}

/**
 * True when an authorization code or refresh token has no bound RFC 8707 resource,
 * so Better Auth would mint an opaque access token instead of a signed JWT.
 */
async function needsDefaultMcpResource(data: { db: Db; params: URLSearchParams }): Promise<boolean> {
  const grantType = singleNonEmptyParam({ params: data.params, key: 'grant_type' })
  if (grantType === 'authorization_code') {
    const code = singleNonEmptyParam({ params: data.params, key: 'code' })
    if (!code) return false
    const [row] = await data.db
      .select({ value: authSchema.verification.value, expiresAt: authSchema.verification.expiresAt })
      .from(authSchema.verification)
      .where(eq(authSchema.verification.identifier, sha256Base64url(code)))
      .limit(1)
    if (!row || row.expiresAt.getTime() < Date.now()) return false
    const parsed = parseJsonObject(row.value)
    if (!parsed || parsed['type'] !== 'authorization_code') return false
    const query = asJsonObject(parsed['query'])
    if (!query) return false
    return !hasBoundResource(parsed['resource']) && !hasBoundResource(query['resource'])
  }
  if (grantType === 'refresh_token') {
    const refreshToken = singleNonEmptyParam({ params: data.params, key: 'refresh_token' })
    if (!refreshToken) return false
    const [row] = await data.db
      .select({ resources: authSchema.oauthRefreshToken.resources })
      .from(authSchema.oauthRefreshToken)
      .where(eq(authSchema.oauthRefreshToken.token, sha256Base64url(refreshToken)))
      .limit(1)
    return Boolean(row && (!row.resources || row.resources.length === 0))
  }
  return false
}

/**
 * Supplies the canonical MCP resource when a form-encoded token request omits `resource`
 * and the underlying authorization code or refresh token has no bound resource either.
 */
async function withDefaultMcpResource(data: { db: Db; request: Request; bodyText: string | null; baseUrl: string }): Promise<Request> {
  if (data.bodyText === null || data.bodyText.length === 0) return data.request
  if (mediaTypeOf(data.request.headers.get('content-type') ?? '') !== 'application/x-www-form-urlencoded') return data.request
  const params = new URLSearchParams(data.bodyText)
  // Explicit empty resource= is malformed; leave it untouched so Better Auth rejects it.
  if (params.has('resource')) return data.request
  if (!(await needsDefaultMcpResource({ db: data.db, params }))) return data.request
  params.set('resource', mcpResource(data.baseUrl))
  const headers = new Headers(data.request.headers)
  headers.delete('content-length')
  return new Request(data.request.url, { method: data.request.method, headers, body: params.toString() })
}

/** Maps a rejected token response to allowlisted RFC 6749 error and reason labels without altering the response. */
async function tokenErrorDetails(response: Response): Promise<{ readonly error: OAuthTokenError | null; readonly errorReason: TokenErrorReason | null }> {
  const text = await cloneBodyText(response)
  const object = text === null ? null : parseJsonObject(text)
  const rawError = object && Object.hasOwn(object, 'error') ? nonEmptyString(object['error']) : null
  const rawDescription = object && Object.hasOwn(object, 'error_description') ? nonEmptyString(object['error_description']) : null
  return {
    error: safeOAuthError(rawError),
    errorReason: classifyTokenErrorReason({ status: response.status, description: rawDescription }),
  }
}

/** The user and client of the caller's own consent that a delete-consent request names, before Better Auth deletes it. */
async function consentOwner(db: Db, data: { request: Request; secret: string; baseUrl: string }) {
  const body: unknown = await data.request
    .clone()
    .json()
    .catch(() => null)
  const input = Schema.decodeUnknownResult(ConsentId)(body)
  if (Result.isFailure(input)) return null
  const principal = await requestSession(db, data)
  if (!principal) return null
  const [consent] = await db
    .select({ clientId: authSchema.oauthConsent.clientId })
    .from(authSchema.oauthConsent)
    .where(and(eq(authSchema.oauthConsent.id, input.success.id), eq(authSchema.oauthConsent.userId, principal.userId)))
  return consent ? { userId: principal.userId, clientId: consent.clientId } : null
}

/**
 * Sends one /api/auth/* request to Better Auth (`handle`), with the extra
 * checks before and the revocations after. Only a successful answer of Better
 * Auth revokes anything, and only an active-to-revoked change of a refresh
 * token tombstones its connection.
 */
export async function handleAuthRoute(data: {
  db: Db
  request: Request
  baseUrl: string
  secret: string
  handle: (request: Request) => Promise<Response>
}): Promise<Response> {
  const { db, request } = data
  const path = new URL(request.url).pathname
  if (path.endsWith('/oauth2/userinfo')) {
    // Better Auth's UserInfo checks the DPoP proof itself; a second check here would see the same proof as a replay.
    const result = await verifyOAuthRequest(db, { request, baseUrl: data.baseUrl, dpop: false })
    if (result.kind !== 'ok') return oauthRefusal({ result, baseUrl: data.baseUrl })
  }
  const isTokenPost = request.method === 'POST' && path === TOKEN_ROUTE_PATH
  const tokenBodyText = isTokenPost ? await cloneBodyText(request) : null
  // Compute diagnostic metadata from the original request so hasResource reflects what the caller sent.
  const tokenMeta = isTokenPost ? tokenRequestMeta({ request, text: tokenBodyText }) : null
  const handledRequest = isTokenPost ? await withDefaultMcpResource({ db, request, bodyText: tokenBodyText, baseUrl: data.baseUrl }) : request
  const owner = request.method === 'POST' && path.endsWith('/oauth2/delete-consent') ? await consentOwner(db, { request, secret: data.secret, baseUrl: data.baseUrl }) : null
  const refresh = request.method === 'POST' && path.endsWith('/oauth2/revoke') ? await refreshTokenOf(db, request) : null
  const response = await data.handle(handledRequest)
  if (!response.ok) {
    if (tokenMeta) {
      const { error, errorReason } = await tokenErrorDetails(response)
      console.warn('OAuth token request rejected', { status: response.status, error, errorReason, ...tokenMeta })
    }
    return response
  }
  if (owner) await revokeOAuthConnection(db, owner)
  if (refresh) await tombstoneRevokedRefresh(db, refresh)
  return response
}
