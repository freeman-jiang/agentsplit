// The iPhone app speaks Effect RPC's JSON protocol by hand (ios/AgentSplit/Core/Client.swift),
// and an installed app keeps its reader for months. An upgrade of effect can change the
// envelope without any schema change, and test/ios-compat.test.ts compares only the
// schemas. So these are the app's exact request bytes and the exact answers it reads.
import { afterAll, beforeAll, expect, it } from 'vitest'
import { GROUP_DENIED } from '../../src/shared/errors'
import { BASE, startHarness, type Harness } from './harness'

let h: Harness
let cookie = ''
beforeAll(async () => {
  h = await startHarness()
  cookie = (await h.account('envelope', { name: 'Eve' })).cookie
})
afterAll(() => h.close())

/** The body that Client.swift encodes: one Request with these keys, in this order. */
const request = (tag: string, payload: string) => `[{"_tag":"Request","id":"7","tag":"${tag}","payload":${payload},"headers":[]}]`

async function answer(body: string) {
  const response = await h.fetch(new Request(`${BASE}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, cookie }, body }))
  expect(response.status).toBe(200)
  return response.json()
}

it('answers a success as the app reads it', async () => {
  expect(await answer(request('session.me', 'null'))).toEqual([
    { _tag: 'Exit', requestId: '7', exit: { _tag: 'Success', value: { userId: 'envelope', name: 'Eve', email: expect.any(String) } } },
  ])
})

it('answers a declared error as the app reads it', async () => {
  expect(await answer(request('groups.get', '{"groupId":"no-such-group"}'))).toEqual([
    { _tag: 'Exit', requestId: '7', exit: { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { _tag: 'Forbidden', message: GROUP_DENIED } }] } },
  ])
})

// The app words a failure without a Fail cause as "no answer" (Failure.describe).
it('answers an undeclared failure without a Fail cause', async () => {
  expect(await answer(request('no.such.procedure', 'null'))).toEqual([
    { _tag: 'Exit', requestId: '7', exit: { _tag: 'Failure', cause: [{ _tag: 'Die', defect: 'Unknown request tag: no.such.procedure' }] } },
  ])
})
