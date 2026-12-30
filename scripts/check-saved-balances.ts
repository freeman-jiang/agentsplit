// DATABASE_URL=... bun scripts/check-saved-balances.ts
// Count each saved expense revision once, by the larger absolute difference
// between its amount and either allocation, in minor units. Use the same v1
// rounding as historical balances. Exit 0 for agreement, 1 for a difference
// or 2 if the scan could not finish. Never print rows or partial counts.
import type { Schema } from 'effect'
import pg from 'pg'
import type { Category } from '../src/shared/history'
import { readSnapshot, savedEntry } from '../src/shared/snapshots'

const batchSize = 64
const bucket = () => ({ exact: 0, oneMinorUnit: 0, moreThanOne: 0 })

async function scan(client: pg.Client) {
  const counts = { 1: bucket(), 2: bucket() }
  const categories = new Map<number, Category>()
  const mode = await client.query<{ safe: boolean }>(`
    SELECT current_setting('transaction_read_only') = 'on'
      AND current_setting('transaction_isolation') = 'repeatable read' AS safe`)
  if (!mode.rows[0]?.safe) throw new Error('Expected a read-only snapshot')

  // Old revisions can still determine a balance, even after deletion. A
  // missing snapshot already blocks historical balances at that boundary.
  await client.query(`
    DECLARE saved NO SCROLL CURSOR FOR
    SELECT snapshot FROM activities
    WHERE expense_id IS NOT NULL AND expense_revision IS NOT NULL
      AND type <> 'delete_expense' AND snapshot IS NOT NULL`)
  let fetched: number
  do {
    const { rows } = await client.query<{ snapshot: Schema.Json }>(`FETCH FORWARD ${batchSize} FROM saved`)
    fetched = rows.length
    for (const { snapshot } of rows) {
      const state = readSnapshot({ raw: snapshot, categories })
      if (state._tag !== 'expense') throw new Error('Expected an expense revision')
      const { maxDifference } = savedEntry(state.expense)
      const count = counts[state.expense.schemaVersion]
      if (maxDifference === 0n) count.exact++
      else if (maxDifference === 1n) count.oneMinorUnit++
      else count.moreThanOne++
    }
  } while (fetched === batchSize)
  return counts
}

// A database or decoder error can include the saved data.
function fail(): never {
  console.error('Could not check every saved expense revision. No counts were reported.')
  process.exit(2)
}

async function check(url: string) {
  const client = new pg.Client({
    connectionString: url, connectionTimeoutMillis: 5_000, lock_timeout: 5_000,
    statement_timeout: 15_000, query_timeout: 20_000, idle_in_transaction_session_timeout: 30_000,
  })
  client.on('error', fail)
  await client.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await client.query("SET LOCAL transaction_timeout = '2min'")
    const counts = await scan(client)
    await client.query('COMMIT')
    return counts
  } finally {
    // Disconnecting also rolls back a failed scan and closes its cursor.
    await client.end()
  }
}

const url = process.env['DATABASE_URL']
if (!url) {
  console.error('Set DATABASE_URL to check saved balances.')
  process.exit(2)
}
const counts = await check(url).catch(fail)
console.log(JSON.stringify(counts))
if (Object.values(counts).some((v) => v.oneMinorUnit || v.moreThanOne)) process.exitCode = 1
