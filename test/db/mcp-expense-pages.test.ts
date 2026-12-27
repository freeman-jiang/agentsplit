import { Effect, Random } from 'effect'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createExpense, deleteExpense, patchExpense } from '~/server/ledger'
import { EXPENSE_PAGE_TOKEN_MAX } from '~/shared/limits'
import { draft } from '../kit/drafts'
import { principal } from '../kit/people'
import { checked, type Harness, startHarness } from './harness'

let h: Harness
let headers: Record<string, string>
const owner = principal('owner')
const name = 'list_expenses'
const filters = { vendor: 'Market', currencyCode: 'USD' }
type Page = { history?: object; expenses: { id: string; vendor?: string | null }[]; hasMore: boolean; nextCursor: number; nextPageToken?: string }

beforeAll(async () => {
  h = await startHarness()
  await h.account(owner.userId)
  headers = { 'x-api-key': await h.apiKey(owner.userId) }
})
afterAll(() => h.close())

async function fixture(groupId: string) {
  const payer = `${groupId}-payer`
  const people = [payer, `${groupId}-other`]
  await h.group({ id: groupId, people, members: [[owner.userId, payer, 'admin']] })
  const group = { groupId, principal: owner }
  const list = async (args: object) => (await checked(h, { name, args: { groupId, ...filters, ...args }, headers })) as Page
  const expense = (expenseDate: string) => draft({ payer, people, expenseDate, vendor: filters.vendor })
  // One transaction gives the rows equal creation times. Several rows also share each date.
  const dates = Array.from({ length: 18 }, (_, i) => `2026-02-0${1 + (i % 3)}`)
  const shuffled = Effect.runSync(Random.shuffle(dates).pipe(Random.withSeed(groupId)))
  await h.tx(async (db) => {
    for (const [i, date] of shuffled.entries()) {
      const row = { ...expense(date), ...(i % 6 === 0 ? { vendor: 'Bakery' } : {}) }
      await createExpense(db, { ...group, expenseId: `${groupId}-${i}`, idempotencyKey: null, expense: row })
    }
  })
  const all = (await list({ limit: 100 })).expenses
  expect(all).toHaveLength(15)
  return { group, list, expense, all }
}

it.each([1, 2, 4])('shows every unmoved row once as the list changes (page size %i)', async (limit) => {
  const { group, list, expense, all } = await fixture(`moving-${limit}`)
  const initial = all.map((row) => row.id)
  const [removed, moved] = Effect.runSync(Random.shuffle(initial.slice(3 * limit)).pipe(Random.withSeed(`edits-${limit}`)))
  if (!removed || !moved) throw new Error('Need two unread rows')
  const stable = new Set(initial)
  stable.delete(removed)
  stable.delete(moved)
  const seen: string[] = []
  const offsetPages: number[] = []
  let marker: { cursor?: number; pageToken?: string } = {}
  for (let i = 0; i <= initial.length; i++) {
    const page = await list({ ...marker, limit })
    seen.push(...page.expenses.map((row) => row.id))
    expect(page.nextCursor).toBe((i + 1) * limit)
    if (!page.hasMore) {
      expect(page.nextPageToken).toBeUndefined()
      break
    }
    if (page.nextPageToken === undefined) {
      offsetPages.push(i)
      marker = { cursor: page.nextCursor }
    } else marker = { pageToken: page.nextPageToken }
    if (i === 0) {
      await h.tx(async (db) => {
        await createExpense(db, { ...group, expenseId: `before-${limit}`, idempotencyKey: null, expense: expense('2026-03-01') })
        await createExpense(db, { ...group, expenseId: `after-${limit}`, idempotencyKey: null, expense: expense('2026-01-01') })
      })
    } else if (i === 1) {
      const last = page.expenses.at(-1)?.id
      if (!last) throw new Error('Missing marker row')
      stable.delete(last)
      await h.tx(async (db) => {
        for (const expenseId of [`before-${limit}`, last, removed])
          await deleteExpense(db, { ...group, expenseId, expectedRevision: 1, idempotencyKey: null })
      })
    } else if (i === 2) {
      await h.tx((db) => patchExpense(db, { ...group, expenseId: moved, expectedRevision: 1, patch: { expenseDate: '2026-04-01' } }))
    }
  }
  expect(seen.filter((id) => stable.has(id))).toEqual([...stable])
  expect(offsetPages).toEqual([])
  expect(seen).toContain(`after-${limit}`)
  expect(seen).not.toContain(`before-${limit}`)
})

it('keeps the original offset answers through the largest safe integer', async () => {
  const { list, all } = await fixture('offset')
  const limit = 4
  for (const cursor of [0, 5, 14, 20, Number.MAX_SAFE_INTEGER]) {
    const { nextPageToken, ...page } = await list({ cursor, limit })
    const nextCursor = Math.min(cursor + limit, Number.MAX_SAFE_INTEGER)
    expect(page).toEqual({ expenses: all.slice(cursor, nextCursor), hasMore: nextCursor < all.length, nextCursor })
    if (!page.hasMore) expect(nextPageToken).toBeUndefined()
  }
})

