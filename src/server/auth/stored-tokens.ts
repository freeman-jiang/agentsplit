// Provider tokens at rest: the one place that says which tokens the account
// table keeps, and how. The app reads one kind only: an Apple refresh token,
// which deletion revokes (apple.ts). So a row keeps its refresh token,
// encrypted, and no access or ID token.
//
// Better Auth encrypts each access and refresh token that it writes
// (account.encryptOAuthTokens) with XChaCha20-Poly1305, under a key from
// BETTER_AUTH_SECRET. The Apple code exchange and protectStoredTokens use the
// same format. Changing BETTER_AUTH_SECRET makes the stored tokens
// unreadable: revocation then fails and is logged, and sign-in still works,
// because sign-in only writes tokens.
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import { sql } from 'drizzle-orm'
import type { Db } from '../core/db'

/** Better Auth's `account` option for the tokens it writes. */
export const TOKEN_ENCRYPTION = { encryptOAuthTokens: true } as const

/**
 * Better Auth's hooks on the account table: whatever path writes a row (a web
 * callback, an ID-token sign-in, a link), it keeps no access or ID token.
 */
export const KEEP_REFRESH_TOKENS_ONLY = {
  create: { before: async <Row extends object>(row: Row) => ({ data: { ...row, accessToken: null, idToken: null } }) },
  update: { before: async <Row extends object>(row: Row) => ({ data: { ...row, accessToken: null, idToken: null } }) },
}

/** A token as the account table stores it. */
export const sealToken = (data: { secret: string; token: string }) => symmetricEncrypt({ key: data.secret, data: data.token })

export type OpenedToken = { readonly state: 'sealed' | 'plain'; readonly token: string } | { readonly state: 'unreadable' }

/** Better Auth's test for an encrypted value: its versioned envelope, or bare hex. A provider's token has other characters. */
const looksSealed = (stored: string) => stored.startsWith('$ba$') || (stored.length % 2 === 0 && /^[0-9a-f]+$/i.test(stored))

/**
 * The token of a stored value. A value that decrypts is sealed. A value from
 * before encryption is the plain token. A value that looks encrypted but does
 * not decrypt, such as one from another secret, is unreadable.
 */
export async function openToken(data: { secret: string; stored: string }): Promise<OpenedToken> {
  try {
    return { state: 'sealed', token: await symmetricDecrypt({ key: data.secret, data: data.stored }) }
  } catch {
    return looksSealed(data.stored) ? { state: 'unreadable' } : { state: 'plain', token: data.stored }
  }
}

/** What protectStoredTokens changed and found. */
export type Protection = { readonly sealed: number; readonly cleared: number; readonly unreadable: number }

/**
 * Brings the rows from before encryption to the rules above: it encrypts each
 * plain refresh token and clears every access and ID token. Rows that follow
 * the rules stay as they are, so a second run changes nothing. An unreadable
 * refresh token stays, and the count says so. The operator runs it once, after
 * a backup (admin.ts protect-oauth-tokens).
 */
export async function protectStoredTokens(db: Db, data: { secret: string }): Promise<Protection> {
  // One transaction: a failure part way changes nothing.
  return db.transaction(async (tx) => {
    const cleared = await tx.execute(sql`
      UPDATE account SET access_token = NULL, id_token = NULL, updated_at = now()
      WHERE access_token IS NOT NULL OR id_token IS NOT NULL
    `)
    const rows = await tx.execute<{ id: string; refresh_token: string }>(sql`SELECT id, refresh_token FROM account WHERE refresh_token IS NOT NULL ORDER BY id`)
    let sealed = 0
    let unreadable = 0
    for (const row of rows.rows) {
      const opened = await openToken({ secret: data.secret, stored: row.refresh_token })
      if (opened.state === 'unreadable') unreadable++
      if (opened.state !== 'plain') continue
      const token = await sealToken({ secret: data.secret, token: opened.token })
      // Only the value read here is replaced, so a sign-in that wrote a new token since then keeps it.
      const updated = await tx.execute(sql`UPDATE account SET refresh_token = ${token} WHERE id = ${row.id} AND refresh_token = ${row.refresh_token}`)
      sealed += updated.rowCount ?? 0
    }
    return { sealed, cleared: cleared.rowCount ?? 0, unreadable }
  })
}
