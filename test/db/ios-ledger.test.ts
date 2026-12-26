// Exercise the bundle that ships in the iPhone app against an isolated server,
// over the same RPC and session cookie as the web client. A stale bundle, or a
// form rule that drifts from the server's, can otherwise save a plausible but
// wrong share.
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import type { Bridge } from '../../scripts/ios-bridge'
import { id21 } from '../kit/ids'
import { startHarness, webRpc } from './harness'

type Input<K extends keyof Bridge> = Bridge[K]['input']['Type']
type Output<K extends keyof Bridge> = Bridge[K]['output']['Type']

/** The bundle in a fresh context, with the localStorage that JavaScriptCore gets from the app. */
async function loadBundle() {
  const stored = new Map<string, string>()
  const localStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) }
  const context: { localStorage: typeof localStorage; AgentSplit?: { call: (name: string, argument: string) => string } } = { localStorage }
  runInNewContext(await readFile('ios/AgentSplit/Ledger.js', 'utf8'), context)
  const entry = context.AgentSplit
  if (!entry) throw new Error('Ledger.js did not define AgentSplit')
  return <K extends keyof Bridge>(name: K, input: Input<K>): Output<K> => JSON.parse(entry.call(name, JSON.stringify(input))) as Output<K>
}

it('saves the shares the bundled form shows, through the web RPC, and settles them', async () => {
  const call = await loadBundle()
  const h = await startHarness()
  try {
    const groupId = 'lake'
    const people = ['a', 'b', 'c'].map((id) => ({ id, name: `Name ${id}`, deletedAt: null }))
    const { cookie } = await h.account('alex')
    await h.group({ id: groupId, people: people.map((p) => p.id), members: [['alex', 'c', 'admin']] })
    const rpc = async (tag: string, payload: object) => (await webRpc(h, { tag, payload, cookie })).exit
    const ok = async (tag: string, payload: object) => {
      const exit = await rpc(tag, payload)
      if (exit._tag !== 'Success') throw new Error(`${tag}: ${JSON.stringify(exit)}`)
      return exit.value
    }
    const net = async () => ((await ok('balances.list', { groupId })) as { currencies: { balances: { participantId: string; net: string }[] }[] }).currencies[0]?.balances.map((b) => [b.participantId, b.net])

    // A new expense, edited as the phone edits it: an amount split where only a's amount is typed.
    let state = call('newExpense', { groupId, people, viewer: 'c', defaultCurrency: 'USD' })
    const edit = (change: Input<'edit'>['edit']) => (state = call('edit', { state, people, edit: change }))
    edit({ type: 'fields', fields: { title: 'Dinner', expenseDate: '2026-12-12' } })
    edit({ type: 'amount', amount: '10.01' })
    edit({ type: 'splitMode', splitMode: 'amount' })
    edit({ type: 'weight', participantId: 'a', weight: '3.00' })
    const bill = call('evaluate', { state, people, viewer: 'c', documents: [], separator: '.' })
    expect(bill.issues).toEqual([])
    expect(bill.preview).toEqual({ a: '3.00', b: '3.50', c: '3.51' })
    expect(bill.figures?.personal).toMatchObject({ label: 'you lent', amount: '6.50' })
    if (!bill.input) throw new Error('no input')
    const expenseId = id21('dinner', 1)
    await ok('expenses.create', { groupId, expenseId, idempotencyKey: 'phone-dinner-0001', expense: bill.input })
    expect(await net()).toEqual([['a', '-3.00'], ['b', '-3.50'], ['c', '6.50']])

    // A second create of the same ID with a new key is a conflict, and the bundle words it as the web does.
    const again = await rpc('expenses.create', { groupId, expenseId, idempotencyKey: 'phone-dinner-0002', expense: bill.input })
    if (again._tag !== 'Failure') throw new Error('the second create saved')
    const cause = (again.cause as { _tag: string; error?: unknown }[]).find((c) => c._tag === 'Fail')
    expect(call('failure', { error: cause?.error, write: true }).kind).toBe('conflict')
    expect(call('failure', { error: { _tag: 'RpcFailure' }, write: true }).message).toBe('The server did not confirm the change. Try again. It will not be saved twice.')

    // Several payers and a refund: 6.00 comes back for b, received by a and c.
    state = call('newExpense', { groupId, people, viewer: 'c', defaultCurrency: 'USD' })
    edit({ type: 'fields', fields: { title: 'Refund', expenseDate: '2026-12-12' } })
    edit({ type: 'amount', amount: '-6.00' })
    // Several payers start from the one payer with the whole amount, as the web form does.
    edit({ type: 'payerMode', payerMode: 'several' })
    edit({ type: 'payerAmount', participantId: 'a', amount: '-2.00' })
    expect(call('evaluate', { state, people, viewer: 'c', documents: [], separator: '.' }).remainder).toBe('Assigned $2.00 more than the amount')
    edit({ type: 'payerAmount', participantId: 'c', amount: '-4.00' })
    edit({ type: 'selectAll', selected: false })
    edit({ type: 'select', participantId: 'b', selected: true })
    const refund = call('evaluate', { state, people, viewer: 'c', documents: [], separator: '.' })
    expect(refund.issues).toEqual([])
    expect(refund.income).toBe(true)
    if (!refund.input) throw new Error('no refund input')
    await ok('expenses.create', { groupId, expenseId: id21('refund', 1), idempotencyKey: 'phone-refund-0001', expense: refund.input })
    expect(await net()).toEqual([['a', '-5.00'], ['b', '2.50'], ['c', '2.50']])

    // Each suggested settlement, recorded as the phone's payment form records it, clears the balances.
    const suggested = ((await ok('balances.list', { groupId })) as { currencies: { settlements: { from: string; to: string; amount: string }[] }[] }).currencies[0]?.settlements ?? []
    expect(suggested).toHaveLength(2)
    for (const [n, s] of suggested.entries()) {
      const payment = call('payment', { fields: { from: s.from, to: s.to, amount: s.amount, currency: 'USD', date: '2026-12-13', note: '' }, saved: null, people, documents: [], separator: '.' })
      expect(payment.message).toBeNull()
      if (!payment.input) throw new Error('no payment input')
      await ok('expenses.create', { groupId, expenseId: id21('payment', n + 1), idempotencyKey: `phone-payment-000${n + 1}`, expense: payment.input })
    }
    expect(await net()).toEqual([['a', '0.00'], ['b', '0.00'], ['c', '0.00']])

    // The saved dinner opens in the editor as it was saved, and an edit by shares updates it.
    const detail = (await ok('expenses.detail', { groupId, expenseId })) as { expense: Input<'fromExpense'>['expense'] & { revision: number } }
    state = call('fromExpense', { expense: detail.expense, people, documents: [] })
    expect(state).toMatchObject({ splitMode: 'amount', amount: '10.01', payer: 'c', weights: { a: '3.00', b: '3.50', c: '3.51' } })
    // The typed amounts stay as weights when the mode changes, so each share is typed again.
    edit({ type: 'splitMode', splitMode: 'shares' })
    edit({ type: 'weight', participantId: 'a', weight: '1' })
    edit({ type: 'weight', participantId: 'b', weight: '1' })
    edit({ type: 'weight', participantId: 'c', weight: '2' })
    edit({ type: 'amount', amount: '20.00' })
    const edited = call('evaluate', { state, people, viewer: 'c', documents: [], separator: '.' })
    expect(edited.preview).toEqual({ a: '5.00', b: '5.00', c: '10.00' })
    if (!edited.input) throw new Error('no edited input')
    await ok('expenses.update', { groupId, expenseId, expectedRevision: detail.expense.revision, idempotencyKey: 'phone-dinner-0003', expense: edited.input })
    expect(await net()).toEqual([['a', '-2.00'], ['b', '-1.50'], ['c', '3.50']])
  } finally {
    await h.close()
  }
})
