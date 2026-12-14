// The operator commands of admin.ts, as functions that tests call. Each
// returns the lines to print and the exit code; admin.ts only reads the
// arguments and the settings, and prints.
import { sql } from 'drizzle-orm'
import { Invalid, NotFound } from '../../shared/api'
import { APPLE_MANUAL_REVOKE } from '../../shared/account'
import { deleteAccount } from '../account'
import type { RevokeApple } from '../auth/apple'
import { protectStoredTokens } from '../auth/stored-tokens'
import { serializable, type Db } from '../core/db'

export type CommandResult = { readonly exitCode: number; readonly out: readonly string[]; readonly err: readonly string[] }

/**
 * Deletes the account with email or ID `who` exactly as Settings does: the
 * same deletion, then the same Apple revocation after the commit. A failed
 * revocation keeps the deletion; the output says what to tell the person.
 */
export async function deleteAccountCommand(data: { db: Db; who: string; revokeApple: RevokeApple }): Promise<CommandResult> {
  const found = await data.db.execute<{ id: string }>(sql`SELECT id FROM "user" WHERE lower(email) = lower(${data.who}) OR id = ${data.who}`)
  const [account, ...others] = found.rows
  if (!account || others.length > 0) return { exitCode: 1, out: [], err: [`No single account has the email or ID ${data.who}. Nothing changed.`] }
  let result: Awaited<ReturnType<typeof deleteAccount>>
  try {
    result = await serializable(data.db, (tx) => deleteAccount(tx, { userId: account.id }))
  } catch (error) {
    // A refusal (the only admin of a group, an account deleted before) says why; nothing changed.
    if (error instanceof Invalid) return { exitCode: 1, out: [], err: [`${error.message} Nothing changed.`] }
    if (error instanceof NotFound) return { exitCode: 1, out: [], err: [`No account has the ID ${error.id}. Nothing changed.`] }
    throw error
  }
  const deleted = `Deleted account ${account.id}. It left ${result.groupsLeft} group(s).`
  const apple = await data.revokeApple(result.apple)
  switch (apple) {
    case 'none':
      return { exitCode: 0, out: [deleted], err: [] }
    case 'revoked':
      return { exitCode: 0, out: [deleted, 'Apple revoked the Sign in with Apple tokens.'], err: [] }
    case 'manual':
      return { exitCode: 0, out: [deleted], err: [`Sign in with Apple was not revoked; the lines above say why. Tell the person: ${APPLE_MANUAL_REVOKE}`] }
  }
}

/** Encrypts the stored refresh tokens and clears the access and ID tokens (protectStoredTokens). */
export async function protectTokensCommand(data: { db: Db; secret: string }): Promise<CommandResult> {
  const done = await protectStoredTokens(data.db, { secret: data.secret })
  const out = [`Encrypted ${done.sealed} refresh token(s). Cleared the access and ID tokens of ${done.cleared} row(s).`]
  if (done.unreadable === 0) return { exitCode: 0, out, err: [] }
  return { exitCode: 1, out, err: [`${done.unreadable} refresh token(s) do not decrypt with BETTER_AUTH_SECRET. They stay as they are, and their revocation will fail.`] }
}
