// Freeze a PostgreSQL snapshot before the other writer commits. The seed
// orders the races. Only opaque IDs come back from the server into the model.
import { sql } from 'drizzle-orm'
import { Effect, Random } from 'effect'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { balanceDrift, groupBalances, historicalBalances } from '~/server/balances'
import { runWrite } from '~/server/calls'
import type { Db } from '~/server/core/db'
import { createExpense, deleteExpense, updateExpense } from '~/server/ledger'
import { listRecurring, processGroup } from '~/server/recurring'
import { GROUP_ID } from '~/shared/ids'
import { formatMinor, minor } from '~/shared/minor'
import { testDatabase, type TestDatabase } from '../kit/database'
import { draft } from '../kit/drafts'
import { id21 } from '../kit/ids'
import { scheduledRun } from '../kit/recurring'
import { seedHousehold } from '../kit/seed'

let database: TestDatabase
beforeAll(async () => {
  database = await testDatabase()
  // A regression in SKIP LOCKED must fail the blocked statement and release both writers.
  database.pool.options.lock_timeout = 2_000
  database.pool.options.statement_timeout = 4_000
  database.pool.options.connectionTimeoutMillis = 4_000
})
afterAll(() => database.close())

type Bill = {
  readonly day: number
  readonly currency: 'USD' | 'JPY'
  readonly amount: bigint
  readonly payer: string
}
type Version = Bill & { readonly id: string; readonly revision: number; readonly deleted: boolean }

const date = (day: number) => `2026-11-${String(day).padStart(2, '0')}`
const money = (bill: Bill) => formatMinor({ amount: minor(bill.amount), currency: bill.currency })

// Both people share each bill. Integer division leaves the odd cent (or yen)
// with the payer, also on a refund. This oracle uses no production split or balance code.
function recount(data: { live: readonly Version[]; people: readonly string[] }) {
  const currencies = new Set(data.live.map((bill) => bill.currency))
  return new Map([...currencies].map((currency) => {
    const bills = data.live.filter((bill) => bill.currency === currency)
    const balances = data.people.map((person) => {
      let paid = 0n
      let owed = 0n
      for (const bill of bills) {
        if (bill.payer === person) paid += bill.amount
        const half = bill.amount / 2n
        owed += bill.payer === person ? bill.amount - half : half
      }
      return [person, { paid, owed, net: paid - owed }] as const
    })
    return [currency, new Map(balances)] as const
  }))
}

async function household(seed: number) {
  const groupId = `series-${seed}`
  const a = `${groupId}-a`
  const b = `${groupId}-b`
  const { owner } = await database.tx((tx) => seedHousehold(tx, {
    groupId, slug: `${groupId}-home`, name: 'Home',
    people: [{ id: a, name: 'Alice', userId: `${groupId}-user` }, { id: b, name: 'Bob' }],
  }))
  const group = { groupId, principal: owner }
  const people = [a, b]
  const expense = (bill: Bill) => draft({
    people, payer: bill.payer, expenseDate: date(bill.day), recurrence: 'daily',
    currency: bill.currency, amount: money(bill),
  })
  const write = <A,>(work: (tx: Db) => Promise<A>) => database.withDb((db) =>
    runWrite({ db, principal: owner, call: { name: 'ledger' }, work }),
  )
  const run = (today: string) => database.withDb((db) => scheduledRun(db, { groupId, today }))
  return { a, b, group, people, expense, write, run }
}
type Home = Awaited<ReturnType<typeof household>>

