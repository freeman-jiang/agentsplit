// The version gate (docs/CLIENT-COMPATIBILITY.md, "Version gate"). An iPhone
// build below the minimum must not reach the signed-in calls, or a contract
// change after its last frozen check breaks it in silence. The gate must also
// leave everything else alone: browsers, agents and supported builds.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { BUILD_HEADERS, CLIENT_HEADERS, UPDATE_REQUIRED } from '../../src/shared/clients'
import { BASE, startHarness, type Harness } from './harness'

const BUILDS = { minimum: '1.261201.1000', recommended: '1.261210.1000', storeUrl: 'https://apps.apple.com/app/id0000000000' }

let h: Harness
let cookie = ''
beforeAll(async () => {
  h = await startHarness({ iosBuilds: BUILDS })
  cookie = (await h.account('gate', { name: 'Gia' })).cookie
})
afterAll(() => h.close())

const app = (build: string) => ({ [CLIENT_HEADERS.platform]: 'ios', [CLIENT_HEADERS.version]: '1.0', [CLIENT_HEADERS.build]: build })

async function call(data: { tag: string; payload: string; headers?: Record<string, string> }) {
  const response = await h.fetch(
    new Request(`${BASE}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE, cookie, ...data.headers },
      body: `[{"_tag":"Request","id":"1","tag":"${data.tag}","payload":${data.payload},"headers":[]}]`,
    }),
  )
  const [answer] = (await response.json()) as [{ exit: { _tag: string; cause?: [{ _tag: string; error?: unknown }] } }]
  return { headers: response.headers, exit: answer.exit }
}

const refusal = { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { _tag: 'Invalid', message: UPDATE_REQUIRED, reason: 'update' } }] }

it('refuses the signed-in calls of a build below the minimum', async () => {
  expect((await call({ tag: 'groups.list', payload: 'null', headers: app('1.261130.2359') })).exit).toEqual(refusal)
  expect((await call({ tag: 'account.revokeApiKey', payload: '{"keyId":"no-such-key"}', headers: app('1.261130.2359') })).exit).toEqual(refusal)
})

it('still answers session.me and the reference data for a build below the minimum', async () => {
  expect((await call({ tag: 'session.me', payload: 'null', headers: app('1.261130.2359') })).exit._tag).toBe('Success')
  expect((await call({ tag: 'reference.get', payload: 'null', headers: app('1.261130.2359') })).exit._tag).toBe('Success')
})

it('answers a supported build, a browser, and headers that it cannot read', async () => {
  for (const headers of [
    app('1.261201.1000'),
    app('1.261215.0800'),
    {},
    { ...app('1.261130.2359'), [CLIENT_HEADERS.platform]: 'android' },
    { ...app('1.261130.2359'), [CLIENT_HEADERS.version]: 'beta' },
  ]) {
    expect((await call({ tag: 'groups.list', payload: 'null', headers })).exit._tag).toBe('Success')
  }
})

it('publishes the supported builds on every RPC answer', async () => {
  const { headers } = await call({ tag: 'groups.list', payload: 'null' })
  expect(headers.get(BUILD_HEADERS.minimum)).toBe(BUILDS.minimum)
  expect(headers.get(BUILD_HEADERS.recommended)).toBe(BUILDS.recommended)
  expect(headers.get(BUILD_HEADERS.storeUrl)).toBe(BUILDS.storeUrl)
})

it('logs the RPC calls of each app build in the hourly job', async () => {
  await h.app.scheduled(new Date('2026-12-01T10:00:00Z'))
  await call({ tag: 'session.me', payload: 'null', headers: app('1.261215.0800') })
  await call({ tag: 'session.me', payload: 'null', headers: app('1.261215.0800') })
  await call({ tag: 'session.me', payload: 'null', headers: app('1.261130.2359') })
  await call({ tag: 'session.me', payload: 'null' })
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  await h.app.scheduled(new Date('2026-12-01T11:00:00Z'))
  await h.app.scheduled(new Date('2026-12-01T12:00:00Z'))
  const census = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('by app build'))
  log.mockRestore()
  // A browser is not counted, and each report starts a new count.
  expect(census).toEqual(['Hourly job: RPC calls by app build in the last hour: ios 1.0 (1.261215.0800): 2, ios 1.0 (1.261130.2359): 1'])
})
