// The calls of one RPC request share its database connection (app.ts). The
// server runs them one after another (src/server/rpc.ts): two writes that ran
// at once on one connection would share one transaction, so a failing write
// rolled back the other, or a commit kept half of another. Silent in
// development, where a screen rarely sends two writes in the same 5 ms.
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { expenses } from '../../db/schema/app'
import { draft } from '../kit/drafts'
import { BASE, startHarness, type Harness } from './harness'

let h: Harness
let cookie = ''
const people = ['bw-pa', 'bw-pb']
beforeAll(async () => {
  h = await startHarness()
  cookie = (await h.account('bw-alice', { name: 'Alice' })).cookie
  await h.group({ id: 'bw', people, members: [['bw-alice', 'bw-pa', 'admin']] })
})
afterAll(() => h.close())

const create = (data: { id: number; expenseId: string }) => ({
  _tag: 'Request',
  id: String(data.id),
  tag: 'expenses.create',
  headers: [],
  payload: {
    groupId: 'bw',
    expenseId: data.expenseId,
    idempotencyKey: `bw-key-${String(data.id).padStart(4, '0')}-0000`,
    expense: draft({ payer: 'bw-pa', people, title: `Expense ${data.id}`, amount: '10.00' }),
  },
})

/** The exit tag of each call of one request, by call ID. */
async function post(calls: object[]) {
  const response = await h.fetch(
    new Request(`${BASE}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: BASE }, body: JSON.stringify(calls) }),
  )
  const messages = (await response.json()) as { _tag: string; requestId: string; exit: { _tag: string; cause?: { error?: { _tag: string } }[] } }[]
  return Object.fromEntries(messages.filter((m) => m._tag === 'Exit').map((m) => [m.requestId, m.exit._tag === 'Success' ? 'Success' : m.exit.cause?.[0]?.error?._tag]))
}

describe('the writes of one RPC request', () => {
  it('do not fail or lose each other', async () => {
    expect(await post([create({ id: 1, expenseId: 'bw-expense-000000001' })])).toEqual({ '1': 'Success' })
    // The second call creates an expense that exists, so it fails inside its transaction.
    expect(await post([create({ id: 2, expenseId: 'bw-expense-000000002' }), create({ id: 3, expenseId: 'bw-expense-000000001' })])).toEqual({
      '2': 'Success',
      '3': 'Conflict',
    })
    const stored = await h.withDb((db) => db.select({ id: expenses.id }).from(expenses).where(eq(expenses.id, 'bw-expense-000000002')))
    expect(stored).toHaveLength(1)
  })

  it('do not start after the client interrupts them', async () => {
    // The interrupt reaches the call during its session check, before its write starts.
    await post([create({ id: 4, expenseId: 'bw-expense-000000003' }), { _tag: 'Interrupt', requestId: '4' }])
    const stored = await h.withDb((db) => db.select({ id: expenses.id }).from(expenses).where(eq(expenses.id, 'bw-expense-000000003')))
    expect(stored).toHaveLength(0)
  })
})