// Compare the running sums to every live payer and share, then independently
// to the accepted writes. A duplicated expense could pass the first check alone.
async function check(data: { home: Home; history: readonly Version[]; step: string }) {
  const { home, history, step } = data
  const { group } = home
  const latest = [...new Map(history.map((v) => [v.id, v])).values()]
  const last = latest.at(-1)
  await database.withDb(async (db) => {
    expect(await balanceDrift(db, { groupId: group.groupId }), step).toEqual([])
    const { balances } = await groupBalances(db, group)
    const expected = recount({ live: latest.filter((v) => !v.deleted), people: home.people })
    expect(balances, step).toEqual(expected)
    const rows = await db.execute(sql`
      SELECT id, expense_date::text AS date, amount::text, currency, revision,
        deleted_at IS NOT NULL AS deleted FROM expenses
      WHERE group_id = ${group.groupId} ORDER BY expense_date`)
    expect(rows.rows, step).toEqual(latest.map(({ id, day, amount, currency, revision, deleted }) => ({
      id, date: date(day), amount: String(amount), currency, revision, deleted,
    })))
    type Event = { event: string; id: string; revision: number; type: string; amount: string | null }
    const log = await db.execute<Event>(sql`
      SELECT id AS event, expense_id AS id, expense_revision AS revision, type,
        snapshot->'expense'->>'amount' AS amount FROM activities
      WHERE group_id = ${group.groupId} AND expense_id IS NOT NULL ORDER BY sequence`)
    expect(log.rows, step).toMatchObject(history.map((v) => ({
      id: v.id, revision: v.revision, amount: v.deleted ? null : money(v),
      type: v.deleted ? 'delete_expense' : v.revision === 1 ? 'create_expense' : 'update_expense',
    })))
    const atActivityId = log.rows.at(-1)?.event
    if (!atActivityId) throw new Error('Expected an expense event')
    const saved = await historicalBalances(db, { ...group, atActivityId })
    expect(saved.balances, step).toEqual(expected)
    const series = await listRecurring(db, group)
    expect(series.map((s) => [s.expense.id, s.nextDate]), step).toEqual(
      last && !last.deleted ? [[last.id, date(last.day + 1)]] : [],
    )
  })
}

const actions = [
  'replay', 'stale edit', 'stale delete', 'copy then edit', 'copy then delete', 'retry run',
] as const
type Action = typeof actions[number]

function copy(data: { before: Version; created: readonly string[] }): Version {
  const [id] = data.created
  if (!id || data.created.length !== 1) throw new Error('Expected exactly one daily occurrence')
  return { ...data.before, id, day: data.before.day + 1, revision: 1 }
}

type Step = { home: Home; before: Version; action: Action; verify: (change?: Version) => Promise<void> }

