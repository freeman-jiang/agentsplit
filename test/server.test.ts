// The platform rules whose failure stays silent: a wrong cache header keeps
// old code in browsers after a deploy, and a wrong schedule never runs the
// recurring expenses.
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'
import { assetHandler, clientFiles, loadAssets } from '../src/server/assets'
import { readOperatorSettings, readSettings } from '../src/server/core/config'
import { nextRun } from '../src/server/hourly'
import { OPENAI_APPS_CHALLENGE_PATH, openaiAppsChallengeResponse } from '../src/server/public-pages'

describe('static files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentsplit-assets-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>AgentSplit</title>')
  writeFileSync(join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {})')
  writeFileSync(join(dir, 'manifest.webmanifest'), '{"name":"AgentSplit"}')
  const chunk = 'export const a = 1;'.repeat(100)
  writeFileSync(join(dir, 'assets', 'index-abc123.js'), chunk)
  writeFileSync(join(dir, 'assets', 'index-abc123.js.gz'), gzipSync(chunk))
  const assets = loadAssets({ dir, baseUrl: 'https://app.example' })
  if (!assets) throw new Error('no assets')
  const serve = assetHandler(assets)
  const get = (path: string, headers: Record<string, string> = {}) => serve(new Request(`https://app.example${path}`, { headers }))

  it('keeps hashed files for a year and revalidates everything else', async () => {
    expect((await get('/assets/index-abc123.js')).headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    for (const path of ['/', '/index.html', '/sw.js', '/manifest.webmanifest', '/home-1234/expenses'])
      expect((await get(path)).headers.get('cache-control'), path).toBe('no-cache')
  })

  it('serves the SPA page for app paths, but never for a missing chunk', async () => {
    const page = await get('/home-1234/expenses')
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await page.text()).toContain('<title>AgentSplit</title>')
    expect((await get('/assets/index-old999.js')).status).toBe(404)
  })

  it('answers a matching ETag with 304, and sends the compressed copy only to clients that accept it', async () => {
    const first = await get('/')
    const etag = first.headers.get('etag') ?? ''
    expect((await get('/', { 'if-none-match': etag })).status).toBe(304)
    const zipped = await get('/assets/index-abc123.js', { 'accept-encoding': 'gzip, br;q=0' })
    expect(zipped.headers.get('content-encoding')).toBe('gzip')
    expect(zipped.headers.get('vary')).toBe('Accept-Encoding')
    const plain = await get('/assets/index-abc123.js', { 'accept-encoding': 'gzip;q=0' })
    expect(plain.headers.get('content-encoding')).toBeNull()
    expect(await plain.text()).toBe(chunk)
  })
})

describe('the client build at start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentsplit-build-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  // Link previews ignore relative image URLs, and only the server knows its public origin.
  it('writes the public origin into the page’s share-preview URLs, in every encoding', async () => {
    writeFileSync(join(dir, 'index.html'), '<meta property="og:image" content="/banner.png" /><meta property="og:url" content="/" /><meta name="twitter:image" content="/banner.png" />')
    writeFileSync(join(dir, 'index.html.gz'), gzipSync('stale'))
    const serve = clientFiles({ dir, baseUrl: 'https://agentsplit.example/ignored' })
    const expected =
      '<meta property="og:image" content="https://agentsplit.example/banner.png" /><meta property="og:url" content="https://agentsplit.example/" /><meta name="twitter:image" content="https://agentsplit.example/banner.png" />'
    expect(await (await serve(new Request('https://agentsplit.example/groups'))).text()).toBe(expected)
    const zipped = await serve(new Request('https://agentsplit.example/', { headers: { 'accept-encoding': 'gzip' } }))
    expect(zipped.headers.get('content-encoding')).toBe('gzip')
    expect(gunzipSync(new Uint8Array(await zipped.arrayBuffer())).toString()).toBe(expected)
    const brotli = await serve(new Request('https://agentsplit.example/', { headers: { 'accept-encoding': 'br, gzip' } }))
    expect(brotli.headers.get('content-encoding')).toBe('br')
    expect(brotliDecompressSync(new Uint8Array(await brotli.arrayBuffer())).toString()).toBe(expected)
  })

  // A wrong CLIENT_DIR would otherwise pass the health checks and answer every page with 404.
  it('stops the start when CLIENT_DIR names no build', () => {
    const missing = join(dir, 'missing')
    expect(() => clientFiles({ dir: missing, baseUrl: 'https://agentsplit.example' })).toThrow(`Set CLIENT_DIR to the client build: ${missing} has none`)
  })
})

describe('hourly job', () => {
  it('runs at minute 7 of the next hour, and never twice for one hour', () => {
    expect(nextRun(new Date('2026-11-05T10:00:00Z'), 7).toISOString()).toBe('2026-11-05T10:07:00.000Z')
    expect(nextRun(new Date('2026-11-05T10:07:00Z'), 7).toISOString()).toBe('2026-11-05T11:07:00.000Z')
    expect(nextRun(new Date('2026-11-05T23:59:59Z'), 7).toISOString()).toBe('2026-11-06T00:07:00.000Z')
  })
})

