import { spawnSync } from 'node:child_process'
import { sql, type SQL } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Db } from '~/server/core/db'
import { historicalLedger } from '~/server/history'
import { createExpense, deleteExpense } from '~/server/ledger'
import { testDatabase, type TestDatabase } from '../kit/database'
import { draft } from '../kit/drafts'
import { seedHousehold } from '../kit/seed'
import { insertImportedExpense } from './history-fixtures'

let database: TestDatabase
beforeEach(async () => {
  database = await testDatabase()
})
afterEach(() => database.close())

function check() {
  const url = database.pool.options.connectionString
  if (!url) throw new Error('Missing the test database URL')
  const result = spawnSync('bun', ['scripts/check-saved-balances.ts'], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: 4096,
    env: { PATH: process.env['PATH'], DATABASE_URL: url },
  })
  if (result.error) throw result.error
  return { code: result.status, output: result.stdout, error: result.stderr }
}

const groupId = 'check-history'
const people = [{ id: 'a', name: 'Alice', userId: 'owner' }, { id: 'b', name: 'Bob' }] as const

async function seed(db: Db) {
  const { owner } = await seedHousehold(db, { groupId, slug: groupId, name: 'Home', people })
  const time = '2025-02-03T00:00:00.000Z'
  // Cross the cursor's page boundary. Each rounded v1 allocation is exact.
  await insertImportedExpense(db, {
    revisions: Array.from({ length: 65 }, (_, i) => ({
      time, type: i === 0 ? 'create_expense' : 'update_expense',
      snapshot: {
        id: 'import', groupId, revision: i + 1, title: 'Supplies', amount: '1.01', currencyCode: 'USD',
        expenseDate: '2025-02-03', createdAt: time, notes: null, categoryId: 0, category: null,
        isReimbursement: false, recurrenceRule: 'NONE', splitMode: 'BY_AMOUNT', paidBy: people[0],
        paidFor: people.map((p) => ({ participantId: p.id, name: p.name, shares: '0.50' })),
      },
    })),
    current: {
      kind: 'expense', amount: 101n, splitMode: 'amount', payers: [{ participantId: 'a', amount: 101n }],
      shares: [{ participantId: 'a', amount: 51n, weight: '51' }, { participantId: 'b', amount: 50n, weight: '50' }],
    },
  })
  await createExpense(db, {
    principal: owner, groupId, expenseId: 'refund', idempotencyKey: 'create-refund',
    expense: draft({ people: ['a', 'b'], payer: 'a', amount: '-10.01' }),
  })
  await db.execute(sql`INSERT INTO activities (id, group_id, type) VALUES ('joined', ${groupId}, 'join_group')`)
  return owner
}

// Add a synthetic revision without changing the live allocations.
function append(data: { id: string; snapshot: SQL }) {
  return database.tx((db) => db.execute(sql`
    WITH changed AS (
      UPDATE expenses SET revision = revision + 1 WHERE id = ${data.id} RETURNING id, revision
    )
    INSERT INTO activities (id, group_id, expense_id, type, expense_revision, snapshot)
    SELECT c.id || '-' || c.revision, a.group_id, c.id, 'update_expense', c.revision,
      jsonb_set(${data.snapshot}, '{expense,revision}', to_jsonb(c.revision))
    FROM changed c JOIN activities a ON a.expense_id = c.id AND a.expense_revision = 1`))
}

it('counts every saved revision by version and size without exposing any row', async () => {
  const principal = await database.tx(seed)
  const counts = {
    1: { exact: 65, oneMinorUnit: 0, moreThanOne: 0 },
    2: { exact: 1, oneMinorUnit: 0, moreThanOne: 0 },
  }
  expect(check()).toEqual({ code: 0, output: JSON.stringify(counts) + '\n', error: '' })

  await append({ id: 'import', snapshot: sql`jsonb_set(a.snapshot, '{expense,paidFor}', '[]')` })
  await append({ id: 'refund', snapshot: sql`jsonb_set(a.snapshot, '{expense,amount}', '"-10.00"')` })
  await append({
    id: 'refund',
    snapshot: sql`jsonb_set(jsonb_set(a.snapshot, '{expense,payers,0,amount}', '"-10.02"'),
      '{expense,shares,1,amount}', '"-5.03"')`,
  })
  await database.tx((db) => deleteExpense(db, {
    principal, groupId, expenseId: 'refund', expectedRevision: 3, idempotencyKey: 'delete-refund',
  }))
  counts[1].moreThanOne++
  counts[2].oneMinorUnit++
  counts[2].moreThanOne++
  expect(check()).toEqual({ code: 1, output: JSON.stringify(counts) + '\n', error: '' })

  // The decoder includes the bad field in its error. The CLI must not.
  await append({ id: 'import', snapshot: sql`jsonb_set(a.snapshot, '{expense,amount}', '"invalid-decimal"')` })
  expect(check()).toEqual({
    code: 2, output: '', error: 'Could not check every saved expense revision. No counts were reported.\n',
  })
})

it('refuses partial counts when an earlier revision has no snapshot', async () => {
  const principal = await database.tx(seed)
  // An import writes the current revision and its history together. The
  // deferred trigger requires a snapshot for revision 2, but not for 1.
  await database.tx(async (db) => {
    await db.execute(sql`
      INSERT INTO expenses (id, group_id, revision, kind, title, expense_date, currency, amount, split_mode, created_at)
      SELECT 'legacy', group_id, 2, kind, title, expense_date, currency, amount, split_mode, created_at
      FROM expenses WHERE id = 'import'`)
    await db.execute(sql`
      INSERT INTO expense_payers (expense_id, group_id, participant_id, amount, weight, currency, live)
      SELECT 'legacy', group_id, participant_id, amount, weight, currency, live
      FROM expense_payers WHERE expense_id = 'import'`)
    await db.execute(sql`
      INSERT INTO expense_shares (expense_id, group_id, participant_id, amount, weight, currency, live)
      SELECT 'legacy', group_id, participant_id, amount, weight, currency, live
      FROM expense_shares WHERE expense_id = 'import'`)
    await db.execute(sql`
      INSERT INTO activities (id, group_id, expense_id, type, expense_revision, snapshot)
      VALUES ('gap', ${groupId}, 'legacy', 'create_expense', 1, NULL)`)
    await db.execute(sql`
      INSERT INTO activities (id, group_id, expense_id, type, expense_revision, snapshot)
      SELECT 'later', group_id, 'legacy', 'update_expense', 2, jsonb_set(snapshot, '{expense,id}', '"legacy"')
      FROM activities WHERE expense_id = 'import' AND expense_revision = 2`)
  })
  const at = (atActivityId: string) => database.withDb((db) => historicalLedger(db, { principal, groupId, atActivityId }))
  expect((await at('gap')).history).toMatchObject({ complete: false, unavailableExpenseIds: ['legacy'] })
  expect((await at('later')).history).toMatchObject({ complete: true, unavailableExpenseIds: [] })
  expect(check()).toEqual({
    code: 2, output: '', error: 'Could not check every saved expense revision. No counts were reported.\n',
  })
})