async function race({ home, before, action, verify }: Step) {
  const { group, expense, write, run, a, b } = home
  const today = date(before.day + 1)
  let attempts = 0
  if (action === 'retry run') {
    const ids = await write(async (tx) => {
      if (attempts > 0) await verify()
      const result = await processGroup(tx, { ...group, today })
      if (++attempts === 1) {
        // The hourly job skips the locked link. Roll back the member's entire run.
        expect(await run(today)).toEqual([])
        await verify()
        await tx.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`)
      }
      return result.createdExpenseIds
    })
    expect(attempts).toBe(2)
    const next = copy({ before, created: ids })
    await verify(next)
    return next
  }

  const target = { ...group, expenseId: before.id, expectedRevision: before.revision }
  const edited: Version = {
    ...before, revision: before.revision + 1,
    amount: before.amount > 0n ? -before.amount - 2n : -before.amount + 2n,
    currency: before.currency === 'USD' ? 'JPY' : 'USD', payer: before.payer === a ? b : a,
  }
  const edit = { ...target, expense: expense(edited), idempotencyKey: `edit-${group.groupId}-${action}` }
  const other = { ...target, idempotencyKey: `other-${group.groupId}-${action}` }
  const copying = action === 'copy then edit' || action === 'copy then delete'
  let next = edited
  const delayed = write(async (tx) => {
    if (++attempts === 1) {
      await tx.execute(sql`SELECT pg_current_snapshot()`)
      if (copying) next = copy({ before, created: await run(today) })
      else await write((winner) => updateExpense(winner, edit))
      await verify(next)
    }
    if (action === 'stale delete' || action === 'copy then delete') return deleteExpense(tx, other)
    if (action === 'stale edit') return updateExpense(tx, { ...other, expense: expense(before) })
    return updateExpense(tx, edit)
  })
  if (action === 'stale edit' || action === 'stale delete') {
    await expect(delayed).rejects.toMatchObject({ _tag: 'Conflict', currentRevision: edited.revision })
  } else {
    await expect(delayed).resolves.toMatchObject({ revision: edited.revision })
  }
  expect(attempts).toBe(2)
  if (action === 'copy then delete') {
    await verify({ ...before, revision: before.revision + 1, deleted: true })
  } else await verify(copying ? edited : undefined)
  return next
}

it.each([1, 2, 3])('recounts after overlapping writes, retries and recurring runs (seed %i)', async (seed) => {
  const home = await household(seed)
  const { a, group, expense, write, run } = home
  const history: Version[] = []
  const initial: Bill = { day: 10, currency: 'USD', amount: 1001n, payer: a }
  const create = {
    ...group, expenseId: seed % 2 === 0 ? null : id21('bill', seed),
    idempotencyKey: `create-${seed}`, expense: expense(initial),
  }
  let attempts = 0
  const replay = await write(async (tx) => {
    if (++attempts === 1) {
      await tx.execute(sql`SELECT pg_current_snapshot()`)
      const { id } = await write((winner) => createExpense(winner, create))
      history.push({ ...initial, id, revision: 1, deleted: false })
      await check({ home, history, step: 'create' })
    }
    return createExpense(tx, create)
  })
  expect(attempts).toBe(2)
  const [first] = history
  if (!first) throw new Error('Missing first expense')
  if (create.expenseId === null) expect(first.id).toMatch(GROUP_ID)
  else expect(first.id).toBe(create.expenseId)
  expect(replay).toMatchObject({ id: first.id, revision: 1, amount: money(first) })
  await check({ home, history, step: 'replay create' })
  const duplicate = { ...create, expenseId: first.id, idempotencyKey: `duplicate-${seed}` }
  await expect(write((tx) => createExpense(tx, duplicate))).rejects.toMatchObject({
    _tag: 'Conflict', id: first.id, currentRevision: 1,
  })
  await check({ home, history, step: 'refused duplicate ID' })
  const changed = { ...create, expense: expense({ ...initial, amount: 999n }) }
  await expect(write((tx) => createExpense(tx, changed))).rejects.toMatchObject({
    _tag: 'Invalid', field: 'idempotencyKey',
  })
  await check({ home, history, step: 'refused key reuse' })

  let before = first
  const order = Effect.runSync(Random.shuffle(actions).pipe(Random.withSeed(String(seed))))
  for (const [index, action] of order.entries()) {
    const verify = async (change?: Version) => {
      if (change) history.push(change)
      await check({ home, history, step: `${index} ${action}` })
    }
    before = await race({ home, before, action, verify })
    expect(await run(date(before.day))).toEqual([])
    await verify()
  }

  const remove = {
    ...group, expenseId: before.id, expectedRevision: before.revision, idempotencyKey: `delete-${seed}`,
  }
  const deleted = { ...before, revision: before.revision + 1, deleted: true }
  await expect(write((tx) => deleteExpense(tx, remove))).resolves.toEqual({ revision: deleted.revision })
  history.push(deleted)
  await check({ home, history, step: 'stop' })
  await expect(write((tx) => deleteExpense(tx, remove))).resolves.toEqual({ revision: deleted.revision })
  await check({ home, history, step: 'replay delete' })
  await expect(write((tx) => createExpense(tx, create))).resolves.toEqual(replay)
  await check({ home, history, step: 'replay create after deletion' })
  expect(await run(date(before.day + 1))).toEqual([])
  await check({ home, history, step: 'run after deletion' })
})
