// 0023 on a database with rows, as production has them: every person that
// exists keeps their place, and none is deleted.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MIGRATIONS_DIR, runMigrations } from '../../db/migrate'
import { user } from '../../db/schema/auth'
import { makeDb } from '~/server/core/db'
import { getGroupDetails } from '~/server/groups'
import { emptyDatabase } from '../kit/database'
import { principal, userRows } from '../kit/people'

let database: Awaited<ReturnType<typeof emptyDatabase>>
let before = ''
const alice = principal('mig23-alice', { name: 'Alice' })

/** A copy of the migrations up to and including `last`. */
function migrationsUpTo(last: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentsplit-migrations-'))
  cpSync(MIGRATIONS_DIR, dir, { recursive: true })
  const journalPath = join(dir, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] }
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= last) }))
  return dir
}

beforeAll(async () => {
  database = await emptyDatabase()
  before = migrationsUpTo(22)
  await runMigrations({ pool: database.pool, dir: before })
})
afterAll(async () => {
  rmSync(before, { recursive: true, force: true })
  await database.close()
})

describe('migration 0023', () => {
  it('adds the deletion time to every existing person as null', async () => {
    const client = await database.pool.connect()
    try {
      const db = makeDb(client)
      await db.insert(user).values(userRows([alice], { verified: true }))
      // Plain SQL, because the app's code writes the columns of the newest schema.
      await db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO groups (id, kind, name, default_currency, revision) VALUES ('m23', 'named', 'Home', 'USD', 1)`)
        await tx.execute(sql`INSERT INTO participants (id, group_id, name) VALUES ('m23-a', 'm23', 'Alice'), ('m23-b', 'm23', 'Sam')`)
        await tx.execute(sql`INSERT INTO memberships (user_id, group_id, role, participant_id) VALUES (${alice.userId}, 'm23', 'admin', 'm23-a')`)
      })
      await runMigrations({ pool: database.pool })
      const rows = await db.execute(sql`SELECT id, deleted_at FROM participants ORDER BY id`).then((r) => r.rows)
      expect(rows).toEqual([
        { id: 'm23-a', deleted_at: null },
        { id: 'm23-b', deleted_at: null },
      ])
      const details = await getGroupDetails(db, { principal: alice, groupId: 'm23' })
      expect(details.people.map((p) => [p.name, p.deletedAt])).toEqual([
        ['Alice', null],
        ['Sam', null],
      ])
    } finally {
      client.release()
    }
  })
})
