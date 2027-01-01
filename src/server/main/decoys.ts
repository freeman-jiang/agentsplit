import { isIP } from 'node:net'
import type { DecoyHit, openDecoyLog } from './decoy-log'

// Deliberately public and inert. A match means the example was presented, not that an account was compromised.
const marker = 'example-only-inert-identifier'
const documents = {
  '/.env': `APP_ENV=production\nAPI_KEY=${marker}\n`,
  '/.git/config': `[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.invalid/${marker}/app.git\n`,
  '/.aws/credentials': `[default]\naws_access_key_id = EXAMPLE\naws_secret_access_key = ${marker}\n`,
} satisfies Record<DecoyHit['path'], string>
const headers = {
  'cache-control': 'private, no-store',
  'content-type': 'text/plain; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'",
}
const isPath = (value: string): value is DecoyHit['path'] => Object.hasOwn(documents, value)
const notFound = () => new Response(null, { status: 404, headers })

// Keep recognizable product and platform information. Never retain free-form values, URLs or credentials.
const product = /^(?:Mozilla|AppleWebKit|Safari|Chrome|Chromium|Mobile|Version|Firefox|Edg|Opera|curl|Wget|Go-http-client|python-requests|Googlebot|bingbot|okhttp|PostmanRuntime|libwww-perl|Gecko|node|Bun)(?:\/\d{1,4}(?:\.\d{1,5}){0,3})?$/i
const platform = /^(?:Windows|NT|Macintosh|Intel|Mac|OS|X|Linux|x86_64|Android|iPhone|iPad|CPU|like|KHTML|compatible|Win64|x64|X11)$/i
export function agentDescription(value: string | null): string {
  if (!value) return ''
  const parts: string[] = []
  for (const word of value.slice(0, 512).split(/[\s();,\x00-\x1f\x7f]+/)) {
    if (!word) continue
    if (product.test(word) || platform.test(word)) parts.push(word)
    else if (parts.at(-1) !== '[redacted]') parts.push('[redacted]')
  }
  return parts.join(' ').slice(0, 200)
}

function sourceAddress(input: { request: Request; peer: string | undefined }): string {
  const value = input.request.headers.get('cf-connecting-ip') ?? input.peer ?? ''
  return value.length <= 45 && !value.includes('%') && isIP(value) ? value : 'unknown'
}

type Options = {
  append: (hit: DecoyHit) => Promise<void>
  now: () => number
  failed: () => void
}

export function decoyHandler({ append, now, failed }: Options) {
  let minute = -1
  let served = 0
  let reported = false
  return ({ request, peer }: { request: Request; peer: () => string | undefined }): Promise<Response> | undefined => {
    const url = new URL(request.url)
    const path = url.pathname
    if (!isPath(path)) return undefined
    return handle({ request, peer, path })
  }

  async function handle({ request, peer, path }: { request: Request; peer: () => string | undefined; path: DecoyHit['path'] }) {
    const at = Math.floor(now() / 1000)
    const current = Math.floor(at / 60)
    if (current > minute) {
      minute = current
      served = 0
      reported = false
    }
    const readable = request.method === 'GET' || request.method === 'HEAD'
    const capped = served >= 30
    if (readable && !capped) served++
    const authorization = request.headers.get('authorization')
    try {
      await append({
        at, path, source: sourceAddress({ request, peer: peer() }),
        agent: agentDescription(request.headers.get('user-agent')),
        marker: authorization === `Bearer ${marker}` || request.headers.get('x-api-key') === marker,
        authorization: authorization !== null, cookies: request.headers.has('cookie'),
        query: request.url.includes('?'), body: request.body !== null, capped,
      })
    } catch {
      if (!reported) failed()
      reported = true
      return notFound()
    }
    if (!readable || capped) return notFound()
    return new Response(request.method === 'GET' ? documents[path] : null, { headers })
  }
}

export function summaryResponse(input: { request: Request; peer: string | undefined; reader: string; summary: ReturnType<typeof openDecoyLog>['summary'] }): Response {
  if (input.peer !== input.reader || input.request.method !== 'GET' ||
      new URL(input.request.url).pathname !== '/v1/summary' || input.request.url.includes('?')) return notFound()
  try {
    return Response.json(input.summary(), { headers: { 'cache-control': 'no-store' } })
  } catch {
    return new Response(null, { status: 503, headers })
  }
}
