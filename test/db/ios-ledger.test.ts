// Exercise the actual iPhone bundle against an isolated server. A stale bundle
// or a change to the wire names can otherwise give a plausible but wrong share.
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import type { ExpenseCreateArgument } from '~/server/mcp/tools/expenses'
import { id21 } from '../kit/ids'
import { checked, startHarness } from './harness'

it('records the amounts shown by the bundled iOS calculator and settles them in the same currency', async () => {
  const context = {} as { preview: (text: string) => string }
  runInNewContext(await readFile('ios/AgentSplit/Ledger.js', 'utf8'), context)
  const h = await startHarness()
  try {
    const groupId = 'lake'
    const expenseId = id21('dinner', 1)
    const people = ['a', 'b', 'c']
    await h.account('alex')
    await h.group({ id: groupId, people, members: [['alex', 'c', 'admin']] })
    const headers = { authorization: `Bearer ${await h.apiKey('alex')}` }
    const form = {
      kind: 'expense', title: 'Dinner', vendor: '', notes: '', categoryId: 8, expenseDate: '2026-12-12',
      currency: 'USD', amount: '10.01', payer: 'c', multiple: false, payerAmounts: {},
      splitMode: 'amount', selected: people, weights: { a: '3.00' },
    }
    const preview = (changes: Partial<Omit<typeof form, 'weights'>> & { weights?: Record<string, string> }) =>
      JSON.parse(context.preview(JSON.stringify({ form: { ...form, ...changes }, viewer: 'c', people: people.map((id) => ({ id, name: id })) }))) as {
        expense: ExpenseCreateArgument
        issues: string[]
        portions: Record<string, string>
      }
    const bill = preview({})
    expect(bill.issues).toEqual([])
    expect(bill.portions).toEqual({ a: '3.00', b: '3.50', c: '3.51' })
    const create = { name: 'create_expense', args: { groupId, expenseId, expense: bill.expense }, headers }
    await checked(h, create)
    expect(await h.mcp.failure(create)).toMatchObject({ code: 'CONFLICT' })
    const account = () => checked(h, { name: 'get_participant_balances', args: { groups: [{ groupId }] }, headers })
    expect((await account())['totals']).toEqual([{ currencyCode: 'USD', amount: '6.50' }])
    const payment = preview({ kind: 'payment', categoryId: 1, title: 'Payment', amount: '3.50', payer: 'b', selected: ['c'], splitMode: 'evenly', weights: {} })
    await checked(h, { name: 'create_expense', args: { groupId, expense: payment.expense }, headers })
    expect((await account())['totals']).toEqual([{ currencyCode: 'USD', amount: '3.00' }])
    const edited = preview({ splitMode: 'shares', weights: { a: '1', b: '1', c: '2' }, amount: '20.00' })
    const edit = { name: 'update_expense', args: { groupId, expenseId, expectedRevision: 1, changes: edited.expense }, headers }
    await checked(h, edit)
    expect(await h.mcp.failure(edit)).toMatchObject({ code: 'CONFLICT' })
    expect((await account())['totals']).toEqual([{ currencyCode: 'USD', amount: '6.50' }])
    await checked(h, { name: 'delete_expense', args: { groupId, expenseId, expectedRevision: 2 }, headers })
    expect((await account())['totals']).toEqual([{ currencyCode: 'USD', amount: '-3.50' }])
  } finally {
    await h.close()
  }
})
