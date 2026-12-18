// Numeric fields on both forms: the web form and the iPhone app's bundle check typed text with
// the same rules, before validateExpense parses it, and never turn invalid text into a valid amount.
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Bridge } from '../scripts/ios-bridge'
import { check, editForm, newExpenseState, payerRemainderText, type FormEdit, type FormState } from '~/client/components/expense-form-state'
import { paymentDraft, type PaymentFields } from '~/client/components/payment-draft'

const people = ['pa', 'pb', 'pc']
const base = (over: Partial<FormState> = {}): FormState => ({
  ...newExpenseState({ groupId: 'g', participants: people, viewer: 'pb', defaultCurrency: 'USD', prefill: {} }),
  title: 'Dinner',
  amount: '12.30',
  ...over,
})
const issueOf = (state: FormState, field: string, separator = '.') => check(state, people, separator).issues.find((i) => i.field === field)
const rowIssue = (state: FormState, list: 'payers' | 'shares', id: string, separator = '.') =>
  check(state, people, separator).issues.find((i) => i.row?.list === list && i.row.participantId === id)

beforeEach(() => {
  const store = new Map<string, string>()
  globalThis.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  }
})

describe('the expense amount', () => {
  it('refuses more decimals than the currency has, trailing zeros included, and saves nothing', () => {
    const result = check(base({ amount: '12.340' }), people, '.')
    expect(result.resolved).toBeNull()
    expect(result.issues.find((i) => i.field === 'amount')).toMatchObject({ message: 'USD amounts have at most 2 decimal places.', live: true })
    expect(issueOf(base({ currency: 'JPY', amount: '300.0' }), 'amount')).toMatchObject({ message: 'JPY amounts have no decimal places.', live: true })
  })

  it('marks letters, extra separators, zero, too much and too long while typing', () => {
    for (const amount of ['12e3', '1.2.3', '0', '10000000.01', '9'.repeat(33), '1-2', '12 3'])
      expect(issueOf(base({ amount }), 'amount'), amount).toMatchObject({ live: true })
    expect(issueOf(base({ amount: '9'.repeat(33) }), 'amount')?.message).toBe('Enter at most 32 characters.')
    expect(issueOf(base({ amount: '10000000.01' }), 'amount')?.message).toBe('The amount must be at most 10,000,000.')
  })

  it('checks the length before it parses, so a huge paste never reaches a parser', () => {
    const result = check(base({ amount: '1'.repeat(200_000) }), people, '.')
    expect(result.issues.find((i) => i.field === 'amount')?.message).toBe('Enter at most 32 characters.')
    // The draft that validateExpense reads carries nothing of the paste.
    expect(result.draft.amount).toBe('')
    expect(result.draft.payers.map((p) => p.amount)).toEqual([''])
  })

  it('keeps incomplete text quiet while typing, but never saves it', () => {
    for (const amount of ['', '-', '.', '12.']) {
      const result = check(base({ amount }), people, '.')
      expect(result.resolved, amount).toBeNull()
      expect(result.issues.find((i) => i.field === 'amount'), amount).toMatchObject({ live: false })
    }
  })

  it('saves the canonical ledger text of what was typed', () => {
    const saved = (amount: string) => check(base({ amount }), people, '.').resolved?.amount
    expect(saved('.5')).toBe(50n)
    expect(saved('007.50')).toBe(750n)
    expect(saved(' 12.3 ')).toBe(1230n)
  })

  it("names the phone's decimal separator, and refuses the other one rather than guessing", () => {
    // The state keeps a period for the locale's separator; a period typed in a comma locale arrives as a comma.
    expect(issueOf(base({ amount: '1,234' }), 'amount', ',')).toMatchObject({ message: 'Use “,” for decimals, without thousands separators.', live: true })
    expect(issueOf(base({ amount: '1,234' }), 'amount', '.')).toMatchObject({ message: 'Use “.” for decimals, without thousands separators.', live: true })
    expect(issueOf(base({ amount: '12a' }), 'amount', ',')?.message).toBe('Enter an amount such as 12,34.')
  })
})

