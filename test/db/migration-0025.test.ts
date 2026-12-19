// 0025 on a database seeded from migrations 0000-0024: existing groups remain
// accessible, and deleting a sole-member group tombstones it permanently.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MIGRATIONS_DIR, runMigrations } from '../../db/migrate'
import { user } from '../../db/schema/auth'
import { makeDb } from '~/server/core/db'
import { deleteGroup, getGroupDetails } from '~/server/groups'
import { emptyDatabase } from '../kit/database'
import { principal, userRows } from '../kit/people'

let database: Awaited<ReturnType<typeof emptyDatabase>>
let before = ''
const alice = principal('mig25-alice', { name: 'Alice' })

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
  before = migrationsUpTo(24)
  await runMigrations({ pool: database.pool, dir: before })
})
afterAll(async () => {
  rmSync(before, { recursive: true, force: true })
  await database.close()
})

describe('migration 0025', () => {
  it('adds deleted_groups without disturbing existing groups, and enforces permanency after upgrade', async () => {
    const client = await database.pool.connect()
    try {
      const db = makeDb(client)
      await db.insert(user).values(userRows([alice], { verified: true }))
      await db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO groups (id, kind, slug, name, default_currency, revision) VALUES ('m25', 'named', 'mig25-home', 'Home', 'USD', 1)`)
        await tx.execute(sql`INSERT INTO participants (id, group_id, name) VALUES ('m25-a', 'm25', 'Alice')`)
        await tx.execute(sql`INSERT INTO memberships (user_id, group_id, role, participant_id) VALUES (${alice.userId}, 'm25', 'admin', 'm25-a')`)
      })
      await runMigrations({ pool: database.pool })
      const details = await getGroupDetails(db, { principal: alice, groupId: 'mig25-home' })
      expect(details).toMatchObject({ id: 'm25', slug: 'mig25-home', canDelete: true })
      const deleted = await db.transaction((tx) => deleteGroup(tx, { principal: alice, groupId: 'm25', expectedRevision: 1, idempotencyKey: 'mig25-del-key-0001' }))
      expect(deleted).toEqual({ id: 'm25', deleted: true, deletedReceiptIds: [] })
      await expect(getGroupDetails(db, { principal: alice, groupId: 'm25' })).rejects.toMatchObject({ _tag: 'Forbidden' })
      await expect(client.query(`DELETE FROM deleted_groups WHERE group_id = 'm25'`)).rejects.toMatchObject({ code: '23514' })
    } finally {
      client.release()
    }
  })
})
