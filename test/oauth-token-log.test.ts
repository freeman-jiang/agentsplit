// Rejected POST /api/auth/oauth2/token requests log non-secret diagnostic
// metadata (src/server/auth/oauth-routes.ts) without touching secrets or
// altering the request or response bodies.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleAuthRoute } from '~/server/auth/oauth-routes'
import type { Db } from '~/server/core/db'

const BASE = 'https://agentsplit.example'
const TOKEN_URL = `${BASE}/api/auth/oauth2/token`
// Token route handling never touches the database.
const UNUSED_DB = {} as Db

async function callTokenRoute(data: { request: Request; handle: (request: Request) => Promise<Response> }) {
  return handleAuthRoute({
    db: UNUSED_DB,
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
  it('logs structured metadata for rejected form requests and strips all secrets', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const secrets = {
      code: 'auth-code-secret-1111',
      codeVerifier: 'pkce-verifier-secret-2222',
      refreshToken: 'refresh-token-secret-3333',
      clientSecret: 'client-secret-value-4444',
      clientAssertion: 'jwt-assertion-secret-5555',
      basicHeader: 'Basic Y2xpZW50OnNlY3JldC02NjY2',
      urlPassword: 'userinfo-pass-7777',
      querySecret: 'query-secret-8888',
      fragmentSecret: 'fragment-secret-9999',
    }
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: `https://user:${secrets.urlPassword}@agent.example/oauth/client-metadata?k=${secrets.querySecret}#${secrets.fragmentSecret}`,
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
            error_description: 'Authorization code is invalid or expired',
            extra_secret: secrets.code,
          },
          { status: 400 },
        )
      },
    })

    expect(response.status).toBe(400)
    expect(receivedBody).toBe(body.toString())
    expect(await response.json()).toEqual({
      error: 'invalid_grant',
      error_description: 'Authorization code is invalid or expired',
      extra_secret: secrets.code,
    })

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('OAuth token request rejected', {
      status: 400,
      error: 'invalid_grant',
      errorDescription: 'Authorization code is invalid or expired',
      grantType: 'authorization_code',
      clientAuth: 'basic',
      hasClientId: true,
      hasCodeVerifier: true,
      hasResource: true,
      hasRedirectUri: true,
      clientIdHost: 'agent.example/oauth/client-metadata',
    })

    const logged = JSON.stringify(warn.mock.calls)
    for (const secret of Object.values(secrets)) expect(logged).not.toContain(secret)
  })

  it('classifies client_assertion, client_secret_post, none, and JSON bodies', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const assertionValue = 'eyJhbGciOiJFUzI1NiJ9.payload.sig-secret'
    const secretPostValue = 'post-secret-value-xyz'

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          client_id: 'https://agent.example/oauth/client',
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: assertionValue,
          refresh_token: 'refresh-secret-abc',
          resource: [`${BASE}/mcp`],
        }),
      }),
      handle: async () => Response.json({ error: 'invalid_client', error_description: 'Client authentication failed' }, { status: 401 }),
    })

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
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
          grant_type: 'authorization_code',
          client_id: 'http://insecure.example/metadata',
        }).toString(),
      }),
      handle: async () => Response.json({ error: 'invalid_target', error_description: 'Unknown resource' }, { status: 400 }),
    })

    expect(warn).toHaveBeenCalledTimes(3)
    expect(warn.mock.calls[0]?.[1]).toEqual({
      status: 401,
      error: 'invalid_client',
      errorDescription: 'Client authentication failed',
      grantType: 'refresh_token',
      clientAuth: 'client_assertion',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: true,
      hasRedirectUri: false,
      clientIdHost: 'agent.example/oauth/client',
    })
    expect(warn.mock.calls[1]?.[1]).toEqual({
      status: 401,
      error: 'invalid_client',
      errorDescription: null,
      grantType: 'authorization_code',
      clientAuth: 'client_secret_post',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
    expect(warn.mock.calls[2]?.[1]).toEqual({
      status: 400,
      error: 'invalid_target',
      errorDescription: 'Unknown resource',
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
  })

  it('bounds logged fields and rejects non-ASCII or overlong grant_type values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const longPath = `/oauth/${'a'.repeat(200)}`

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'g'.repeat(65),
          client_id: `https://agent.example${longPath}`,
        }),
      }),
      handle: async () =>
        Response.json(
          {
            error: 'e'.repeat(100),
            error_description: 'd'.repeat(300),
          },
          { status: 400 },
        ),
    })

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'bad\ngrant' }),
      }),
      handle: async () => Response.json({ error: 'unsupported_grant_type' }, { status: 400 }),
    })

    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0]?.[1]).toEqual({
      status: 400,
      error: 'e'.repeat(64),
      errorDescription: 'd'.repeat(200),
      grantType: null,
      clientAuth: 'none',
      hasClientId: true,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: `agent.example${longPath}`.slice(0, 120),
    })
    expect(warn.mock.calls[1]?.[1]).toMatchObject({ grantType: null, error: 'unsupported_grant_type' })
  })

  it('does not log on a successful 200 token response', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const response = await callTokenRoute({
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

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ access_token: 'issued-access-token', token_type: 'Bearer', expires_in: 3600 })
    expect(warn).not.toHaveBeenCalled()
  })

  it('ignores non-POST token requests and treats empty form values as absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await callTokenRoute({
      request: new Request(TOKEN_URL, { method: 'GET' }),
      handle: async () => new Response('Method not allowed', { status: 405 }),
    })
    expect(warn).not.toHaveBeenCalled()

    await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=&client_id=&code_verifier=&client_secret=&resource=&redirect_uri=',
      }),
      handle: async () => Response.json({ error: 'invalid_request' }, { status: 400 }),
    })

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[1]).toEqual({
      status: 400,
      error: 'invalid_request',
      errorDescription: null,
      grantType: null,
      clientAuth: 'none',
      hasClientId: false,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
  })

  it('handles malformed bodies, non-JSON error responses, and oversized payloads without throwing or altering responses', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const malformedBody = '{not valid json'
    let seenMalformed = ''
    const badJsonResponse = await callTokenRoute({
      request: new Request(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: malformedBody,
      }),
      handle: async (request) => {
        seenMalformed = await request.text()
        return new Response('plain-text failure', { status: 400, headers: { 'content-type': 'text/plain' } })
      },
    })

    expect(seenMalformed).toBe(malformedBody)
    expect(badJsonResponse.status).toBe(400)
    expect(await badJsonResponse.text()).toBe('plain-text failure')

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

    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0]?.[1]).toEqual({
      status: 400,
      error: null,
      errorDescription: null,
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
      error: 'invalid_request',
      errorDescription: null,
      grantType: null,
      clientAuth: 'basic',
      hasClientId: false,
      hasCodeVerifier: false,
      hasResource: false,
      hasRedirectUri: false,
      clientIdHost: null,
    })
  })
})
