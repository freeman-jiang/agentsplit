// Brotli and gzip for the dynamic responses whose whole body the app holds
// (RPC, Better Auth, MCP, the CSV and JSON exports): data that leaves the VM
// costs money above the free tier. Static files have their own compressed
// copies (assets.ts). Streams (a receipt image, the receipt ZIP) never come
// here, so nothing reads a body of unknown size into memory.
import { brotliCompressSync, constants, crc32, deflateRawSync, gzipSync } from 'node:zlib'

/** Smaller bodies rarely save more than the Content-Encoding header and the CPU cost. */
const MIN_BYTES = 256
/** Overhead of the Content-Encoding response header; never send a compressed body that saves less. */
export const ENCODING_HEADER_OVERHEAD = 24
/** Brotli quality for dynamic buffered text and JSON responses (strong ratio at low CPU). */
const BROTLI_QUALITY = 5
/** Gzip fallback level when a client accepts gzip but not Brotli. */
const GZIP_LEVEL = 6
/** Pre-compressed static MCP answer levels (head compressed once per server lifetime). */
const STATIC_BROTLI_QUALITY = 11
const STATIC_GZIP_LEVEL = 9
/** Maximum payload of one uncompressed Brotli meta-block (16-bit MLEN - 1). */
const BROTLI_MAX_BLOCK = 65_536

export type ContentEncoding = 'br' | 'gzip'

/** Whether the client accepts `encoding`, from Accept-Encoding; q=0 refuses it. */
export function accepts(header: string, encoding: ContentEncoding) {
  return header.split(',').some((part) => {
    const [name, ...params] = part.trim().split(';')
    return name?.trim().toLowerCase() === encoding && !params.some((p) => /^\s*q=0(\.0*)?\s*$/.test(p))
  })
}

/** The preferred supported encoding from `Accept-Encoding`: Brotli first, then gzip, else null. */
export function preferredEncoding(header: string): ContentEncoding | null {
  if (accepts(header, 'br')) return 'br'
  if (accepts(header, 'gzip')) return 'gzip'
  return null
}

/**
 * Text formats. Images other than SVG, archives and fonts are compressed
 * already. text/event-stream is included: the MCP handler answers each call as
 * one buffered event-stream message, and every body here is complete.
 */
function compressible(contentType: string | null) {
  const type = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  return (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type.endsWith('+json') ||
    type === 'application/javascript' ||
    type === 'application/xml' ||
    type.endsWith('+xml')
  )
}

/** Whether a response of `status` with `headers` and `byteLength` bytes is eligible for dynamic compression. */
export function compressionEligible(data: { request: Request; status: number; headers: Headers; byteLength: number }) {
  const { status, headers } = data
  return (
    data.request.method !== 'HEAD' &&
    status >= 200 &&
    status < 300 &&
    status !== 204 &&
    !headers.has('content-encoding') &&
    data.byteLength >= MIN_BYTES &&
    compressible(headers.get('content-type'))
  )
}

function encode(body: ArrayBuffer, encoding: ContentEncoding): Uint8Array<ArrayBuffer> {
  if (encoding === 'br') {
    return new Uint8Array(
      brotliCompressSync(body, {
        params: {
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength,
        },
      }),
    )
  }
  return new Uint8Array(gzipSync(body, { level: GZIP_LEVEL }))
}

/**
 * The response for `body` with `init`, compressed with Brotli or gzip when
 * `request` accepts it, the body is a text format of at least MIN_BYTES, and
 * compression saves more than the Content-Encoding header overhead. An eligible
 * response gets `Vary: Accept-Encoding` in all forms, so a cache keeps them
 * apart. A strong ETag becomes weak on the compressed form: its bytes differ
 * from the plain form.
 */