describe('settings', () => {
  const env = {
    BASE_URL: 'https://a.example',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    DATABASE_URL: 'postgresql://localhost/db',
    S3_UPLOAD_ENDPOINT: 'http://garage:3900',
    S3_UPLOAD_KEY: 'key',
    S3_UPLOAD_SECRET: 'secret',
  }
  // A bad setting must stop the start, not the first sign-in hours later.
  it('refuses a short secret, a missing setting and a malformed number at start', () => {
    // The base settings start; each case below changes one of them.
    expect(readSettings(env).app.baseUrl).toBe('https://a.example')
    expect(() => readSettings({ ...env, BETTER_AUTH_SECRET: 'short' })).toThrow('Set BETTER_AUTH_SECRET to at least 32 characters')
    expect(() => readSettings({ ...env, GOOGLE_CLIENT_ID: ' ' })).toThrow('Set GOOGLE_CLIENT_ID')
    expect(() => readSettings({ ...env, DATABASE_POOL_SIZE: '10k' })).toThrow('Set DATABASE_POOL_SIZE to a whole number of connections')
    expect(() => readSettings({ ...env, RECEIPT_DOWNLOADS: 'presign' })).toThrow('Set RECEIPT_DOWNLOADS to stream or redirect')
  })

  // The operator command that encrypts the stored tokens must use the server's key, or the server can never read them.
  it('refuses the same secrets in the operator commands as at start', () => {
    expect(readOperatorSettings({ BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET }).secret).toBe(env.BETTER_AUTH_SECRET)
    expect(readOperatorSettings({}).secret).toBeUndefined()
    for (const read of [readSettings, readOperatorSettings]) {
      expect(() => read({ ...env, BETTER_AUTH_SECRET: 'short' })).toThrow('Set BETTER_AUTH_SECRET to at least 32 characters')
      expect(() => read({ ...env, BETTER_AUTH_SECRETS: 'a,b' })).toThrow('Unset BETTER_AUTH_SECRETS')
    }
  })

  // systemd drops the backslash of an unquoted \n, so a key without quotes arrives as one broken line.
  // Only the first Apple sign-in would sign with it, so the start must refuse it.
  it('refuses an Apple key that does not parse as a P-256 key at start', () => {
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trim()
    const apple = { APPLE_TEAM_ID: 'TEAM', APPLE_KEY_ID: 'KEY', APPLE_SERVICES_ID: 'web.example', APPLE_APP_BUNDLE_ID: 'app.example' }
    const written = pem.replaceAll('\n', '\\n')
    expect(readSettings({ ...env, ...apple, APPLE_PRIVATE_KEY: written }).app.apple?.privateKey).toBe(pem)
    for (const read of [readSettings, readOperatorSettings]) {
      expect(() => read({ ...env, ...apple, APPLE_PRIVATE_KEY: written.replaceAll('\\n', 'n') })).toThrow('APPLE_PRIVATE_KEY')
      const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
      expect(() => read({ ...env, ...apple, APPLE_PRIVATE_KEY: rsa.replaceAll('\n', '\\n') })).toThrow('APPLE_PRIVATE_KEY')
      // A P-256 key in SEC1 form parses, but the client secret's signer takes PKCS #8 only.
      const sec1 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'sec1', format: 'pem' }).toString()
      expect(() => read({ ...env, ...apple, APPLE_PRIVATE_KEY: sec1.replaceAll('\n', '\\n') })).toThrow('APPLE_PRIVATE_KEY')
    }
  })

  // A half-set relay would send Apple's calls direct from a host that cannot reach Apple, and the first sign-in would hang.
  it('takes the Apple relay as an https origin with a long secret, both set or both unset, and only with the Apple settings', () => {
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const apple = { APPLE_TEAM_ID: 'TEAM', APPLE_KEY_ID: 'KEY', APPLE_SERVICES_ID: 'web.example', APPLE_APP_BUNDLE_ID: 'app.example', APPLE_PRIVATE_KEY: pem.replaceAll('\n', '\\n') }
    const relay = { APPLE_PROXY_URL: 'https://relay.example/', APPLE_PROXY_SECRET: 's'.repeat(32) }
    expect(readSettings({ ...env, ...apple }).app.apple?.relay).toBeUndefined()
    for (const read of [(e: Record<string, string>) => readSettings(e).app.apple, (e: Record<string, string>) => readOperatorSettings(e).apple]) {
      expect(read({ ...env, ...apple, ...relay })?.relay).toEqual({ url: 'https://relay.example', secret: 's'.repeat(32) })
      expect(() => read({ ...env, ...apple, APPLE_PROXY_URL: relay.APPLE_PROXY_URL })).toThrow('Set APPLE_PROXY_URL and APPLE_PROXY_SECRET, or unset both')
      expect(() => read({ ...env, ...apple, APPLE_PROXY_SECRET: relay.APPLE_PROXY_SECRET })).toThrow('Set APPLE_PROXY_URL and APPLE_PROXY_SECRET, or unset both')
      expect(() => read({ ...env, ...relay })).toThrow('Unset APPLE_PROXY_URL and APPLE_PROXY_SECRET, or set the Apple settings')
      for (const url of ['https://Relay.Example', 'https://relay.example:443/'])
        expect(read({ ...env, ...apple, ...relay, APPLE_PROXY_URL: url })?.relay?.url, url).toBe('https://relay.example')
      // Each of these parses, but check-egress sends the text as written, or it names another host.
      const refused = ['http://relay.example', 'https://relay.example/auth', 'https://relay.example//', 'https://relay.example?x=1', 'https://relay.example?', 'https://user@relay.example', 'relay.example']
      refused.push('https://relay.example/..', 'https://relay.example\\', 'https://@relay.example', 'https://relay.example:', 'https://re\tlay.example', 'https://relay.example.', 'https://relay.example:99999')
      // Apple's own origin would get the secret.
      for (const url of [...refused, 'https://appleid.apple.com', 'https://APPLEID.APPLE.COM:443/', 'https://appleid.apple.com.', 'https://appleid.apple.com:8443'])
        expect(() => read({ ...env, ...apple, ...relay, APPLE_PROXY_URL: url }), url).toThrow('Set APPLE_PROXY_URL to the https origin of the relay')
      // A line break would end the header early: the first Apple call would throw, and check-egress would send a second header.
      for (const secret of ['short', `${'s'.repeat(32)}\r\nx-other: 1`, `${'s'.repeat(32)} s`])
        expect(() => read({ ...env, ...apple, ...relay, APPLE_PROXY_SECRET: secret })).toThrow('Set APPLE_PROXY_SECRET to at least 32 printable ASCII characters')
    }
  })

  // Where browsers cannot reach the storage, a redirect would break every receipt image.
  it('streams receipts unless RECEIPT_DOWNLOADS=redirect, and then allows the endpoint origin', () => {
    expect(readSettings(env).app.receiptDownloads).toEqual({ mode: 'stream' })
    const r2 = { ...env, S3_UPLOAD_ENDPOINT: 'https://account.r2.cloudflarestorage.com', RECEIPT_DOWNLOADS: 'redirect' }
    expect(readSettings(r2).app.receiptDownloads).toEqual({ mode: 'redirect', origin: 'https://account.r2.cloudflarestorage.com' })
  })

  it('reads OPENAI_APPS_CHALLENGE as an optional trimmed string', () => {
    expect(readSettings(env).app.openaiAppsChallenge).toBeUndefined()
    expect(readSettings({ ...env, OPENAI_APPS_CHALLENGE: '' }).app.openaiAppsChallenge).toBeUndefined()
    expect(readSettings({ ...env, OPENAI_APPS_CHALLENGE: '   ' }).app.openaiAppsChallenge).toBeUndefined()
    expect(readSettings({ ...env, OPENAI_APPS_CHALLENGE: '  verify-token-123  ' }).app.openaiAppsChallenge).toBe('verify-token-123')
  })
})

