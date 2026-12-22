// Verifies that the built client keeps Dashboard and Better Auth out of the
// signed-out landing chunk graph and PDF.js out of every static import, and
// that consumeBootMe decodes and clears the one-shot early session.me fetch.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { consumeBootMe, RpcFailure } from '../src/client/rpc'
import { REQUEST_ID_RESPONSE_HEADER } from '../src/shared/ids'

const CLIENT_DIR = 'dist/client'
const ASSETS_DIR = join(CLIENT_DIR, 'assets')

/** Static ES imports (`import ... from "./chunk.js"`) reachable from `roots`. */
function reachableChunks(roots: readonly string[]): Set<string> {
  const seen = new Set<string>()
  const walk = (name: string) => {
    if (seen.has(name)) return
    const file = join(ASSETS_DIR, name)
    if (!existsSync(file)) return
    seen.add(name)
    const code = readFileSync(file, 'utf8')
    for (const match of code.matchAll(/import[^"']*["']\.\/([^"']+\.js)["']/g)) {
      const dep = match[1]
      if (dep) walk(dep)
    }
  }
  for (const root of roots) walk(root)
  return seen
}

const DASHBOARD_AND_AUTH_CHUNKS = [
  /^-dashboard-/,
  /^row-/,
  /^name-form-/,
  /^currency-select-/,
  /^native-select-/,
  /^useInfiniteQuery-/,
  /^totals-/,
  /^net-/,
  /^category-icon-/,
  /^auth-client-/,
]

describe('landing bundle graph', () => {
  it('keeps Dashboard-only chunks and auth-client out of the up-front and landing chunk graphs', () => {
    const htmlPath = join(CLIENT_DIR, 'index.html')
    expect(existsSync(htmlPath), 'Run `bun run build` before `bun run test`').toBe(true)
    const html = readFileSync(htmlPath, 'utf8')
    const upfront = [...html.matchAll(/(?:src|href)="\/assets\/([^"]+\.js)"/g)].map((m) => m[1] ?? '').filter(Boolean)
    expect(upfront.length).toBeGreaterThan(0)

    const allAssets = readdirSync(ASSETS_DIR).filter((file) => file.endsWith('.js'))
    const dashboardChunk = allAssets.find((file) => /^-dashboard-/.test(file))
    const landingSectionsChunk = allAssets.find((file) => /^-landing-sections-/.test(file))
    expect(dashboardChunk, 'Dashboard must be split into its own lazy chunk').toBeDefined()
    expect(landingSectionsChunk, 'Below-the-fold landing sections must be split into a lazy chunk').toBeDefined()

    const signedOutGraph = reachableChunks([...upfront, landingSectionsChunk!])
    for (const forbidden of DASHBOARD_AND_AUTH_CHUNKS) {
      const leaked = [...signedOutGraph].filter((file) => forbidden.test(file))
      expect(leaked, `Signed-out landing graph must not statically import ${forbidden}`).toEqual([])
    }
  })

  // PDF.js is larger than the rest of the app. One static import, in any screen, would load it for every visitor of that screen.
  it('loads PDF.js only through import(), and never with the page', () => {
    const html = readFileSync(join(CLIENT_DIR, 'index.html'), 'utf8')
    const chunks = readdirSync(ASSETS_DIR).filter((file) => file.endsWith('.js'))
    const preview = chunks.find((file) => /^pdf-preview-/.test(file))
    expect(preview, 'The PDF preview must be split into its own lazy chunk').toBeDefined()
    expect(html).not.toMatch(/\/assets\/[^"]*pdf/i)
    expect(chunks.filter((file) => file !== preview && reachableChunks([file]).has(preview!))).toEqual([])
    // The library itself is in no other chunk either. This name is in its messages to the worker, which minification keeps.
    const holders = chunks.filter((file) => readFileSync(join(ASSETS_DIR, file), 'utf8').includes('GetDocRequest'))
    expect(holders.filter((file) => !file.startsWith('pdf'))).toEqual([])
  })
})

describe('consumeBootMe', () => {
  const originalWindow = globalThis.window
  afterEach(() => {
    if (originalWindow === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true })
  })

  it('returns null when no boot session promise is present', () => {
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true })
    expect(consumeBootMe()).toBeNull()
  })

  it('decodes a successful boot response once and clears it for later refetches', async () => {
    const body = JSON.stringify([{ _tag: 'Exit', requestId: '0', exit: { _tag: 'Success', value: null } }])
    const bootWindow: { agentsplitBootMe?: Promise<{ readonly response: Response }> } = {
      agentsplitBootMe: Promise.resolve({ response: new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }) }),
    }
    Object.defineProperty(globalThis, 'window', { value: bootWindow, configurable: true, writable: true })
    const first = consumeBootMe()
    expect(first).not.toBeNull()
    expect(bootWindow.agentsplitBootMe).toBeUndefined()
    expect(consumeBootMe()).toBeNull()
    await expect(first).resolves.toBeNull()
  })

  it('preserves X-Request-Id on a non-OK boot response', async () => {
    const bootWindow: { agentsplitBootMe?: Promise<{ readonly response: Response }> } = {
      agentsplitBootMe: Promise.resolve({
        response: new Response('unavailable', { status: 503, headers: { [REQUEST_ID_RESPONSE_HEADER]: 'req-boot-503' } }),
      }),
    }
    Object.defineProperty(globalThis, 'window', { value: bootWindow, configurable: true, writable: true })
    const first = consumeBootMe()
    // Vitest's toSatisfy passes the rejected value as unknown.
    await expect(first).rejects.toSatisfy((error: unknown) => error instanceof RpcFailure && error.requestId === 'req-boot-503')
  })
})
