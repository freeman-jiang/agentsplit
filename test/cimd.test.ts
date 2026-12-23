// Unit tests for the CIMD metadata transport wrapper (src/server/auth/cimd.ts).
// A bug here breaks public-client negotiation for dual-method CIMD documents,
// weakens private_key_jwt-only clients, or breaks conditional ETag revalidation
// and jwks_uri fetches.
import { describe, expect, it } from 'vitest'
import { CIMD_ETAG_SUFFIX, wrapCimdMetadataFetch } from '~/server/auth/cimd'

const CLIENT_ID = 'https://dual-client.example/oauth/client-metadata.json'
const JWKS_URI = 'https://dual-client.example/.well-known/jwks.json'

const DUAL_DOC = {
  client_id: CLIENT_ID,
  client_name: 'Dual Auth Client',
  redirect_uris: ['https://dual-client.example/oauth/callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  jwks_uri: JWKS_URI,
  token_endpoint_auth_method: 'private_key_jwt',
  token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
}

describe('wrapCimdMetadataFetch', () => {
  it('rewrites private_key_jwt to none when token_endpoint_auth_methods_supported includes none', async () => {
    const rawBody = JSON.stringify(DUAL_DOC, null, 2)
    const wrapped = wrapCimdMetadataFetch(async () =>
      new Response(rawBody, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-encoding': 'gzip',
          'content-length': String(new TextEncoder().encode(rawBody).byteLength),
          etag: '"v1"',
        },
      }),
    )

    const response = await wrapped(CLIENT_ID)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-encoding')).toBeNull()
    expect(response.headers.get('etag')).toBe(`"v1${CIMD_ETAG_SUFFIX}"`)

    const text = await response.text()
    expect(response.headers.get('content-length')).toBe(String(new TextEncoder().encode(text).byteLength))
    expect(JSON.parse(text)).toEqual({
      ...DUAL_DOC,
      token_endpoint_auth_method: 'none',
    })
  })

  it('keeps weak ETags valid per RFC 9110 when suffixing', async () => {
    const wrapped = wrapCimdMetadataFetch(async () =>
      Response.json(DUAL_DOC, {
        headers: { etag: 'W/"weak-1"' },
      }),
    )

    const response = await wrapped(CLIENT_ID)
    expect(response.headers.get('etag')).toBe(`W/"weak-1${CIMD_ETAG_SUFFIX}"`)
  })

  it('does not downgrade clients that do not advertise none in token_endpoint_auth_methods_supported', async () => {
    const cases = [
      { ...DUAL_DOC, token_endpoint_auth_methods_supported: ['private_key_jwt'] },
      (() => {
        const { token_endpoint_auth_methods_supported: _, ...withoutPlural } = DUAL_DOC
        return withoutPlural
      })(),
      {
        ...DUAL_DOC,
        token_endpoint_auth_method: 'client_secret_basic',
        token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
      },
      { ...DUAL_DOC, token_endpoint_auth_method: 'none' },
    ]

    for (const doc of cases) {
      const rawBody = JSON.stringify(doc, null, 2)
      const wrapped = wrapCimdMetadataFetch(async () =>
        new Response(rawBody, {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"keep"' },
        }),
      )

      const response = await wrapped(CLIENT_ID)
      expect(await response.text()).toBe(rawBody)
      expect(response.headers.get('etag')).toBe(`"keep${CIMD_ETAG_SUFFIX}"`)
    }
  })

  it('omits unsuffixed If-None-Match and If-Modified-Since so pre-negotiation cache entries refresh once', async () => {
    const seen: Headers[] = []
    const wrapped = wrapCimdMetadataFetch(async (_input, init) => {
      seen.push(new Headers(init?.headers))
      return Response.json(DUAL_DOC, { headers: { etag: '"abc"' } })
    })

    const response = await wrapped(CLIENT_ID, {
      headers: {
        accept: 'application/json',
        'if-none-match': '"abc"',
        'if-modified-since': 'Wed, 21 Oct 2026 07:28:00 GMT',
      },
    })

    expect(seen).toHaveLength(1)
    expect(seen[0]?.get('accept')).toBe('application/json')
    expect(seen[0]?.get('if-none-match')).toBeNull()
    expect(seen[0]?.get('if-modified-since')).toBeNull()
    expect(response.status).toBe(200)
    expect(response.headers.get('etag')).toBe(`"abc${CIMD_ETAG_SUFFIX}"`)
    expect((await response.json()) as Record<string, unknown>).toMatchObject({ token_endpoint_auth_method: 'none' })
  })

  it.each([
    ['"abc"', `"abc${CIMD_ETAG_SUFFIX}"`],
    ['W/"abc"', `W/"abc${CIMD_ETAG_SUFFIX}"`],
    // An upstream tag that ends in the suffix itself comes back whole.
    [`"abc${CIMD_ETAG_SUFFIX}"`, `"abc${CIMD_ETAG_SUFFIX}${CIMD_ETAG_SUFFIX}"`],
  ])('forwards stripped ETag %s on suffixed If-None-Match and preserves suffix on 304', async (upstreamEtag, suffixedEtag) => {
    const seen: Headers[] = []
    const wrapped = wrapCimdMetadataFetch(async (_input, init) => {
      const headers = new Headers(init?.headers)
      seen.push(headers)
      if (headers.get('if-none-match') === upstreamEtag) {
        return new Response(null, { status: 304, headers: { etag: upstreamEtag } })
      }
      return Response.json(DUAL_DOC, { headers: { etag: upstreamEtag } })
    })

    const initial = await wrapped(CLIENT_ID, { headers: { accept: 'application/json' } })
    expect(initial.status).toBe(200)
    expect(initial.headers.get('etag')).toBe(suffixedEtag)

    const revalidated = await wrapped(CLIENT_ID, {
      headers: {
        accept: 'application/json',
        'if-none-match': suffixedEtag,
        'if-modified-since': 'Wed, 21 Oct 2026 07:28:00 GMT',
      },
    })

    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('etag')).toBe(suffixedEtag)
    expect(seen[1]?.get('if-none-match')).toBe(upstreamEtag)
    expect(seen[1]?.get('if-modified-since')).toBe('Wed, 21 Oct 2026 07:28:00 GMT')
  })

  it('rewrites conditional headers carried on a Request input without init', async () => {
    const seen: Headers[] = []
    const wrapped = wrapCimdMetadataFetch(async (input, init) => {
      seen.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)))
      return new Response(null, { status: 304 })
    })

    const response = await wrapped(new Request(CLIENT_ID, { headers: { 'if-none-match': `"req${CIMD_ETAG_SUFFIX}"` } }))
    expect(response.status).toBe(304)
    expect(seen[0]?.get('if-none-match')).toBe('"req"')
  })

  it('passes jwks_uri, non-200, non-JSON, invalid JSON, and oversized responses through unchanged', async () => {
    const jwksBody = JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: 'aa', y: 'bb', kid: 'k1' }] })
    const jwksFetch = wrapCimdMetadataFetch(async () =>
      new Response(jwksBody, {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"jwks-1"' },
      }),
    )
    const jwksRes = await jwksFetch(JWKS_URI)
    expect(await jwksRes.text()).toBe(jwksBody)
    expect(jwksRes.headers.get('etag')).toBe('"jwks-1"')

    const errorRes = new Response('not found', { status: 404, headers: { 'content-type': 'application/json', etag: '"err"' } })
    expect(await wrapCimdMetadataFetch(async () => errorRes)(CLIENT_ID)).toBe(errorRes)

    const htmlRes = new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html', etag: '"html"' } })
    expect(await wrapCimdMetadataFetch(async () => htmlRes)(CLIENT_ID)).toBe(htmlRes)

    const redirectedRes = Response.json(DUAL_DOC, { headers: { etag: '"redir"' } })
    Object.defineProperty(redirectedRes, 'redirected', { value: true })
    const redirectedOut = await wrapCimdMetadataFetch(async () => redirectedRes)(CLIENT_ID)
    expect(redirectedOut).toBe(redirectedRes)
    expect(redirectedOut.redirected).toBe(true)

    const badJsonFetch = wrapCimdMetadataFetch(async () =>
      new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json', etag: '"bad"' } }),
    )
    const badJsonRes = await badJsonFetch(CLIENT_ID)
    expect(await badJsonRes.text()).toBe('{not-json')
    expect(badJsonRes.headers.get('etag')).toBe('"bad"')

    // Oversized response with declared Content-Length passes through untouched.
    const largePayload = JSON.stringify({ ...DUAL_DOC, padding: 'x'.repeat(6000) })
    const declaredLargeRes = new Response(largePayload, {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-length': String(largePayload.length),
        etag: '"large-declared"',
      },
    })
    const declaredResult = await wrapCimdMetadataFetch(async () => declaredLargeRes)(CLIENT_ID)
    expect(declaredResult).toBe(declaredLargeRes)
    expect(await declaredResult.text()).toBe(largePayload)

    // Oversized chunked response (no Content-Length) replays every chunk untouched.
    const chunkedBytes = new TextEncoder().encode(largePayload)
    const streamedFetch = wrapCimdMetadataFetch(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunkedBytes.subarray(0, 3000))
          controller.enqueue(chunkedBytes.subarray(3000, 6000))
          controller.enqueue(chunkedBytes.subarray(6000))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"large-streamed"' },
      })
    })
    const streamedRes = await streamedFetch(CLIENT_ID)
    expect(streamedRes.headers.get('etag')).toBe('"large-streamed"')
    expect(await streamedRes.text()).toBe(largePayload)
  })
})
