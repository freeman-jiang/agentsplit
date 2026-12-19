// A stand-in for Cloudflare's edge and the tunnel connector, between the
// benchmark's clients and the server. It serves the files of the client build
// itself, caches public `s-maxage` responses (such as the static SPA shell)
// like a Cloudflare Cache Rule, and forwards everything else (every /api/*
// route and cache misses/revalidations) to the server with
// `Accept-Encoding: br, gzip`, as cloudflared asks the origin. For each
// forwarded request it counts the bytes that would leave the VM: the status
// line, the response headers and the body as the server sent it.
import { readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { join, relative } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { accepts, type ContentEncoding } from '../../src/server/compression'

const TYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8',
  json: 'application/json',
  webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml',
  png: 'image/png',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
}

export type Exchange = {
  /** What the request was, such as "rpc feed.list+groups.list" or "mcp tools/call list_expenses". */
  readonly label: string
  readonly phase: string
  readonly status: number
  /** The status line, the headers and the blank line, as HTTP/1.1 text. */
  readonly headerBytes: number
  /** The body as the server sent it (compressed when the server compressed it). */
  readonly bodyBytes: number
  /** The body after Brotli or gzip decompression, or the body itself. */
  readonly decodedBytes: number
  readonly encoding: ContentEncoding | null
  readonly milliseconds: number
}

export type Edge = {
  readonly origin: string
  /** Every forwarded request so far, in order. */
  readonly exchanges: readonly Exchange[]
  /** Names the phase that later exchanges belong to. */
  readonly setPhase: (phase: string) => void
  readonly close: () => Promise<void>
}

type CachedEntry = {
  readonly status: number
  readonly headers: Readonly<Record<string, string | string[]>>
  readonly etag: string | null
  readonly raw: Buffer
  readonly decoded: Buffer
  readonly encoding: ContentEncoding | null
  expiresAt: number
}

/** The files of the client build by path, except the SPA page, which the server renders. */
function staticFiles(dir: string): ReadonlyMap<string, { readonly type: string; readonly bytes: Uint8Array }> {
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
  const files = new Map<string, { type: string; bytes: Uint8Array }>()
  for (const file of walk(dir)) {
    const name = relative(dir, file)
    if (name === 'index.html' || /\.(br|gz)$/.test(name)) continue
    const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''
    files.set(`/${name}`, { type: TYPES[extension] ?? 'application/octet-stream', bytes: new Uint8Array(readFileSync(file)) })
  }
  return files
}

/** The label of a request to the server, from its path and body. */
function labelOf(data: { method: string; path: string; body: string }): string {
  const { method, path, body } = data
  if (path === '/api/rpc') {
    try {
      const batch = JSON.parse(body) as readonly { readonly tag?: string }[]
      return `rpc ${batch.map((r) => r.tag ?? '?').join('+')}`
    } catch {
      return 'rpc (unreadable)'
    }
  }
  if (path === '/api/mcp') {
    if (method !== 'POST') return `mcp ${method}`
    try {
      const message = JSON.parse(body) as { readonly method?: string; readonly params?: { readonly name?: string } }
      return `mcp ${message.method ?? '?'}${message.params?.name ? ` ${message.params.name}` : ''}`
    } catch {
      return 'mcp (unreadable)'
    }
  }
  if (path.startsWith('/api/auth/')) return `auth ${path.slice('/api/auth/'.length)}`
  if (path.startsWith('/api/')) return `api ${path}`
  return 'page (SPA document)'
}

