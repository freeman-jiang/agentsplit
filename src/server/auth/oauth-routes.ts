// The current app's wrapper around OAuth routes of Better Auth
// (src/app/api/auth/[...all]/route.ts). It ties each revocation to the agent
// connection (oauth-connections.ts), which every MCP request checks:
// - RFC 7009 revoke of a refresh token tombstones its connection (P-MCP-137).
// - Deleting a consent revokes the user's connections for that client (P-MCP-138).
// - UserInfo applies the MCP endpoint's connection, consent and verified-user checks (P-MCP-139).
// - Rejected token requests log non-secret diagnostic metadata without altering the response.
import { and, eq } from 'drizzle-orm'
import { Result, Schema } from 'effect'
import * as authSchema from '../../../db/schema/auth'
import type { Db } from '../core/db'
import { oauthRefusal } from './authenticate'
import { verifyOAuthRequest } from './oauth'
import { refreshTokenOf, revokeOAuthConnection, tombstoneRevokedRefresh } from './oauth-connections'
import { requestSession } from './session'

const ConsentId = Schema.Struct({ id: Schema.String })
const MAX_TOKEN_LOG_BODY_BYTES = 16 * 1024
const GRANT_TYPE_PATTERN = /^[\x21-\x7e]{1,64}$/
const MAX_CLIENT_ID_HOST_LENGTH = 120
const MAX_OAUTH_ERROR_LENGTH = 64
const MAX_OAUTH_ERROR_DESCRIPTION_LENGTH = 200

type TokenClientAuth = 'basic' | 'client_assertion' | 'client_secret_post' | 'none'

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
  readonly grantType: string | null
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

/** Parses a JSON object body safely; returns null for malformed JSON or non-object values. */
// Untyped JSON boundary values are narrowed field by field before use.
function parseJsonObject(text: string): Readonly<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as Readonly<Record<string, unknown>>
  } catch {
    return null
  }
}

// Boundary values from JSON objects are checked individually so one malformed field does not hide others.
const nonEmptyString = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null)

const hasStringOrStringArray = (value: unknown): boolean =>
  nonEmptyString(value) !== null || (Array.isArray(value) && value.some((entry) => nonEmptyString(entry) !== null))

function parseJsonTokenFields(text: string): TokenBodyFields {
  const object = parseJsonObject(text)
  if (!object) return EMPTY_TOKEN_FIELDS
  const field = (key: string) => (Object.hasOwn(object, key) ? object[key] : undefined)
  return {
    grantType: nonEmptyString(field('grant_type')),
    clientId: nonEmptyString(field('client_id')),
    hasClientAssertion: nonEmptyString(field('client_assertion')) !== null || nonEmptyString(field('client_assertion_type')) !== null,
    hasClientSecret: nonEmptyString(field('client_secret')) !== null,
    hasCodeVerifier: nonEmptyString(field('code_verifier')) !== null,
    hasResource: hasStringOrStringArray(field('resource')),
    hasRedirectUri: nonEmptyString(field('redirect_uri')) !== null,
  }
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
  const mediaType = data.contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) return parseJsonTokenFields(data.text)
  if (mediaType === 'application/x-www-form-urlencoded') return parseFormTokenFields(data.text)
  if (mediaType === '') return data.text.trimStart().startsWith('{') ? parseJsonTokenFields(data.text) : parseFormTokenFields(data.text)
  return EMPTY_TOKEN_FIELDS
}

function safeGrantType(value: string | null): string | null {
  return value !== null && GRANT_TYPE_PATTERN.test(value) ? value : null
}

/** Keeps only the hostname and pathname of an https:// CIMD client_id, never userinfo, query or fragment. */
function safeClientIdHost(clientId: string | null): string | null {
  if (!clientId) return null
  try {
    const url = new URL(clientId)
    if (url.protocol !== 'https:' || url.hostname.length === 0) return null
    return `${url.hostname}${url.pathname}`.slice(0, MAX_CLIENT_ID_HOST_LENGTH)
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
async function tokenRequestMeta(request: Request): Promise<TokenRequestMeta> {
  const text = await cloneBodyText(request)
  const fields = text === null ? EMPTY_TOKEN_FIELDS : parseTokenBodyFields({ contentType: request.headers.get('content-type') ?? '', text })
  return {
    grantType: safeGrantType(fields.grantType),
    clientAuth: clientAuthOf({ request, fields }),
    hasClientId: fields.clientId !== null,
    hasCodeVerifier: fields.hasCodeVerifier,
    hasResource: fields.hasResource,
    hasRedirectUri: fields.hasRedirectUri,
    clientIdHost: safeClientIdHost(fields.clientId),
  }
}

/** Extracts only RFC 6749 error fields from a rejected token response without altering the original response. */
async function tokenErrorDetails(response: Response): Promise<{ readonly error: string | null; readonly errorDescription: string | null }> {
  const text = await cloneBodyText(response)
  const object = text === null ? null : parseJsonObject(text)
  if (!object) return { error: null, errorDescription: null }
  const rawError = Object.hasOwn(object, 'error') ? nonEmptyString(object['error']) : null
  const rawDescription = Object.hasOwn(object, 'error_description') ? nonEmptyString(object['error_description']) : null
  return {
    error: rawError === null ? null : rawError.slice(0, MAX_OAUTH_ERROR_LENGTH),
    errorDescription: rawDescription === null ? null : rawDescription.slice(0, MAX_OAUTH_ERROR_DESCRIPTION_LENGTH),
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
  const tokenMeta = request.method === 'POST' && path.endsWith('/oauth2/token') ? await tokenRequestMeta(request) : null
  const owner = request.method === 'POST' && path.endsWith('/oauth2/delete-consent') ? await consentOwner(db, { request, secret: data.secret, baseUrl: data.baseUrl }) : null
  const refresh = request.method === 'POST' && path.endsWith('/oauth2/revoke') ? await refreshTokenOf(db, request) : null
  const response = await data.handle(request)
  if (!response.ok) {
    if (tokenMeta) {
      const { error, errorDescription } = await tokenErrorDetails(response)
      console.warn('OAuth token request rejected', { status: response.status, error, errorDescription, ...tokenMeta })
    }
    return response
  }
  if (owner) await revokeOAuthConnection(db, owner)
  if (refresh) await tombstoneRevokedRefresh(db, refresh)
  return response
}