describe('payers, shares and exact amounts', () => {
  it('marks a payer with the wrong sign, too many decimals or too much at once', () => {
    const refund = base({ amount: '-12.30', payerMode: 'several', payerAmounts: { pa: '-10.00', pb: '2.30' } })
    expect(rowIssue(refund, 'payers', 'pb')).toMatchObject({ message: 'Each payment must be nonzero, with the same sign as the amount', live: true })
    expect(rowIssue(base({ payerMode: 'several', payerAmounts: { pa: '12.300' } }), 'payers', 'pa')).toMatchObject({ live: true })
    expect(rowIssue(base({ payerMode: 'several', payerAmounts: { pa: '99999999' } }), 'payers', 'pa')).toMatchObject({ message: 'The amount must be at most 10,000,000.', live: true })
    expect(check(base({ amount: '-12.30', payerMode: 'several', payerAmounts: { pa: '-10.00', pb: '-2.30' } }), people, '.').issues).toEqual([])
  })

  it.each(['shares', 'percentage'] as const)('checks the length of %s after adding a leading zero', (splitMode) => {
    const draft = (zeros: number) => base({ splitMode, weights: { pa: '.5' + '0'.repeat(zeros), pb: '49.5', pc: '50' } })
    const tooLong = check(draft(30), people, '.')
    expect(tooLong.resolved).toBeNull()
    expect(tooLong.issues[0]).toMatchObject({ row: { participantId: 'pa' }, live: true })
    const valid = check(draft(29), people, '.')
    expect(valid.issues).toEqual([])
    expect(valid.draft.shares[0]?.weight).toHaveLength(32)
  })

  it('keeps missing participants visible when the total is empty', () => {
    const state = base({ amount: '', payer: '', selected: {} })
    expect(check(state, people, '.').issues.map((issue) => issue.field)).toEqual(expect.arrayContaining(['amount', 'payers', 'shares']))
  })

  it('omits the remainder for invalid payer amounts', () => {
    for (const pa of ['-4', '0', '10000001']) {
      expect(payerRemainderText(base({ payerMode: 'several', payerAmounts: { pa } }), people)).toBeNull()
    }
  })

  it('keeps fractional shares and refuses negative, zero and malformed ones while typing', () => {
    const shares = (weight: string) => base({ amount: '100', splitMode: 'shares', weights: { pa: weight, pb: '1', pc: '1' } })
    expect(rowIssue(shares('-1'), 'shares', 'pa')).toMatchObject({ message: 'Shares cannot be negative.', live: true })
    for (const weight of ['a', '0', '1.2.3', '9'.repeat(33)]) expect(rowIssue(shares(weight), 'shares', 'pa'), weight).toMatchObject({ live: true })
    expect([...(check(shares('0.5'), people, '.').preview ?? [])]).toEqual([
      ['pa', '20.00'],
      ['pb', '40.00'],
      ['pc', '40.00'],
    ])
  })

  it('caps a percentage at 100 and keeps fractional percentages that add up', () => {
    const percent = (weights: Record<string, string>) => base({ amount: '100', splitMode: 'percentage', weights })
    expect(rowIssue(percent({ pa: '150', pb: '0', pc: '0' }), 'shares', 'pa')).toMatchObject({ message: 'A percentage must be at most 100.', live: true })
    expect(check(percent({ pa: '25.5', pb: '24.5', pc: '50' }), people, '.').issues).toEqual([])
  })

  it('checks a typed exact amount against the currency and the sign of the total', () => {
    const exact = (over: Partial<FormState>) => base({ splitMode: 'amount', weights: { pa: '-4.30' }, edits: { pa: 'edited' }, ...over })
    expect(rowIssue(exact({ amount: '-12.30', weights: { pa: '-4.1.0' } }), 'shares', 'pa')).toMatchObject({ live: true })
    expect(rowIssue(exact({ amount: '12.30' }), 'shares', 'pa')).toMatchObject({ message: 'Each amount must be nonzero, with the same sign as the total', live: true })
    expect(rowIssue(exact({ currency: 'JPY', amount: '300', weights: { pa: '100.0' } }), 'shares', 'pa')).toMatchObject({ message: 'JPY amounts have no decimal places.', live: true })
    expect(check(exact({ amount: '-12.30' }), people, '.').resolved?.shares.map((s) => s.amount)).toEqual([-430n, -400n, -400n])
  })
})

