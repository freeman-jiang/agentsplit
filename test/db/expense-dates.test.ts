import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { recurringLinks } from '../../db/schema/app'
import { deleteExpense, getExpense, updateExpense } from '~/server/ledger'
import { listRecurring } from '~/server/recurring'
import { statsOverview } from '~/server/stats'
import { CLIENT_HEADERS } from '~/shared/clients'
import { minorOf, sumMinor } from '~/shared/minor'
import { draft, mcpExpense } from '../kit/drafts'
import { counter, id21 } from '../kit/ids'
import { principal } from '../kit/people'
import { startHarness, webRpc, type Harness } from './harness'

let h: Harness
let cookie: string
const alice = principal('alice')
const key = counter('date-test')

beforeAll(async () => {
  h = await startHarness()
  cookie = (await h.account(alice.userId)).cookie
  await h.group({ id: 'home', people: ['pa', 'pb'], members: [[alice.userId, 'pa', 'admin']] })
})
afterAll(() => h.close())

it.each(['expense', 'payment'] as const)('returns the declared Invalid to a supported iPhone build for an out-of-range %s date', async (kind) => {
  const phone = {
    ...h,
    fetch: (request: Request) => {
      request.headers.set(CLIENT_HEADERS.platform, 'ios')
      request.headers.set(CLIENT_HEADERS.version, '1.0')
      request.headers.set(CLIENT_HEADERS.build, '1.261218.800')
      return h.fetch(request)
    },
  }
  const expense = draft({ kind, payer: 'pa', people: ['pb'], expenseDate: kind === 'expense' ? '9999-12-31' : '1899-12-31' })
  const payload = { groupId: 'home', expenseId: id21(kind, 1), idempotencyKey: key(), expense }
  const { exit } = await webRpc(phone, { cookie, tag: 'expenses.create', payload })
  expect(exit).toMatchObject({ _tag: 'Failure', cause: [{ _tag: 'Fail', error: { _tag: 'Invalid', field: 'expenseDate', message: expect.stringContaining('1900-01-01 to 2100-12-31') } }] })
})

it('refuses an out-of-range date over MCP', async () => {
  const headers = { 'x-api-key': await h.apiKey(alice.userId) }
  const expense = mcpExpense({ paidBy: 'pa', people: ['pb'], expenseDate: '9999-12-31' })
  const error = await h.mcp.failure({ name: 'create_expense', args: { groupId: 'home', expense }, headers })
  expect(error.code).toBe('BAD_REQUEST')
  expect(error.message).toContain('1900-01-01 to 2100-12-31')
})

// Insert saved rows as the importer did. New expenses cannot use all these dates.
async function stored(dates: string[], recurrence: 'none' | 'monthly' = 'none') {
  const groupId = key()
  const payer = key()
  await h.group({ id: groupId, people: [payer], members: [[alice.userId, payer, 'admin']] })
  const ids = dates.map(() => key())
  await h.tx(async (db) => {
    for (const [index, date] of dates.entries()) {
      const id = ids[index]
      await db.execute(sql`INSERT INTO expenses (id, group_id, revision, kind, title, notes, category_id, expense_date, currency, amount, split_mode, recurrence)
        VALUES (${id}, ${groupId}, 0, 'expense', 'Lunch', '', 9, ${date}, 'USD', 1, 'evenly', ${recurrence})`)
      await db.execute(sql`INSERT INTO expense_payers (expense_id, group_id, participant_id, amount, currency, live) VALUES (${id}, ${groupId}, ${payer}, 1, 'USD', true)`)
      await db.execute(sql`INSERT INTO expense_shares (expense_id, group_id, participant_id, amount, currency, live) VALUES (${id}, ${groupId}, ${payer}, 1, 'USD', true)`)
    }
  })
  return { groupId, payer, ids }
}