export function compressed(data: { request: Request; body: ArrayBuffer; init: ResponseInit & { headers: Headers } }): Response {
  const { request, body, init } = data
  const { headers } = init
  if (!compressionEligible({ request, status: init.status ?? 200, headers, byteLength: body.byteLength })) return new Response(body, init)
  headers.append('Vary', 'Accept-Encoding')
  const encoding = preferredEncoding(request.headers.get('accept-encoding') ?? '')
  if (!encoding) return new Response(body, init)
  const encoded = encode(body, encoding)
  if (encoded.byteLength + ENCODING_HEADER_OVERHEAD >= body.byteLength) return new Response(body, init)
  headers.set('Content-Encoding', encoding)
  // Bun sends the length of the new body.
  headers.delete('Content-Length')
  const etag = headers.get('etag')
  if (etag?.startsWith('"')) headers.set('ETag', `W/${etag}`)
  return new Response(encoded, init)
}

/** The gzip header with no name, no time and an unknown OS (RFC 1952). */
const GZIP_HEADER = Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff)

/**
 * Gzip of `head` followed by a short tail that changes, with `head`
 * compressed once at level 9. The head's deflate data ends with a full flush,
 * which ends on a byte boundary and lets nothing after it refer back, so each
 * tail is compressed on its own and appended. The result is one standard gzip
 * member, with the CRC-32 and length of the whole text.
 */
export function gzipWithTail(head: Uint8Array) {
  const deflatedHead = deflateRawSync(head, { level: STATIC_GZIP_LEVEL, finishFlush: constants.Z_FULL_FLUSH })
  const headCrc = crc32(head)
  return (tail: Uint8Array): Uint8Array<ArrayBuffer> => {
    const deflatedTail = deflateRawSync(tail, { level: GZIP_LEVEL })
    const out = new Uint8Array(GZIP_HEADER.length + deflatedHead.length + deflatedTail.length + 8)
    out.set(GZIP_HEADER, 0)
    out.set(deflatedHead, GZIP_HEADER.length)
    out.set(deflatedTail, GZIP_HEADER.length + deflatedHead.length)
    const trailer = new DataView(out.buffer, out.length - 8)
    trailer.setUint32(0, crc32(tail, headCrc), true)
    trailer.setUint32(4, (head.length + tail.length) % 2 ** 32, true)
    return out
  }
}

/**
 * Brotli of `head` followed by a short tail that changes, with `head`
 * compressed once at quality 11. Flushing with BROTLI_OPERATION_FLUSH leaves
 * the stream open on a byte boundary (RFC 7932 §9.2), so each tail is appended
 * as uncompressed meta-block(s) followed by an empty final meta-block (0x03)
 * with no per-request compression work.
 */
export function brotliWithTail(head: Uint8Array) {
  const prefix = brotliCompressSync(head, {
    finishFlush: constants.BROTLI_OPERATION_FLUSH,
    params: {
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_QUALITY]: STATIC_BROTLI_QUALITY,
      [constants.BROTLI_PARAM_SIZE_HINT]: head.byteLength + 16,
    },
  })
  return (tail: Uint8Array): Uint8Array<ArrayBuffer> => {
    const blocks = Math.ceil(tail.byteLength / BROTLI_MAX_BLOCK)
    const out = new Uint8Array(prefix.byteLength + blocks * 3 + tail.byteLength + 1)
    out.set(prefix, 0)
    let pos = prefix.byteLength
    for (let offset = 0; offset < tail.byteLength; offset += BROTLI_MAX_BLOCK) {
      const end = Math.min(offset + BROTLI_MAX_BLOCK, tail.byteLength)
      const len = end - offset
      // ISLAST=0 (1b), MNIBBLES=00 (2b -> 4 nibbles), MLEN-1 (16b), ISUNCOMPRESSED=1 (1b), 4 zero pad bits.
      const header = ((len - 1) << 3) | (1 << 19)
      out[pos++] = header & 0xff
      out[pos++] = (header >>> 8) & 0xff
      out[pos++] = (header >>> 16) & 0xff
      out.set(tail.subarray(offset, end), pos)
      pos += len
    }
    // Empty final meta-block: ISLAST=1, ISLASTEMPTY=1 (0b11).
    out[pos] = 0x03
    return out
  }
}
