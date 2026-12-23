// Client ID Metadata Document (CIMD) transport wrapper.
//
// Some CIMD clients publish both the plural `token_endpoint_auth_methods_supported`
// field (for example `["none", "private_key_jwt"]`) and the legacy singular
// `token_endpoint_auth_method: "private_key_jwt"`. The authorization server
// advertises `none` rather than `private_key_jwt`, so clients negotiating the
// intersection select `none` with PKCE S256. Because @better-auth/cimd reads
// only the singular field, this wrapper rewrites `token_endpoint_auth_method`
// to `none` when the document explicitly lists `none` in
// `token_endpoint_auth_methods_supported`.
import type { ClientMetadataResourceFetch } from './auth-options'

/** Suffix placed inside cached CIMD ETags so pre-negotiation cache entries refresh once. */
export const CIMD_ETAG_SUFFIX = '~cimd-v2'

/** Matches @better-auth/cimd's 5 KiB document limit; larger bodies pass through unchanged. */
const MAX_METADATA_BYTES = 5120
const JSON_CONTENT_TYPE_RE = /^application\/(?:[-\w.]+\+)?json\s*(?:;|$)/i
const ETAG_RE = /^(W\/)?"([^"]*)"$/

/**
 * Adds one CIMD_ETAG_SUFFIX inside an upstream RFC 9110 strong or weak entity-tag, also when the
 * tag already ends in it, because stripEtagSuffix removes exactly one.
 */
function suffixEtag(etag: string): string {
  const match = ETAG_RE.exec(etag.trim())
  if (!match) return etag
  const weak = match[1] ?? ''
  const opaque = match[2] ?? ''
  return `${weak}"${opaque}${CIMD_ETAG_SUFFIX}"`
}

/** Strips CIMD_ETAG_SUFFIX from a single RFC 9110 entity-tag, or returns null when absent. */
function stripEtagSuffix(ifNoneMatch: string): string | null {
  const match = ETAG_RE.exec(ifNoneMatch.trim())
  if (!match) return null
  const weak = match[1] ?? ''
  const opaque = match[2] ?? ''
  if (!opaque.endsWith(CIMD_ETAG_SUFFIX)) return null
  return `${weak}"${opaque.slice(0, -CIMD_ETAG_SUFFIX.length)}"`
}

/** True when `value` is a non-null, non-array JSON object. */
// JSON.parse returns untrusted external metadata.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function concatBytes(data: { readonly chunks: readonly Uint8Array[]; readonly totalBytes: number }): Uint8Array<ArrayBuffer> {
  const combined = new Uint8Array(data.totalBytes)
  let offset = 0
  for (const chunk of data.chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

/**
 * Rebuilds a ReadableStream that replays already-read chunks before pulling
 * the rest of `reader`, so oversized or non-CIMD responses (such as a larger
 * `jwks_uri` payload) stream through untouched without buffering the whole body.
 */
function replayStream(data: {
  readonly chunks: readonly Uint8Array[]
  readonly reader: ReadableStreamDefaultReader<Uint8Array>
}): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const buffered = data.chunks[index]
      if (buffered !== undefined) {
        index += 1
        controller.enqueue(buffered)
        return
      }
      try {
        const next = await data.reader.read()
        if (next.done) {
          data.reader.releaseLock()
          controller.close()
          return
        }
        controller.enqueue(next.value)
      } catch (error) {
        data.reader.releaseLock()
        throw error
      }
    },
    async cancel(reason) {
      try {
        await data.reader.cancel(reason)
      } finally {
        data.reader.releaseLock()
      }
    },
  })
}

type BoundedBody =
  | { readonly kind: 'complete'; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly kind: 'exceeded'; readonly response: Response }

/** Reads at most MAX_METADATA_BYTES; returns a replay Response if the stream exceeds it. */
async function readUpToLimit(response: Response): Promise<BoundedBody> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > MAX_METADATA_BYTES) {
      return {
        kind: 'exceeded',
        response: new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers }),
      }
    }
    return { kind: 'complete', bytes }
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      totalBytes += value.byteLength
      if (totalBytes > MAX_METADATA_BYTES) {
        return {
          kind: 'exceeded',
          response: new Response(replayStream({ chunks, reader }), {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          }),
        }
      }
    }
    reader.releaseLock()
    return { kind: 'complete', bytes: concatBytes({ chunks, totalBytes }) }
  } catch (error) {
    reader.releaseLock()
    throw error
  }
}