it.each([
  { expenseDate: '1899-12-31', nextExpenseDate: '1900-01-31', expected: ['1900-01-01'] },
  { expenseDate: '0001-12-31', nextExpenseDate: '0002-01-31', expected: [] },
])('checks the next date when a saved monthly expense from $expenseDate changes to daily', async ({ expenseDate, nextExpenseDate, expected }) => {
  const { groupId, payer, ids: [expenseId] } = await stored([expenseDate], 'monthly')
  if (!expenseId) throw new Error('Missing expense')
  const expense = draft({ title: 'Lunch', payer, people: [payer], amount: '0.01', categoryId: 9, expenseDate, recurrence: 'daily' })
  await h.tx((db) => db.insert(recurringLinks).values({ id: key(), groupId, currentFrameExpenseId: expenseId, nextExpenseDate, anchorDay: 31 }))
  await h.tx((db) => updateExpense(db, { principal: alice, groupId, expenseId, idempotencyKey: key(), expectedRevision: 0, expense }))
  const series = await h.withDb((db) => listRecurring(db, { principal: alice, groupId }))
  expect(series.map((s) => s.nextDate)).toEqual(expected)
})

it('allows an edit or deletion with an old date but refuses a change to another out-of-range date', async () => {
  const { groupId, payer, ids: [expenseId] } = await stored(['9999-12-31'])
  if (!expenseId) throw new Error('Missing expense')
  const target = { principal: alice, groupId, expenseId }
  const saved = await h.withDb((db) => getExpense(db, target))
  expect(saved.expenseDate).toBe('9999-12-31')
  const expense = draft({ title: 'New title', payer, people: [payer], amount: '0.01', categoryId: 9, expenseDate: saved.expenseDate })
  const edit = await h.tx((db) => updateExpense(db, { ...target, idempotencyKey: key(), expectedRevision: 0, expense }))
  expect(edit).toMatchObject({ title: 'New title', expenseDate: '9999-12-31' })
  await expect(h.tx((db) => updateExpense(db, { ...target, idempotencyKey: key(), expectedRevision: 1, expense: { ...expense, expenseDate: '2101-01-01' } })))
    .rejects.toMatchObject({ _tag: 'Invalid', field: 'expenseDate' })
  await h.tx((db) => deleteExpense(db, { ...target, idempotencyKey: key(), expectedRevision: 1 }))
  await expect(h.withDb((db) => getExpense(db, target))).rejects.toMatchObject({ _tag: 'NotFound' })
})

it.each([
  { name: 'at the limit', dates: ['9999-01-01'], range: { from: '9899-02-01' }, count: 1200 },
  { name: 'one month over the limit', dates: ['9999-01-01'], range: { from: '9899-01-01' }, count: 1 },
  { name: 'the last month alone', dates: ['9999-12-31'], range: {}, count: 1 },
  { name: 'the current and last years', dates: ['9999-12-31', '2026-01-01', '2026-01-02'], range: {}, count: 2 },
  { name: 'the first and last years', dates: ['0001-01-01', '9999-12-31'], range: {}, count: 2 },
  { name: 'a wide filter', dates: ['2026-01-01'], range: { from: '0001-01-01', to: '9999-12-31' }, count: 1 },
  { name: 'a four-digit year with a leading zero', dates: ['0999-01-12'], range: { from: '0998-11-01', to: '0999-01-31' }, count: 3 },
])('keeps both charts in step with spending for $name', async ({ dates, range, count }) => {
  const { groupId } = await stored(dates)
  const s = await h.withDb((db) => statsOverview(db, { principal: alice, groupId, today: '2026-05-20', ...range }))
  expect(s.months).toHaveLength(count)
  expect(s.monthly.months.map((m) => m.key)).toEqual(s.months.map((m) => m.month))
  expect(s.months.filter((m) => m.total !== '0.00').map((m) => m.month)).toEqual([...new Set(dates.map((date) => date.slice(0, 7)))].sort())
  const total = minorOf(s.total, 'USD')
  expect(total).toBe(BigInt(dates.length))
  expect(sumMinor(s.months.map((m) => minorOf(m.total, 'USD')))).toBe(total)
  expect(sumMinor(s.monthly.months.map((m) => minorOf(m.amount, 'USD')))).toBe(total)
})