const headerBytes = (response: http.IncomingMessage) => {
  let bytes = `HTTP/1.1 ${response.statusCode ?? 0} ${response.statusMessage ?? ''}\r\n`.length + 2
  for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) bytes += Buffer.byteLength(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`)
  return bytes
}

/** Positive s-maxage seconds from a public Cache-Control header, or null if not edge-cacheable. */
function edgeTtlSeconds(cacheControl: string | string[] | undefined): number | null {
  const text = (Array.isArray(cacheControl) ? cacheControl.join(', ') : (cacheControl ?? '')).toLowerCase()
  if (!text || /\b(private|no-store)\b/.test(text) || !/\bpublic\b/.test(text)) return null
  const match = /\bs-maxage=(\d+)\b/.exec(text)
  const seconds = match ? Number(match[1]) : 0
  return seconds > 0 ? seconds : null
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string | null): boolean {
  if (!ifNoneMatch || !etag) return false
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch
  const clean = etag.trim().replace(/^W\//, '')
  return header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === clean)
}

function copyHeaders(incoming: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const copied: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined && name !== 'transfer-encoding' && name !== 'connection') copied[name] = value
  }
  return copied
}

/** Sends a response to the downstream client, decoding if the client did not advertise the origin's encoding. */
function sendToClient(data: {
  request: http.IncomingMessage
  response: http.ServerResponse
  status: number
  headers: Readonly<Record<string, string | string[]>>
  raw: Buffer
  decoded: Buffer
  encoding: ContentEncoding | null
}) {
  const { request, response, status, raw, decoded, encoding } = data
  const outHeaders: Record<string, string | string[]> = { ...data.headers }
  if (status === 304 || status === 204) {
    delete outHeaders['content-length']
    response.writeHead(status, outHeaders)
    response.end()
    return
  }
  const clientAccepts = typeof request.headers['accept-encoding'] === 'string' ? request.headers['accept-encoding'] : ''
  const useRaw = encoding === null || accepts(clientAccepts, encoding)
  const body = useRaw ? raw : decoded
  if (!useRaw) delete outHeaders['content-encoding']
  outHeaders['content-length'] = String(body.byteLength)
  response.writeHead(status, outHeaders)
  response.end(request.method === 'HEAD' ? undefined : body)
}

/** Answers a client from an edge-cached entry, honoring the client's If-None-Match. */
function serveCached(request: http.IncomingMessage, response: http.ServerResponse, entry: CachedEntry) {
  if (etagMatches(request.headers['if-none-match'], entry.etag)) {
    const outHeaders: Record<string, string | string[]> = { ...entry.headers }
    delete outHeaders['content-encoding']
    delete outHeaders['content-length']
    response.writeHead(304, outHeaders)
    response.end()
    return
  }
  sendToClient({
    request,
    response,
    status: entry.status,
    headers: entry.headers,
    raw: entry.raw,
    decoded: entry.decoded,
    encoding: entry.encoding,
  })
}

/** Starts the edge on loopback `port`, in front of the server at `target`. */
export async function startEdge(data: { clientDir: string; target: { host: string; port: number }; port: number }): Promise<Edge> {
  const files = staticFiles(data.clientDir)
  const edgeCache = new Map<string, CachedEntry>()
  const exchanges: Exchange[] = []
  let phase = 'setup'
  // cloudflared keeps its connections to the origin open.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 })

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://edge')
    const isRead = request.method === 'GET' || request.method === 'HEAD'
    const file = isRead ? files.get(url.pathname) : undefined
    if (file) {
      response.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.bytes.byteLength, 'Cache-Control': 'public, max-age=31536000' })
      response.end(request.method === 'HEAD' ? undefined : file.bytes)
      return
    }
    const cacheablePath = isRead && !url.pathname.startsWith('/api/')
    const cacheKey = url.pathname + url.search
    const cached = cacheablePath ? edgeCache.get(cacheKey) : undefined
    if (cached && performance.now() < cached.expiresAt) {
      serveCached(request, response, cached)
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const started = performance.now()
      const label = labelOf({ method: request.method ?? 'GET', path: url.pathname, body: body.toString('utf8') })
      const at = phase
      const headers = { ...request.headers, 'accept-encoding': 'br, gzip' }
      delete headers['connection']
      if (cacheablePath) {
        if (cached?.etag) headers['if-none-match'] = cached.etag
        else delete headers['if-none-match']
      }
      const upstream = http.request({ host: data.target.host, port: data.target.port, method: request.method, path: request.url, headers, agent }, (answer) => {
        const parts: Buffer[] = []
        answer.on('data', (chunk: Buffer) => parts.push(chunk))
        answer.on('end', () => {
          const raw = Buffer.concat(parts)
          const rawEncoding = (answer.headers['content-encoding'] ?? '').toLowerCase()
          const encoding: ContentEncoding | null = rawEncoding === 'br' ? 'br' : rawEncoding === 'gzip' ? 'gzip' : null
          const decoded = raw.byteLength === 0 ? raw : encoding === 'br' ? brotliDecompressSync(raw) : encoding === 'gzip' ? gunzipSync(raw) : raw
          const status = answer.statusCode ?? 0
          exchanges.push({
            label,
            phase: at,
            status,
            headerBytes: headerBytes(answer),
            bodyBytes: raw.byteLength,
            decodedBytes: decoded.byteLength,
            encoding,
            milliseconds: performance.now() - started,
          })
          const forwarded = copyHeaders(answer.headers)
          const ttl = cacheablePath ? edgeTtlSeconds(answer.headers['cache-control']) : null
          if (status === 304 && cached) {
            if (ttl !== null) cached.expiresAt = performance.now() + ttl * 1000
            serveCached(request, response, cached)
            return
          }
          if (status === 200 && cacheablePath && ttl !== null && request.method === 'GET') {
            const entry: CachedEntry = {
              status: 200,
              headers: forwarded,
              etag: typeof answer.headers['etag'] === 'string' ? answer.headers['etag'] : null,
              raw,
              decoded,
              encoding,
              expiresAt: performance.now() + ttl * 1000,
            }
            edgeCache.set(cacheKey, entry)
            serveCached(request, response, entry)
            return
          }
          sendToClient({ request, response, status: status || 502, headers: forwarded, raw, decoded, encoding })
        })
      })
      upstream.on('error', (error) => {
        console.error('Edge: the server did not answer', { label }, error)
        response.writeHead(502)
        response.end()
      })
      upstream.end(body)
    })
  })
  await new Promise<void>((resolve) => server.listen(data.port, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${data.port}`,
    exchanges,
    setPhase: (next) => void (phase = next),
    close: async () => {
      // Bun's server stops at closeAllConnections when it has no open request; close() then reports that it is not running.
      await new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      agent.destroy()
    },
  }
}
