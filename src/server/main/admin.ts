// Operator commands on the host, outside the HTTP server. The host runs them
// through `agentsplit-delete-account` (nix/module.nix); DEPLOYMENT.md, under
// Account deletion, says when.
//   agentsplit-admin delete-account <email or user ID>
// It deletes the account with that email or ID exactly as Settings does
// (src/server/account.ts), for a deletion request by mail. It needs only
// DATABASE_URL, not the server's settings.
import { sql } from 'drizzle-orm'
import pg from 'pg'
import { Invalid, NotFound } from '../../shared/api'
import { deleteAccount } from '../account'
import { makeDb, serializable } from '../core/db'

const USAGE = 'Usage: agentsplit-admin delete-account <email or user ID>'

const [command, who, ...rest] = process.argv.slice(2)
if (command !== 'delete-account' || !who || rest.length > 0) {
  console.error(USAGE)
  process.exit(2)
}
const databaseUrl = process.env['DATABASE_URL']
if (!databaseUrl) {
  console.error('Set DATABASE_URL.')
  process.exit(2)
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5_000 })
try {
  const db = makeDb(pool)
  const found = await db.execute<{ id: string }>(sql`SELECT id FROM "user" WHERE lower(email) = lower(${who}) OR id = ${who}`)
  const [account, ...others] = found.rows
  if (!account || others.length > 0) {
    console.error(`No single account has the email or ID ${who}. Nothing changed.`)
    process.exitCode = 1
  } else {
    const result = await serializable(db, (tx) => deleteAccount(tx, { userId: account.id }))
    console.log(`Deleted account ${account.id}. It left ${result.groupsLeft} group(s).`)
  }
} catch (error) {
  // A refusal (the only admin of a group, an account deleted before) says why; nothing changed.
  if (error instanceof Invalid) console.error(`${error.message} Nothing changed.`)
  else if (error instanceof NotFound) console.error(`No account has the ID ${error.id}. Nothing changed.`)
  else console.error('Deletion failed. Nothing changed.', error)
  process.exitCode = 1
} finally {
  await pool.end()
}
