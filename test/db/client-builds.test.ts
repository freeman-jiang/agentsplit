// The version gate (docs/CLIENT-COMPATIBILITY.md, "Version gate"). An iPhone
// build below the minimum must not reach the signed-in calls, or a contract
// change after its last frozen check breaks it in silence. The gate must also
// leave everything else alone: browsers, agents and supported builds.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { CENSUS_BUILDS, clientCensus } from '../../src/server/clients'
import { BUILD_HEADERS, CLIENT_HEADERS, UPDATE_REQUIRED } from '../../src/shared/clients'
import { BASE, startHarness, testApp, type Harness } from './harness'

const BUILDS = { minimum: '1.261201.1000', recommended: '1.261210.1000', storeUrl: 'https://apps.apple.com/app/id0000000000' }

let h: Harness
let cookie = ''
beforeAll(async () => {
  h = await startHarness({ iosBuilds: BUILDS })
  cookie = (await h.account('gate', { name: 'Gia' })).cookie
})
afterAll(() => h.close())

const app = (build: string) => ({ [CLIENT_HEADERS.platform]: 'ios', [CLIENT_HEADERS.version]: '1.0', [CLIENT_HEADERS.build]: build })

async function call(data: { tag: string; payload: string; headers?: Record<string, string>; signedIn?: boolean; send?: (request: Request) => Promise<Response> }) {
  const response = await (data.send ?? h.fetch)(
    new Request(`${BASE}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE, ...(data.signedIn === false ? {} : { cookie }), ...data.headers },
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

// The gate comes before the session check: a build that must update gets the update screen,
// not a sign-in that it would only finish to be refused.
it('refuses a build below the minimum also without a session', async () => {
  expect((await call({ tag: 'groups.list', payload: 'null', headers: app('1.261130.2359'), signedIn: false })).exit).toEqual(refusal)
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
    { ...app('1.261130.2359'), [CLIENT_HEADERS.build]: 'beta' },
    { ...app('1.261130.2359'), [CLIENT_HEADERS.build]: '1.261130.2359.1' },
  ]) {
    expect((await call({ tag: 'groups.list', payload: 'null', headers })).exit._tag).toBe('Success')
  }
})

// A Debug build names no build (Config.build in Config.swift), so a minimum never locks out a developer or the UI tests.
it('answers an app that names no build', async () => {
  const { [CLIENT_HEADERS.build]: _build, ...debug } = app('1')
  expect((await call({ tag: 'groups.list', payload: 'null', headers: debug })).exit._tag).toBe('Success')
})

it('publishes no build headers while the builds are unset', async () => {
  const unset = testApp({ pool: h.pool, iosBuilds: { minimum: null, recommended: null, storeUrl: null } })
  const { headers, exit } = await call({ tag: 'session.me', payload: 'null', send: (request) => unset.fetch(request) })
  expect(exit._tag).toBe('Success')
  for (const header of Object.values(BUILD_HEADERS)) expect(headers.get(header), header).toBeNull()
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
  // Without a session, made-up headers do not count.
  await call({ tag: 'session.me', payload: 'null', headers: app('1.999999.9999'), signedIn: false })
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  await h.app.scheduled(new Date('2026-12-01T11:00:00Z'))
  await h.app.scheduled(new Date('2026-12-01T12:00:00Z'))
  const census = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('by app build'))
  log.mockRestore()
  // A browser and a caller without a session are not counted, and each report starts a new count.
  expect(census).toEqual(['Hourly job: RPC calls by app build in the last hour: ios 1.0 (1.261215.0800): 2, ios 1.0 (1.261130.2359): 1'])
})

it('counts the builds past the census limit together', () => {
  const census = clientCensus()
  for (let i = 0; i <= CENSUS_BUILDS; i++) census.count({ platform: 'ios', version: '1.0', build: `1.261201.${1000 + i}` })
  census.count({ platform: 'ios', version: '1.0', build: '1.261201.1000' })
  const report = census.report() ?? ''
  expect(report.startsWith('ios 1.0 (1.261201.1000): 2, ')).toBe(true)
  expect(report.split(', ')).toHaveLength(CENSUS_BUILDS + 1)
  expect(report.endsWith(', other builds: 1')).toBe(true)
  expect(census.report()).toBeNull()
})