it('can switch markers in either direction and change the page size', async () => {
  const { list, all } = await fixture('switch')
  const limit = 4
  const first = await list({ cursor: 5, limit })
  expect(first.nextPageToken).toBeTypeOf('string')
  const second = await list({ pageToken: first.nextPageToken, limit: 3 })
  expect(second).toEqual(await list({ cursor: 9, limit: 3 }))
  expect(await list({ cursor: second.nextCursor, limit })).toEqual({ expenses: all.slice(12), hasMore: false, nextCursor: 16 })
})

it('refuses unreadable and conflicting markers', async () => {
  const { list, group: { groupId } } = await fixture('tokens')
  const { nextPageToken: pageToken } = await list({ limit: 2 })
  if (!pageToken) throw new Error('Missing nextPageToken')
  const refuse = (args: object) => h.mcp.failure({ name, args: { groupId, ...filters, pageToken, ...args }, headers })
  expect(await refuse({ cursor: 0 })).toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/cursor.*pageToken|pageToken.*cursor/) })
  const feed = await checked(h, { name: 'list_all_expenses', args: { groupId, limit: 1 }, headers })
  expect(feed['nextCursor']).toBeTruthy()
  const [count, cursor] = pageToken.split('.')
  for (const unreadable of [
    '',
    '2',
    cursor,
    `${count}.`,
    `-1.${cursor}`,
    `${2 ** 53}.${cursor}`,
    pageToken.slice(0, -12),
    pageToken.slice(0, 12) + '!' + pageToken.slice(13),
    // The last three are well formed, but PostgreSQL has no year 0 and no NUL.
    ...[{ k: '2026-02-30' }, { c: 'noon' }, { k: '0000-01-01' }, { c: '0000-01-01T00:00:00Z' }, { i: 'x\0' }].map(
      (wrong) => `2.${btoa(JSON.stringify({ k: '2026-02-01', c: '2026-02-01T12:00:00Z', i: 'x', ...wrong }))}`,
    ),
    JSON.stringify(feed['nextCursor']),
  ]) expect(await refuse({ pageToken: unreadable }), unreadable).toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/pageToken.*nextPageToken/) })
  for (const invalid of [feed['nextCursor'], 'x'.repeat(EXPENSE_PAGE_TOKEN_MAX + 1)])
    expect((await refuse({ pageToken: invalid })).message).toMatch(/pageToken.*nextPageToken/)
})

it('takes only a position from the marker: membership, group and filters come from each call', async () => {
  const { list, group: { groupId } } = await fixture('position')
  const { nextPageToken: pageToken } = await list({ limit: 2 })
  const here = async (args: object) => (await checked(h, { name, args: { groupId, pageToken, limit: 100, ...args }, headers })) as Page
  const rest = (await here({})).expenses
  const bakery = rest.filter((row) => row.vendor === 'Bakery')
  expect(bakery.length).toBeGreaterThan(0)
  expect(bakery.length).toBeLessThan(rest.length)
  expect((await here({ vendor: 'Bakery' })).expenses).toEqual(bakery)
  const other = await fixture('position-other')
  const rows = (await here({ groupId: other.group.groupId })).expenses.map((row) => row.id)
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.every((id) => id.startsWith('position-other-'))).toBe(true)
  await h.account('outsider')
  const outsider = { 'x-api-key': await h.apiKey('outsider') }
  expect(await h.mcp.failure({ name, args: { groupId, ...filters, pageToken }, headers: outsider })).toMatchObject({ code: 'FORBIDDEN' })
})

it('uses only offsets for both historical boundaries', async () => {
  const { list, group: { groupId } } = await fixture('saved')
  const { nextPageToken: pageToken } = await list({ limit: 2 })
  if (!pageToken) throw new Error('Missing nextPageToken')
  const log = await checked(h, { name: 'list_activity', args: { groupId, limit: 1 }, headers })
  for (const boundary of [{ asOf: new Date().toISOString() }, { atActivityId: log['atActivityId'] }]) {
    const all = await list({ ...boundary, limit: 100 })
    const first = await list({ ...boundary, limit: 2 })
    expect(first).toEqual({ history: all.history, expenses: all.expenses.slice(0, 2), nextCursor: 2, hasMore: true })
    expect((await list({ ...boundary, limit: 2, cursor: first.nextCursor })).expenses).toEqual(all.expenses.slice(2, 4))
    const error = await h.mcp.failure({ name, args: { groupId, ...boundary, ...filters, pageToken }, headers })
    expect(error).toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/pageToken.*cursor/) })
  }
})
