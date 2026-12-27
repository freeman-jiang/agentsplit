// The iPhone app can be older than the server. The app stops when a bridge call
// fails, so each call must answer for values that only a newer server sends:
// a new currency (registered from reference.get at sign-in) and a new activity type.
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { APPLE_MANUAL_REVOKE } from '../src/shared/account'
import { formatDay, formatMoment, formatMonth } from '../src/client/dates'
import { UPDATE_RECOMMENDED, UPDATE_REQUIRED } from '../src/shared/clients'
import { draft } from './kit/drafts'

async function bundle() {
  const context: { localStorage: object; AgentSplit?: { call: (name: string, argument: string) => string } } = {
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
  }
  runInNewContext(await readFile('ios/AgentSplit/Ledger.js', 'utf8'), context)
  const entry = context.AgentSplit
  if (!entry) throw new Error('Ledger.js did not define AgentSplit')
  return (name: string, input: unknown): unknown => JSON.parse(entry.call(name, JSON.stringify(input)))
}

const people = [
  { id: 'a', name: 'Ana', deletedAt: null },
  { id: 'b', name: 'Ben', deletedAt: null },
]

it('shows money in a currency that only the server knows, once sign-in registers it', async () => {
  const call = await bundle()
  expect(call('register', { currencies: [{ code: 'XTS', name: 'Test Crown', symbol: 'T$', decimals: 3 }, { code: 'USD', name: 'Other', symbol: 'X', decimals: 0 }] })).toBe(1)
  expect(call('money', { amount: '1234.500', currency: 'XTS' })).toBe('T$1,234.500')
  // A currency the bundle knows keeps its own details.
  expect(call('money', { amount: '1.50', currency: 'USD' })).toBe('$1.50')
  // The app shows the web's money text, minus sign (U+2212) included.
  expect(call('money', { amount: '-1.50', currency: 'USD' })).toBe('−$1.50')
  const row = call('row', {
    expense: { kind: 'expense', currency: 'XTS', amount: '3.000', payers: [{ participantId: 'a', amount: '3.000' }], shares: [{ participantId: 'a', amount: '1.500' }, { participantId: 'b', amount: '1.500' }] },
    people,
    viewer: 'a',
    addedBy: null,
    editedBy: null,
  })
  expect(row).toMatchObject({ personal: { label: 'you lent', amount: '1.500' } })
})

it('words an activity type that only the server knows', async () => {
  const call = await bundle()
  const lines = call('activities', [{ id: '1', time: '2026-12-13T12:00:00.000Z', type: 'archive_group', actorName: 'Ana', data: null, expenseRevision: null, source: 'web' }])
  expect(lines).toMatchObject([{ id: '1', parts: [{ text: 'Ana', strong: true }, { text: ' made a change', strong: false }] }])
})

// The web's create route offers only selectable people, so a deleted person
// gets no share by default (review finding: the app split with them).
it('leaves a deleted person out of a new expense, as the web does', async () => {
  const call = await bundle()
  const state = call('newExpense', { groupId: 'g', viewer: 'a', defaultCurrency: 'USD', people: [...people, { id: 'c', name: 'Cy', deletedAt: '2026-01-01T00:00:00.000Z' }] })
  expect(state).toMatchObject({ selected: { a: true, b: true }, weights: { a: '1', b: '1' } })
  expect(state).not.toHaveProperty('selected.c')
  expect(state).not.toHaveProperty('weights.c')
})

it('opens only a payment with one sender and one recipient in the payment form', async () => {
  const call = await bundle()
  const one = [{ participantId: 'a' }]
  const two = [{ participantId: 'a' }, { participantId: 'b' }]
  expect(call('simplePayment', { kind: 'payment', payers: one, shares: one })).toBe(true)
  expect(call('simplePayment', { kind: 'payment', payers: one, shares: two })).toBe(false)
  expect(call('simplePayment', { kind: 'expense', payers: one, shares: one })).toBe(false)
})

it('caps a suggested payment and uses the checked field for the remainder', async () => {
  const call = await bundle()
  const suggest = (amountText: string | null) => call('suggestedPayment', { currency: 'INR', debt: '25000000.01', amountText })
  expect(suggest(null)).toEqual({ amount: '10000000.00', limited: true, remaining: null })
  expect(suggest('4000000')).toEqual({ amount: '10000000.00', limited: true, remaining: '21000000.01' })
})

it('keeps a saved date outside the entry range only while the date has not changed', async () => {
  const call = await bundle()
  const common = { people, documents: [], separator: '.' }
  const expense = draft({ payer: 'a', people: ['b'], expenseDate: '9999-12-31' })
  const state = call('fromExpense', { expense, people, documents: [] })
  const changed = call('edit', { state, people, edit: { type: 'fields', fields: { expenseDate: '9999-12-30' } } })
  expect(call('evaluate', { ...common, state, viewer: 'a' })).toMatchObject({ issues: [], input: { expenseDate: expense.expenseDate } })
  expect(call('evaluate', { ...common, state: changed, viewer: 'a' })).toMatchObject({ issues: [{ field: 'expenseDate' }], input: null })
  const fields = { from: 'a', to: 'b', amount: '10', currency: 'USD', date: expense.expenseDate, note: '' }
  expect(call('payment', { ...common, fields, saved: expense })).toMatchObject({ input: { expenseDate: expense.expenseDate } })
  expect(call('payment', { ...common, fields, saved: null })).toMatchObject({ input: null, message: expect.stringContaining('1900-01-01 to 2100-12-31') })
})

