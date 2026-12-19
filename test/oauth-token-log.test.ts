// Rejected POST /api/auth/oauth2/token requests log allowlisted, non-secret
// diagnostic metadata (src/server/auth/oauth-routes.ts) without exposing
// credentials, free text or altering request or response bodies.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleAuthRoute } from '~/server/auth/oauth-routes'
import type { Db } from '~/server/core/db'

const BASE = 'https://agentsplit.example'
const TOKEN_URL = `${BASE}/api/auth/oauth2/token`

type StubTokenRow = { readonly value?: string; readonly expiresAt?: Date; readonly resources?: readonly string[] | null }

function stubDb(data: { rows?: readonly StubTokenRow[]; onSelect?: () => void } = {}): Db {
  const rows = data.rows ?? []
  // Minimal Drizzle query-chain test double for unit tests without a PostgreSQL connection.
  return {
    select: () => {
      data.onSelect?.()
      return {
        from: () => ({
          where: () => ({
            limit: async () => [...rows],
          }),
        }),
      }
    },
  } as unknown as Db
}

async function callTokenRoute(data: { request: Request; handle: (request: Request) => Promise<Response>; db?: Db }) {
  return handleAuthRoute({
    db: data.db ?? stubDb(),
    request: data.request,
    baseUrl: BASE,
    secret: 'test-only-secret-0123456789abcdef',
    handle: data.handle,
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('OAuth token rejection logging', () => {
  it('logs allowlisted metadata for rejected form requests and strips all secrets and URL paths', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const secrets = {
      code: 'auth-code-secret-1111',
      codeVerifier: 'pkce-verifier-secret-2222',
      refreshToken: 'refresh-token-secret-3333',
      clientSecret: 'client-secret-value-4444',
      clientAssertion: 'jwt-assertion-secret-5555',
      basicHeader: 'Basic Y2xpZW50OnNlY3JldC02NjY2',
      urlPassword: 'userinfo-pass-7777',
      pathSegment: 'client-metadata-path',
      querySecret: 'query-secret-8888',
      fragmentSecret: 'fragment-secret-9999',
    }
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: `https://user:${secrets.urlPassword}@Agent.Example/oauth/${secrets.pathSegment}?k=${secrets.querySecret}#${secrets.fragmentSecret}`,
      code: secrets.code,
      code_verifier: secrets.codeVerifier,
      refresh_token: secrets.refreshToken,
      client_secret: secrets.clientSecret,
      client_assertion: secrets.clientAssertion,
      resource: `${BASE}/mcp`,
      redirect_uri: 'http://127.0.0.1:43210/callback',
    })
    let receivedBody = ''
    const response = await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
          authorization: secrets.basicHeader,
        },
        body: body.toString(),
      }),
      handle: async (request) => {
        receivedBody = await request.text()
        return Response.json(
          {
            error: 'invalid_grant',
            error_description: `invalid code ${secrets.code}`,
            extra_secret: secrets.refreshToken,
          },
          { status: 400 },
        )
      },
    })

    expect(response.status).toBe(400)
    expect(receivedBody).toBe(body.toString())
    expect(await response.json()).toEqual({
      error: 'invalid_grant',
      error_description: `invalid code ${secrets.code}`,
      extra_secret: secrets.refreshToken,
    })

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('OAuth token request rejected', {
      status: 400,
      error: 'invalid_grant',
      errorReason: 'invalid_code',
      grantType: 'authorization_code',
      clientAuth: 'basic',
      hasClientId: true,
      hasCodeVerifier: true,
      hasResource: true,
      hasRedirectUri: true,
      clientIdHost: 'agent.example',
    })

    const logged = JSON.stringify(warn.mock.calls)
    for (const secret of Object.values(secrets)) expect(logged).not.toContain(secret)
  })

  it('never leaks credentials from mis-encoded form bodies through grantType, clientIdHost, or errorReason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const canaries = {
      refresh1: 'canary-refresh-token-aaa111',
      code2: 'canary-auth-code-bbb222',
      verifier2: 'canary-pkce-verifier-ccc333',
      refresh3: 'canary-client-path-refresh-ddd444',
    }

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token%26refresh_token%3D${canaries.refresh1}`,
      }),
      handle: async () =>
        Response.json(
          {
            error: 'unsupported_grant_type',
            error_description: `unsupported grant_type refresh_token&refresh_token=${canaries.refresh1}`,
          },
          { status: 400 },
        ),
    })

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=authorization_code%26code%3D${canaries.code2}%26code_verifier%3D${canaries.verifier2}&client_id=x`,
      }),
      handle: async () =>
        Response.json(
          {
            error: 'unsupported_grant_type',
            error_description: `unsupported grant_type authorization_code&code=${canaries.code2}&code_verifier=${canaries.verifier2}`,
          },
          { status: 400 },
        ),
    })

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&client_id=https%3A%2F%2Fagent.example%2Foauth%2Fclient%26refresh_token%3D${canaries.refresh3}`,
      }),
      handle: async () =>
        Response.json(
          {
            error: 'invalid_target',
            error_description: `client https://agent.example/oauth/client&refresh_token=${canaries.refresh3} is not linked to resource(s) https://agentsplit.example/mcp`,
          },
          { status: 400 },
        ),
    })

    expect(warn).toHaveBeenCalledTimes(3)
    expect(warn.mock.calls[0]?.[1]).toEqual({
      status: 400,
      error: 'unsupported_grant_type',
      errorReason: 'unsupported_grant_type',
      grantType: 'other',
      clientAuth: 'none',
      hasClientId: false,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
    expect(warn.mock.calls[1]?.[1]).toEqual({
      status: 400,
      error: 'unsupported_grant_type',
      errorReason: 'unsupported_grant_type',
      grantType: 'other',
      clientAuth: 'none',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
    expect(warn.mock.calls[2]?.[1]).toEqual({
      status: 400,
      error: 'invalid_target',
      errorReason: 'client_not_linked_to_resource',
      grantType: 'refresh_token',
      clientAuth: 'none',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: 'agent.example',
    })

    const logged = JSON.stringify(warn.mock.calls)
    for (const canary of Object.values(canaries)) expect(logged).not.toContain(canary)
  })

  it('classifies clientAuth modes, host allowlist, and status-based reasons', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const assertionValue = 'eyJhbGciOiJFUzI1NiJ9.payload.sig-secret'
    const secretPostValue = 'post-secret-value-xyz'

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'https://agent.example/oauth/client',
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: assertionValue,
          refresh_token: 'refresh-secret-abc',
          resource: `${BASE}/mcp`,
        }).toString(),
      }),
      handle: async () =>
        Response.json(
          { error: 'invalid_client', error_description: 'client assertion signature verification failed' },
          { status: 401 },
        ),
    })

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: 'dcr-client-id-opaque',
          client_secret: secretPostValue,
        }).toString(),
      }),
      handle: async () => Response.json({ error: 'invalid_client' }, { status: 401 }),
    })

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          client_id: 'http://insecure.example/metadata',
        }).toString(),
      }),
      handle: async () => Response.json({ error: 'custom_vendor_error', error_description: 'unrecognized reason text' }, { status: 400 }),
    })

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'authorization_code', client_secret: secretPostValue }),
      }),
      handle: async () => new Response('Unsupported Media Type', { status: 415 }),
    })

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=authorization_code&client_id=https://${'a'.repeat(121)}.example/meta`,
      }),
      handle: async () => Response.json({ error: 'invalid_request', error_description: 'too many requests' }, { status: 429 }),
    })

    expect(warn).toHaveBeenCalledTimes(5)
    expect(warn.mock.calls[0]?.[1]).toEqual({
      status: 401,
      error: 'invalid_client',
      errorReason: 'client_assertion_signature_failed',
      grantType: 'refresh_token',
      clientAuth: 'client_assertion',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: true,
      hasRedirectUri: false,
      clientIdHost: 'agent.example',
    })
    expect(warn.mock.calls[1]?.[1]).toEqual({
      status: 401,
      error: 'invalid_client',
      errorReason: null,
      grantType: 'client_credentials',
      clientAuth: 'client_secret_post',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
    expect(warn.mock.calls[2]?.[1]).toEqual({
      status: 400,
      error: 'other',
      errorReason: 'other',
      grantType: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      clientAuth: 'none',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
    expect(warn.mock.calls[3]?.[1]).toEqual({
      status: 415,
      error: null,
      errorReason: 'unsupported_media_type',
      grantType: null,
      clientAuth: 'none',
      hasClientId: false,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
    expect(warn.mock.calls[4]?.[1]).toEqual({
      status: 429,
      error: 'invalid_request',
      errorReason: 'rate_limited',
      grantType: 'authorization_code',
      clientAuth: 'none',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })

    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).not.toContain(assertionValue)
    expect(logged).not.toContain(secretPostValue)
    expect(logged).not.toContain('refresh-secret-abc')
    expect(logged).not.toContain('dcr-client-id-opaque')
    expect(logged).not.toContain('unrecognized reason text')
    expect(logged).not.toContain('custom_vendor_error')
  })

  it('maps overlapping Better Auth error_description strings to fixed reason labels', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cases: readonly (readonly [string, string])[] = [
      ['client registered for private_key_jwt must use client_assertion', 'private_key_jwt_required'],
      ['client is not registered for private_key_jwt', 'client_auth_method_mismatch'],
      ['client_assertion and client_assertion_type must both be provided', 'client_assertion_missing_pair'],
      ['unsupported client_assertion_type urn:example', 'client_assertion_type_unsupported'],
      ['unsupported assertion signing algorithm: none', 'client_assertion_alg_unsupported'],
      ['malformed client assertion jwt', 'client_assertion_malformed'],
      ['client assertion aud does not match token endpoint', 'client_assertion_aud_mismatch'],
      ['client assertion has expired', 'client_assertion_exp_invalid'],
      ['client assertion jti has already been used', 'client_assertion_jti_invalid'],
      ['failed to fetch client JWKS', 'client_jwks_failed'],
      ['client not found', 'client_not_found'],
      ['client is disabled', 'client_disabled'],
      ['Either code_verifier or client_secret is required', 'pkce_required'],
      ['code verification failed', 'pkce_failed'],
      ['invalid client_secret', 'client_secret_invalid'],
      ['client is not authorized to use grant type refresh_token', 'grant_not_allowed'],
      ['invalid client_id', 'client_id_mismatch'],
      ['redirect_uri is required', 'redirect_uri_required'],
      ['redirect_uri mismatch', 'redirect_uri_mismatch'],
      ['requested resource not authorized', 'resource_not_authorized'],
      ['requested resource https://agentsplit.example/mcp is disabled', 'resource_not_configured'],
      ['client does not allow scope write', 'invalid_scope'],
      ['session not found', 'session_expired'],
      ['Connection revoked; connect again', 'connection_revoked'],
    ]

    for (const [description] of cases) {
      await callTokenRoute({
        request: new Request(TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'grant_type=authorization_code',
        }),
        handle: async () => Response.json({ error: 'invalid_request', error_description: description }, { status: 400 }),
      })
    }

    expect(warn).toHaveBeenCalledTimes(cases.length)
    cases.forEach(([, expectedReason], index) => {
      expect(warn.mock.calls[index]?.[1]).toMatchObject({ errorReason: expectedReason })
    })
  })

  it('does not log on 200 responses, non-POST requests, or non-token paths', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ok = await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'https://agent.example/oauth/client',
          code: 'valid-code-secret',
          code_verifier: 'valid-verifier-secret',
        }).toString(),
      }),
      handle: async () => Response.json({ access_token: 'issued-access-token', token_type: 'Bearer', expires_in: 3600 }),
    })

    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ access_token: 'issued-access-token', token_type: 'Bearer', expires_in: 3600 })

    await callTokenRoute({
      request: new Request(TOKEN_URL, { method: 'GET' }),
      handle: async () => new Response('Method not allowed', { status: 405 }),
    })

    await callTokenRoute({
      request: new Request(`${BASE}/other/oauth2/token`, { method: 'POST', body: 'grant_type=authorization_code' }),
      handle: async () => Response.json({ error: 'invalid_request' }, { status: 400 }),
    })

    expect(warn).not.toHaveBeenCalled()
  })

  it('handles empty values, malformed bodies, non-JSON errors, and oversized payloads without altering responses', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=&client_id=&code_verifier=&client_secret=&resource=&redirect_uri=',
      }),
      handle: async () => Response.json({ error: 'invalid_request' }, { status: 400 }),
    })

    const malformedBody = '%E0%A4%A=broken&%%%='
    let seenMalformed = ''
    const malformedResponse = await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: malformedBody,
      }),
      handle: async (request) => {
        seenMalformed = await request.text()
        return new Response('plain-text failure', { status: 400, headers: { 'content-type': 'text/plain' } })
      },
    })

    expect(seenMalformed).toBe(malformedBody)
    expect(malformedResponse.status).toBe(400)
    expect(await malformedResponse.text()).toBe('plain-text failure')

    const oversizedBody = `grant_type=authorization_code&pad=${'x'.repeat(20 * 1024)}`
    let seenOversizedLength = 0
    const oversizedResponse = await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Basic Y2xpZW50OnNlY3JldA==',
        },
        body: oversizedBody,
      }),
      handle: async (request) => {
        seenOversizedLength = (await request.text()).length
        return Response.json({ error: 'invalid_request' }, { status: 400 })
      },
    })

    expect(seenOversizedLength).toBe(oversizedBody.length)
    expect(oversizedResponse.status).toBe(400)
    expect(await oversizedResponse.json()).toEqual({ error: 'invalid_request' })

    expect(warn).toHaveBeenCalledTimes(3)
    expect(warn.mock.calls[0]?.[1]).toEqual({
      status: 400,
      error: 'invalid_request',
      errorReason: null,
      grantType: null,
      clientAuth: 'none',
      hasClientId: false,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
    expect(warn.mock.calls[1]?.[1]).toEqual({
      status: 400,
      error: null,
      errorReason: null,
      grantType: null,
      clientAuth: 'none',
      hasClientId: false,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
    expect(warn.mock.calls[2]?.[1]).toEqual({
      status: 400,
      error: 'invalid_request',
      errorReason: null,
      grantType: null,
      clientAuth: 'basic',
      hasClientId: false,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
  })

  it('logs hasResource: false from the original request when defaulting resource and strips stale content-length', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const originalBody = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: 'https://agent.example/oauth/client',
      code: 'unbound-auth-code',
      code_verifier: 'pkce-verifier-value',
    }).toString()
    let forwardedBody = ''
    let forwardedContentLength: string | null = 'not-checked'
    let forwardedCustomHeader: string | null = null

    const response = await callTokenRoute({
      db: stubDb({
        rows: [
          {
            value: JSON.stringify({
              type: 'authorization_code',
              query: { client_id: 'https://agent.example/oauth/client', scope: 'agentsplit:read' },
              resource: [],
            }),
            expiresAt: new Date(Date.now() + 60_000),
          },
        ],
      }),
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
          'content-length': String(originalBody.length),
          'x-test-header': 'keep-me',
        },
        body: originalBody,
      }),
      handle: async (request) => {
        forwardedBody = await request.text()
        forwardedContentLength = request.headers.get('content-length')
        forwardedCustomHeader = request.headers.get('x-test-header')
        return Response.json({ error: 'invalid_grant', error_description: 'code verification failed' }, { status: 400 })
      },
    })

    const forwardedParams = new URLSearchParams(forwardedBody)
    expect(response.status).toBe(400)
    expect(forwardedParams.get('resource')).toBe(`${BASE}/mcp`)
    expect(forwardedParams.get('code')).toBe('unbound-auth-code')
    expect(forwardedParams.get('code_verifier')).toBe('pkce-verifier-value')
    expect(forwardedContentLength).toBeNull()
    expect(forwardedCustomHeader).toBe('keep-me')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('OAuth token request rejected', {
      status: 400,
      error: 'invalid_grant',
      errorReason: 'pkce_failed',
      grantType: 'authorization_code',
      clientAuth: 'none',
      hasClientId: true,
      hasCodeVerifier: true,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: 'agent.example',
    })
  })

  it('skips DB lookup and leaves explicit empty resource= untouched', async () => {
    const onSelect = vi.fn()
    const rawBody = 'grant_type=authorization_code&code=some-code&resource='
    let receivedBody = ''

    const response = await callTokenRoute({
      db: stubDb({ onSelect }),
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: rawBody,
      }),
      handle: async (request) => {
        receivedBody = await request.text()
        return Response.json({ error: 'invalid_request' }, { status: 400 })
      },
    })

    expect(response.status).toBe(400)
    expect(onSelect).not.toHaveBeenCalled()
    expect(receivedBody).toBe(rawBody)
  })
})