/**
 * Rewrites outbound conditional headers so ETags carrying CIMD_ETAG_SUFFIX
 * revalidate normally with the upstream ETag, while older unsuffixed ETags
 * drop conditional headers to force one fresh 200 fetch.
 */
function prepareConditionalRequest(data: { readonly input: RequestInfo | URL; readonly init: RequestInit | undefined }): {
  readonly input: RequestInfo | URL
  readonly init: RequestInit | undefined
  readonly hadSuffixedIfNoneMatch: boolean
} {
  const sourceHeaders = data.init?.headers !== undefined ? data.init.headers : data.input instanceof Request ? data.input.headers : undefined
  if (sourceHeaders === undefined) {
    return { input: data.input, init: data.init, hadSuffixedIfNoneMatch: false }
  }
  const headers = new Headers(sourceHeaders)
  const ifNoneMatch = headers.get('if-none-match')
  if (ifNoneMatch === null) {
    return { input: data.input, init: data.init, hadSuffixedIfNoneMatch: false }
  }
  const stripped = stripEtagSuffix(ifNoneMatch)
  if (stripped !== null) {
    headers.set('if-none-match', stripped)
  } else {
    headers.delete('if-none-match')
    headers.delete('if-modified-since')
  }
  const hadSuffixedIfNoneMatch = stripped !== null
  if (data.init?.headers === undefined && data.input instanceof Request) {
    return { input: new Request(data.input, { headers }), init: data.init, hadSuffixedIfNoneMatch }
  }
  return { input: data.input, init: { ...data.init, headers }, hadSuffixedIfNoneMatch }
}

/**
 * Wraps a CIMD metadata resource transport to negotiate `token_endpoint_auth_method`
 * to `none` when a CIMD document advertises both `private_key_jwt` (singular)
 * and `none` in `token_endpoint_auth_methods_supported` (plural).
 *
 * Non-200 responses, redirected responses, non-JSON responses, oversized bodies,
 * and non-CIMD JSON documents (such as `jwks_uri`) pass through unchanged.
 */
export function wrapCimdMetadataFetch(baseFetch: ClientMetadataResourceFetch): ClientMetadataResourceFetch {
  return async (input, init) => {
    const prepared = prepareConditionalRequest({ input, init })
    const response = await baseFetch(prepared.input, prepared.init)

    if (response.redirected) return response

    if (response.status === 304) {
      if (!prepared.hadSuffixedIfNoneMatch) return response
      const etag = response.headers.get('etag')
      if (etag === null) return response
      const suffixed = suffixEtag(etag)
      if (suffixed === etag) return response
      const headers = new Headers(response.headers)
      headers.set('etag', suffixed)
      return new Response(null, { status: response.status, statusText: response.statusText, headers })
    }

    if (response.status !== 200) return response

    const contentType = response.headers.get('content-type') ?? ''
    if (!JSON_CONTENT_TYPE_RE.test(contentType)) return response

    const declaredLength = response.headers.get('content-length')
    if (declaredLength !== null) {
      const bytes = Number.parseInt(declaredLength, 10)
      if (Number.isFinite(bytes) && bytes > MAX_METADATA_BYTES) return response
    }

    const body = await readUpToLimit(response)
    if (body.kind === 'exceeded') return body.response

    let parsed: unknown // JSON.parse returns untrusted external metadata.
    try {
      parsed = JSON.parse(new TextDecoder().decode(body.bytes))
    } catch {
      return new Response(body.bytes, { status: response.status, statusText: response.statusText, headers: response.headers })
    }

    if (!isPlainObject(parsed) || typeof parsed['client_id'] !== 'string') {
      return new Response(body.bytes, { status: response.status, statusText: response.statusText, headers: response.headers })
    }

    const headers = new Headers(response.headers)
    const etag = headers.get('etag')
    if (etag !== null) headers.set('etag', suffixEtag(etag))

    const supported = parsed['token_endpoint_auth_methods_supported']
    const shouldNegotiateNone =
      parsed['token_endpoint_auth_method'] === 'private_key_jwt' &&
      Array.isArray(supported) &&
      supported.includes('none')

    if (!shouldNegotiateNone) {
      return new Response(body.bytes, { status: response.status, statusText: response.statusText, headers })
    }

    const rewritten = new TextEncoder().encode(JSON.stringify({ ...parsed, token_endpoint_auth_method: 'none' }))
    headers.delete('content-encoding')
    headers.set('content-length', String(rewritten.byteLength))
    return new Response(rewritten, { status: response.status, statusText: response.statusText, headers })
  }
}