it('keeps the settings revision and the texts that the web uses', async () => {
  const call = await bundle()
  expect(call('afterPeopleSaved', { opened: 3, expected: 3, revision: 4 })).toBe(4)
  expect(call('afterPeopleSaved', { opened: 3, expected: 5, revision: 6 })).toBe(3)
  expect(call('reopensAfterSave', { fresh: 4, saved: 4 })).toBe(true)
  expect(call('reopensAfterSave', { fresh: 3, saved: 4 })).toBe(false)
  expect(call('alreadySaved', { noun: 'payment' })).toBe('This payment was already saved.')
  expect(call('totalNotes', { unboundGroupCount: 1 })).toEqual({ partial: 'Your account is not linked to a person in 1 group. The total leaves it out.', settled: 'Settled up in the linked groups.' })
  expect(call('supported', null)).toEqual({ kinds: ['expense', 'payment'], splitModes: ['evenly', 'shares', 'percentage', 'amount'], recurrences: expect.arrayContaining(['none']) })
})

it('words a not-found error for an entity that only the server knows', async () => {
  // The app stops when the failure text has no message.
  const call = await bundle()
  expect(call('failure', { error: { _tag: 'NotFound', entity: 'futureThing', message: '' }, write: false })).toEqual({ kind: 'refused', message: 'Not found' })
  // A name that an object inherits is not an entry of the table either.
  expect(call('failure', { error: { _tag: 'NotFound', entity: 'constructor', message: '' }, write: false })).toEqual({ kind: 'refused', message: 'Not found' })
})

it('offers Sign in with Apple only when the server lists it', async () => {
  const call = await bundle()
  expect(call('signInProviders', { signInProviders: ['google', 'apple'] })).toEqual(['google', 'apple'])
  expect(call('signInProviders', { signInProviders: ['google'] })).toEqual(['google'])
  // A server from before the field, or no answer at all: no Apple button that cannot work.
  expect(call('signInProviders', {})).toEqual(['google'])
})

it('says how to stop Sign in with Apple only when Apple did not confirm it after a deletion', async () => {
  const call = await bundle()
  expect(call('appleNotice', { appleSignIn: 'manual' })).toBe(APPLE_MANUAL_REVOKE)
  expect(call('appleNotice', { appleSignIn: 'revoked' })).toBeNull()
  expect(call('appleNotice', { appleSignIn: 'none' })).toBeNull()
  // A server from before the field.
  expect(call('appleNotice', {})).toBeNull()
})

// The update screen locks the app, so only two readable build numbers may show it.
it('asks for an update only when the published builds are readable and newer', async () => {
  const call = await bundle()
  const prompt = (build: string, minimum: string | null, recommended: string | null) => call('updatePrompt', { build, minimum, recommended })
  const required = { prompt: 'required', message: UPDATE_REQUIRED }
  const recommended = { prompt: 'recommended', message: UPDATE_RECOMMENDED }
  const none = { prompt: 'none', message: null }
  expect(prompt('1.261130.2359', '1.261201.1000', null)).toEqual(required)
  expect(prompt('1.261130.2359', '1.261201', null)).toEqual(required)
  expect(prompt('1.261205.1000', '1.261201.1000', '1.261210.1000')).toEqual(recommended)
  expect(prompt('1.261201.1000', '1.261201.1000', '1.261201.1000')).toEqual(none)
  expect(prompt('1.270101.0000', '1.261201.1000', '1.261210.1000')).toEqual(none)
  // A server from before the gate, or values that the app cannot read.
  expect(prompt('1.261130.2359', null, null)).toEqual(none)
  for (const bound of ['', 'latest', '1.261201.1000 ', '-1', '1..2', '1.2.3.4']) expect(prompt('1.261130.2359', bound, bound)).toEqual(none)
  for (const build of ['', 'dev', '1.0-beta']) expect(prompt(build, '1.261201.1000', '1.261210.1000')).toEqual(none)
})

// A date in a format that this bundle cannot read would stop the app (Ledger.must),
// so it shows as the server's text. Today's formats still read as the web reads them,
// in the device's time zone.
it('shows a date or time that it cannot read as the server sent it', async () => {
  const call = await bundle()
  const time = '2026-12-13T12:00:00.000Z'
  expect(call('day', { date: '2026-12-13' })).toBe(formatDay('2026-12-13'))
  expect(call('month', { month: '2026-12', style: 'shortYear' })).toBe(formatMonth('2026-12', 'shortYear'))
  expect(call('moment', { time })).toBe(formatMoment.dateTime(time))
  const [known] = call('activities', [{ id: 'a', type: 'create_expense', time, actorName: 'Ana', expenseTitle: 'Rent' }]) as [{ date: string; time: string }]
  expect(known).toMatchObject({ date: formatMoment.date(time), time: formatMoment.time(time) })
  expect(call('day', { date: '13.12.2026' })).toBe('13.12.2026')
  expect(call('month', { month: 'December 2026', style: 'shortYear' })).toBe('December 2026')
  expect(call('moment', { time: 'yesterday' })).toBe('yesterday')
  const [unreadable] = call('activities', [{ id: 'a', type: 'create_expense', time: 'soon', actorName: 'Ana', expenseTitle: 'Rent' }]) as [{ date: string; time: string }]
  expect(unreadable).toMatchObject({ date: 'soon', time: 'soon' })
})
