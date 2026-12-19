// OAuth discovery and challenges for the MCP resource: the protected-resource
// metadata and the 401 and 403 WWW-Authenticate challenges.
import { LEGACY_MCP_PATH, MCP_PATH, type McpPath } from '../../shared/mcp'
import { jsonError } from '../core/errors'
import { OAUTH_READ_SCOPE, OAUTH_WRITE_SCOPE } from '../../shared/account'
import { mcpResource, oauthIssuer } from './constants'

/**
 * The scopes every challenge asks for. MCP clients take the scope from the
 * challenge first. The current app asked for read only and never for
 * offline_access, so Claude Code got a read-only token that died after five
 * minutes (docs/history/v2/OAUTH-CLAUDE-CODE.md). The consent page still lets the user
 * refuse write access.
 */
const CHALLENGE_SCOPES = [OAUTH_READ_SCOPE, OAUTH_WRITE_SCOPE, 'offline_access'] as const

/** Better Auth's DPOP_SIGNING_ALGORITHMS, copied so this route loads no auth code (test/db/mcp-auth.test.ts pins it). */
export const DPOP_ALGORITHMS = ['EdDSA', 'ES256', 'ES512', 'PS256', 'RS256'] as const

const METADATA_PATH = '/.well-known/oauth-protected-resource'

const metadataUrl = (baseUrl: string, path: McpPath) => new URL(`${METADATA_PATH}${path}`, baseUrl).href

/** Each RFC 9728 protected-resource metadata path and the MCP resource path it describes. */
const METADATA_RESOURCES: ReadonlyMap<string, McpPath> = new Map([
  [METADATA_PATH, MCP_PATH],
  [`${METADATA_PATH}${MCP_PATH}`, MCP_PATH],
  [`${METADATA_PATH}${LEGACY_MCP_PATH}`, LEGACY_MCP_PATH],
])

/** Every RFC 9728 protected-resource metadata path the server answers. */
export const METADATA_PATHS: ReadonlySet<string> = new Set(METADATA_RESOURCES.keys())

/**
 * RFC 9728 protected-resource metadata, as Better Auth's MCP plugin builds it,
 * plus offline_access in scopes_supported. The plugin filters offline_access
 * out of this document, so the server serves it instead.
 */
export function protectedResourceMetadata(request: Request, baseUrl: string): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
  const path = METADATA_RESOURCES.get(new URL(request.url).pathname) ?? MCP_PATH
  const body = JSON.stringify({
    resource: mcpResource(baseUrl, path),
    authorization_servers: [oauthIssuer(baseUrl)],
    bearer_methods_supported: ['header'],
    dpop_signing_alg_values_supported: [...DPOP_ALGORITHMS],
    scopes_supported: [...CHALLENGE_SCOPES],
  })
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=60, stale-if-error=86400' }
  return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers })
}

/**
 * The 401 challenge (no or bad credentials) and the 403 step-up challenge
 * (a valid token without a scope the call needs). Both name the metadata URL
 * for the requested MCP path, so every challenge has one format
 * (docs/history/v2/DECISIONS.md, P-MCP-79).
 */
export function challenge(data: { baseUrl: string; path?: McpPath; status?: 401 | 403; message?: string }): Response {
  const status = data.status ?? 401
  const path = data.path ?? MCP_PATH
  const value = `Bearer resource_metadata="${metadataUrl(data.baseUrl, path)}", scope="${CHALLENGE_SCOPES.join(' ')}"${status === 403 ? ', error="insufficient_scope"' : ''}`
  return jsonError({
    status,
    message: data.message ?? (status === 403 ? 'Write access requires your consent' : 'Authentication required'),
    headers: { 'WWW-Authenticate': value },
  })
}
