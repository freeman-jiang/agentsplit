// Operator commands on the host, outside the HTTP server. The host runs them
// through `agentsplit-delete-account` and `agentsplit-protect-oauth-tokens`
// (nix/module.nix), with DATABASE_URL and the server's settings file;
// DEPLOYMENT.md says when.
//   agentsplit-admin delete-account <email or user ID>
//   agentsplit-admin protect-oauth-tokens
// delete-account deletes the account with that email or ID exactly as
// Settings does (src/server/account.ts), for a deletion request by mail, and
// revokes its Apple sign-in after the commit as Settings does. It reads
// BETTER_AUTH_SECRET and the APPLE_* settings for that; without them it
// still deletes and says what to tell the person. protect-oauth-tokens runs
// once, after a backup (auth/stored-tokens.ts).
import pg from 'pg'
import { appleRevoker } from '../auth/apple'
import { installAppleFetch } from '../auth/apple-fetch'
import { readOperatorSettings } from '../core/config'
import { makeDb, type Db } from '../core/db'
import { s3Bucket } from '../s3'
import { deleteAccountCommand, protectTokensCommand, seedReviewerCommand, type CommandResult } from './admin-commands'

const USAGE =
  'Usage: agentsplit-admin delete-account <email or user ID> | agentsplit-admin protect-oauth-tokens | agentsplit-admin seed-reviewer'

type Command = { readonly args: number; readonly run: (data: { db: Db; args: readonly string[] }) => Promise<CommandResult> }

const COMMANDS: Readonly<Record<string, Command>> = {
  'delete-account': {
    args: 1,
    run: ({ db, args }) => {
      const { apple, secret, s3 } = readOperatorSettings(process.env)
      // The revoke calls go through the Apple relay when one is set, as the server's do.
      if (apple) installAppleFetch({ relay: apple.relay })
      return deleteAccountCommand({
        db,
        who: args[0] ?? '',
        revokeApple: appleRevoker(apple && secret ? { settings: apple, secret } : undefined),
        ...(s3 ? { bucket: s3Bucket(s3) } : {}),
      })
    },
  },
  'protect-oauth-tokens': {
    args: 0,
    run: ({ db }) => {
      const { secret } = readOperatorSettings(process.env)
      if (!secret) throw new Error('Set BETTER_AUTH_SECRET.')
      return protectTokensCommand({ db, secret })
    },
  },
  'seed-reviewer': {
    args: 0,
    run: ({ db }) => {
      const { reviewerLoginEmail } = readOperatorSettings(process.env)
      if (!reviewerLoginEmail) throw new Error('Set REVIEWER_LOGIN_EMAIL to a valid email address.')
      return seedReviewerCommand({ db, email: reviewerLoginEmail })
    },
  },
}

const [name = '', ...args] = process.argv.slice(2)
const command = COMMANDS[name]
if (!command || args.length !== command.args) {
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
  const result = await command.run({ db: makeDb(pool), args })
  for (const line of result.out) console.log(line)
  for (const line of result.err) console.error(line)
  process.exitCode = result.exitCode
} catch (error) {
  console.error(`${name} failed. Nothing changed.`, error)
  process.exitCode = 1
} finally {
  await pool.end()
}