describe('the sign control', () => {
  it('switches the sign of the amount, a payer and an exact amount as typed edits', () => {
    const apply = (state: FormState, edit: FormEdit) => editForm(state, people, edit)
    expect(apply(base({ amount: '12.30' }), { type: 'negate', field: 'amount' }).amount).toBe('-12.30')
    expect(apply(base({ amount: '-12.30' }), { type: 'negate', field: 'amount' }).amount).toBe('12.30')
    expect(apply(base({ amount: '' }), { type: 'negate', field: 'amount' }).amount).toBe('-')
    const several = base({ amount: '-12.30', payerMode: 'several', payerAmounts: { pa: '2.30' } })
    expect(apply(several, { type: 'negate', field: 'payers', participantId: 'pa' }).payerAmounts['pa']).toBe('-2.30')
    // An auto-filled exact amount becomes a typed one with the other sign.
    const exact = apply(base({ amount: '-12.30', splitMode: 'amount' }), { type: 'negate', field: 'shares', participantId: 'pa' })
    expect(exact.weights['pa']).toBe('4.10')
    expect(exact.edits['pa']).toBe('edited')
  })
})

describe('the payment amount', () => {
  const fields: PaymentFields = { from: 'pa', to: 'pb', amount: '5.00', currency: 'USD', date: '2026-12-13', note: '' }
  const pay = (amount: string, over: Partial<PaymentFields> = {}, separator = '.') =>
    paymentDraft({ fields: { ...fields, ...over, amount }, saved: null, participantIds: new Set(people), separator })

  it('refuses a sign, letters, extra cents and yen decimals on the field, and saves the canonical text', () => {
    expect(pay('5.000')).toMatchObject({ ok: false, amount: { message: 'USD amounts have at most 2 decimal places.', live: true } })
    expect(pay('-5')).toMatchObject({ ok: false, amount: { message: 'A payment cannot be negative.', live: true } })
    expect(pay('4k')).toMatchObject({ ok: false, amount: { live: true } })
    expect(pay('1.1', { currency: 'JPY' }, ',')).toMatchObject({ ok: false, amount: { message: 'JPY amounts have no decimal places.', live: true } })
    expect(pay('4.')).toMatchObject({ ok: false, amount: { live: false } })
    const ok = pay('4.5')
    expect(ok.ok && ok.draft.amount).toBe('4.5')
    expect(ok.ok && ok.resolved.amount).toBe(450n)
  })
})

type Input<K extends keyof Bridge> = Bridge[K]['input']['Type']
type Output<K extends keyof Bridge> = Bridge[K]['output']['Type']

async function bundle() {
  const context: { localStorage: object; AgentSplit?: { call: (name: string, argument: string) => string } } = {
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
  }
  runInNewContext(await readFile('ios/AgentSplit/Ledger.js', 'utf8'), context)
  const entry = context.AgentSplit
  if (!entry) throw new Error('Ledger.js did not define AgentSplit')
  return <K extends keyof Bridge>(name: K, input: Input<K>): Output<K> => JSON.parse(entry.call(name, JSON.stringify(input))) as Output<K>
}