describe('OpenAI apps challenge', () => {
  const url = `https://app.example${OPENAI_APPS_CHALLENGE_PATH}`

  it('answers 404 plain text when unset and 200 with the exact token when set', async () => {
    const unsetGet = openaiAppsChallengeResponse({ request: new Request(url), token: undefined })
    expect(unsetGet.status).toBe(404)
    expect(unsetGet.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(unsetGet.headers.get('cache-control')).toBe('no-store')

    const unsetHead = openaiAppsChallengeResponse({ request: new Request(url, { method: 'HEAD' }), token: undefined })
    expect(unsetHead.status).toBe(404)
    expect(await unsetHead.text()).toBe('')

    const setGet = openaiAppsChallengeResponse({ request: new Request(url), token: 'token-abc_123' })
    expect(setGet.status).toBe(200)
    expect(setGet.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(setGet.headers.get('cache-control')).toBe('no-store')
    expect(await setGet.text()).toBe('token-abc_123')

    const setHead = openaiAppsChallengeResponse({ request: new Request(url, { method: 'HEAD' }), token: 'token-abc_123' })
    expect(setHead.status).toBe(200)
    expect(setHead.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(setHead.headers.get('cache-control')).toBe('no-store')
    expect(await setHead.text()).toBe('')

    const post = openaiAppsChallengeResponse({ request: new Request(url, { method: 'POST' }), token: 'token-abc_123' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
    expect(post.headers.get('cache-control')).toBe('no-store')
  })
})