describe("the iPhone app's bundle", () => {
  const group = [
    { id: 'pa', name: 'Ana', deletedAt: null },
    { id: 'pb', name: 'Ben', deletedAt: null },
  ]

  it('reads decimal digits from localized keypads without accepting other numeric symbols', async () => {
    const call = await bundle()
    const separator = '٫'
    const amount = call('entryText', { text: '١٢٫٣٤', separator })
    const fields = { from: 'pa', to: 'pb', amount, currency: 'USD', date: '2026-12-13', note: '' } as const
    expect(call('payment', { fields, saved: null, people: group, documents: [], separator }).input?.amount).toBe('12.34')
    expect(check(base({ amount: '-۱۲.۳۰' }), people, separator).resolved?.amount).toBe(-1230n)
    for (const text of ['१२.३४', '１２.３４', '𝟙𝟚.𝟛𝟜']) expect(check(base({ amount: text }), people, '.').resolved?.amount).toBe(1234n)
    for (const text of ['١٫٢٫٣', '١٬٢٣٤', '²', '½']) expect(check(base({ amount: text }), people, separator).resolved).toBeNull()
  })

  it('gives the keypad, the sign controls and the live issues that the fields show', async () => {
    const call = await bundle()
    let state = call('newExpense', { groupId: 'g', people: group, viewer: 'pa', defaultCurrency: 'JPY' })
    const edit = (change: Input<'edit'>['edit']) => (state = call('edit', { state, people: group, edit: change }))
    edit({ type: 'fields', fields: { title: 'Rent', expenseDate: '2026-12-13' } })
    edit({ type: 'amount', amount: '300.0' })
    const yen = call('evaluate', { state, people: group, viewer: 'pa', documents: [], separator: '.' })
    expect(yen.keypads).toEqual({ amount: 'numeric', payers: 'numeric', shares: 'decimal' })
    expect(yen.issues.find((i) => i.field === 'amount')).toMatchObject({ message: 'JPY amounts have no decimal places.', live: true })
    expect(yen.input).toBeNull()

    edit({ type: 'currency', currency: 'USD' })
    edit({ type: 'negate', field: 'amount' })
    edit({ type: 'payerMode', payerMode: 'several' })
    edit({ type: 'payerAmount', participantId: 'pb', amount: '2,5' })
    const refund = call('evaluate', { state, people: group, viewer: 'pa', documents: [], separator: ',' })
    expect(state.amount).toBe('-300.0')
    expect(refund.keypads).toEqual({ amount: 'decimal', payers: 'decimal', shares: 'decimal' })
    expect(refund.signs).toEqual({ payers: { pa: true, pb: true }, shares: { pa: false, pb: false } })
    expect(refund.issues.find((i) => i.row?.participantId === 'pb')).toMatchObject({ message: 'Use “,” for decimals, without thousands separators.', live: true })
  })

  it("swaps the phone's decimal separator with the state's period both ways, so no text changes meaning", async () => {
    const call = await bundle()
    expect(call('entryText', { text: '12,5', separator: ',' })).toBe('12.5')
    expect(call('entryText', { text: '12.5', separator: ',' })).toBe('12,5')
    expect(call('entryText', { text: '1.234,5', separator: ',' })).toBe('1,234.5')
    expect(call('entryText', { text: '1,5', separator: '.' })).toBe('1,5')
  })

  it('checks the payment amount with the same rules and keypad', async () => {
    const call = await bundle()
    const payment = (amount: string, currency: 'USD' | 'JPY') =>
      call('payment', { fields: { from: 'pa', to: 'pb', amount, currency, date: '2026-12-13', note: '' }, saved: null, people: group, documents: [], separator: ',' })
    expect(payment('4.501', 'USD')).toMatchObject({ input: null, amount: { message: 'USD amounts have at most 2 decimal places.', live: true }, keypad: 'decimal' })
    expect(payment('1', 'JPY')).toMatchObject({ amount: null, keypad: 'numeric' })
    expect(payment('4.50', 'USD').input?.amount).toBe('4.50')
    // The summary line shows money only for a valid amount, never a huge paste.
    expect(payment('007.5', 'USD').amountText).toBe('7.5')
    expect(payment('9'.repeat(100_000), 'USD').amountText).toBeNull()
  })
})
