// The signed-in user's account: profile, API keys and connected apps. This
// module does not import Better Auth: the RPC handlers do not call Better Auth
// (docs/BUILDING.md).
import { and, eq, isNull, like, sql } from 'drizzle-orm'
import * as authSchema from '../../db/schema/auth'
import { deletedAccounts, idempotencyKeys, mcpRateLimits, oauthConnections, writeRateLimits } from '../../db/schema/app'
import { Forbidden, Invalid, NotFound } from '../shared/api'
import { DELETED_PERSON, deletedAccountEmail, OAUTH_WRITE_SCOPE } from '../shared/account'
import { trimmedName } from '../shared/groups'
import { LIMITS } from '../shared/limits'
import type { Db } from './core/db'
import type { Principal } from './core/access'
import { SIGN_IN_PROVIDERS, type SignInProvider } from '../shared/vocabulary'
import type { ApplePending } from './auth/apple'
import { clientStillGranted, revokeOAuthConnection } from './auth/oauth-connections'
import { accessText, recordGroupEvent } from './activity'
import { tombstoneGroup } from './groups'
import { iso, textList } from './sql'

type AccountRow = {
  profile: { id: string; name: string; email: string; emailVerified: boolean }
  signInMethods: SignInProvider[]
  apiKeys: { id: string; name: string | null; start: string | null; createdAt: string }[]
  connections: { clientId: string; name: string; canWrite: boolean }[]
}

/**
 * The settings screens in one statement. Connected apps are the clients with
 * an unrevoked connection and a current consent, newest connection first.
 * Write access needs both a connection and the current consent to include it.
 */
export async function getAccount(db: Db, data: { principal: Principal }): Promise<AccountRow> {
  const result = await db.execute<{ account: AccountRow }>(sql`
    SELECT json_build_object(
      'profile', json_build_object('id', u.id, 'name', u.name, 'email', u.email, 'emailVerified', u.email_verified),
      'signInMethods', COALESCE((
        SELECT json_agg(p.provider ORDER BY p.position)
        FROM unnest(ARRAY[${textList(SIGN_IN_PROVIDERS)}]::text[]) WITH ORDINALITY AS p(provider, position)
        WHERE EXISTS (SELECT 1 FROM account a WHERE a.user_id = u.id AND a.provider_id = p.provider)
      ), '[]'::json),
      'apiKeys', COALESCE((
        SELECT json_agg(json_build_object('id', k.id, 'name', k.name, 'start', k.start, 'createdAt', ${iso(sql`k.created_at`)})
          ORDER BY k.created_at DESC, k.id)
        FROM apikey k WHERE k.reference_id = u.id
      ), '[]'::json),
      'connections', COALESCE((
        SELECT json_agg(json_build_object(
            'clientId', g.client_id,
            'name', COALESCE(oc.name, 'Connected app'),
            'canWrite', ${OAUTH_WRITE_SCOPE}::text = ANY(g.scopes) AND EXISTS (
              SELECT 1 FROM oauth_consent s WHERE s.user_id = u.id AND s.client_id = g.client_id AND ${OAUTH_WRITE_SCOPE}::text = ANY(s.scopes))
          ) ORDER BY g.latest DESC, g.client_id)
        FROM (
          SELECT c.client_id, max(c.created_at) AS latest, array_agg(DISTINCT scope) AS scopes
          FROM oauth_connections c, unnest(c.scopes) AS scope
          WHERE c.user_id = u.id AND c.revoked_at IS NULL
          GROUP BY c.client_id
        ) g
        JOIN oauth_client oc ON oc.client_id = g.client_id
        WHERE ${clientStillGranted({ userId: sql`u.id`, clientId: sql`g.client_id` })}
      ), '[]'::json)
    ) AS account
    FROM "user" u WHERE u.id = ${data.principal.userId}
  `)
  const row = result.rows[0]
  if (!row) throw new NotFound({ entity: 'account', id: data.principal.userId })
  return row.account
}

/** Sets the one global display name of the caller. Past snapshots and audit names keep the old name. */
export async function updateProfile(db: Db, data: { principal: Principal; name: string }) {
  const name = trimmedName(data.name)
  if (name === null) throw new Invalid({ message: `Display name must be 1 to ${LIMITS.nameMax} characters`, field: 'name' })
  const [current] = await db
    .select({ verified: authSchema.user.emailVerified })
    .from(authSchema.user)
    .where(eq(authSchema.user.id, data.principal.userId))
  if (!current) throw new NotFound({ entity: 'account', id: data.principal.userId })
  if (!current.verified) throw new Forbidden({ message: 'Verify your email before setting your display name.' })
  const [profile] = await db
    .update(authSchema.user)
    .set({ name, updatedAt: new Date() })
    .where(eq(authSchema.user.id, data.principal.userId))
    .returning({
      id: authSchema.user.id,
      name: authSchema.user.name,
      email: authSchema.user.email,
      emailVerified: authSchema.user.emailVerified,
    })
  if (!profile) throw new NotFound({ entity: 'account', id: data.principal.userId })
  return { profile }
}

/** Deletes one of the caller's own keys. Another user's key looks the same as a missing one. */
export async function revokeApiKey(db: Db, data: { principal: Principal; keyId: string }) {
  const deleted = await db
    .delete(authSchema.apikey)
    .where(and(eq(authSchema.apikey.id, data.keyId), eq(authSchema.apikey.referenceId, data.principal.userId)))
    .returning({ id: authSchema.apikey.id })
  if (deleted.length === 0) throw new NotFound({ entity: 'apiKey', id: data.keyId })
  return { revoked: true as const }
}

export async function revokeConnection(db: Db, data: { principal: Principal; clientId: string }) {
  await revokeOAuthConnection(db, { userId: data.principal.userId, clientId: data.clientId })
  return { revoked: true as const }
}

/** What deleteAccount must revoke at Apple after the commit (ApplePending in auth/apple.ts). */
async function applePending(tx: Db, userId: string): Promise<ApplePending> {
  const rows = await tx
    .select({ token: authSchema.account.refreshToken, client: authSchema.account.appleTokenClient })
    .from(authSchema.account)
    .where(and(eq(authSchema.account.userId, userId), eq(authSchema.account.providerId, 'apple')))
  if (rows.length === 0) return { signIn: false }
  const refreshTokens = rows.flatMap((row) => (row.token ? [{ token: row.token, client: row.client }] : []))
  return { signIn: true, refreshTokens, withoutToken: rows.length - refreshTokens.length }
}

/** The caller deletes their own account. Only a signed-in person can, never an agent or an API key. */
export async function deleteOwnAccount(tx: Db, data: { principal: Principal }) {
  if (data.principal.source !== 'web' || data.principal.agentKeyId !== null) throw new Forbidden({ message: 'Delete your account on the Account page.' })
  return deleteAccount(tx, { userId: data.principal.userId })
}

/**
 * Deletes account `userId` in place, in the caller's transaction. The ledger
 * and the history name the account, and history is append-only, so the user
 * row stays: its name becomes "Deleted person", its email an address that no
 * Google account can have, and it is no longer verified, so no session, key or
 * OAuth token signs in as it. Its sign-in link, sessions, API keys and OAuth
 * grants are removed, and it leaves every group. The participants bound to it
 * take the same name, so every current view, and the readers of saved history
 * (deleted_accounts), show "Deleted person" with the amounts unchanged.
 *
 * It refuses while the account is the only admin of a named group that has
 * other members: they would lose the group's admin. It returns what Apple
 * must revoke (ApplePending), which the caller sends after the commit.
 */
export async function deleteAccount(tx: Db, data: { userId: string }) {
  const { userId } = data
  const [account] = await tx.execute<{ id: string; deleted: boolean }>(sql`
    SELECT u.id, EXISTS (SELECT 1 FROM deleted_accounts d WHERE d.user_id = u.id) AS deleted FROM "user" u WHERE u.id = ${userId} FOR UPDATE
  `).then((r) => r.rows)
  if (!account) throw new NotFound({ entity: 'account', id: userId })
  if (account.deleted) throw new Invalid({ message: 'This account is already deleted.', reason: 'state' })
  const sole = await tx.execute<{ name: string }>(sql`
    SELECT g.name FROM memberships m JOIN groups g ON g.id = m.group_id
    WHERE m.user_id = ${userId} AND m.active AND m.role = 'admin' AND g.kind <> 'private'
      AND NOT EXISTS (SELECT 1 FROM deleted_groups dg WHERE dg.group_id = g.id)
      AND NOT EXISTS (SELECT 1 FROM memberships o WHERE o.group_id = m.group_id AND o.active AND o.role = 'admin' AND o.user_id <> m.user_id)
      AND EXISTS (SELECT 1 FROM memberships o WHERE o.group_id = m.group_id AND o.active AND o.user_id <> m.user_id)
    ORDER BY g.name, g.id
  `)
  if (sole.rows.length > 0)
    throw new Invalid({
      message: `You are the only admin of ${sole.rows.map((g) => `“${g.name}”`).join(', ')}. Make another member an admin first.`,
      reason: 'state',
    })

  const principal: Principal = { userId, name: DELETED_PERSON, email: deletedAccountEmail(userId), source: 'web', agentKeyId: null }
  const left = await tx.execute<{ group_id: string; participant_id: string | null }>(sql`
    UPDATE memberships SET active = false WHERE user_id = ${userId} AND active RETURNING group_id, participant_id
  `)
  for (const row of left.rows)
    await recordGroupEvent(tx, { groupId: row.group_id, type: 'leave_group', principal, data: accessText.left(DELETED_PERSON), participantId: row.participant_id })
  // A bound participant shows its account's name while the account is verified; after deletion it shows its own.
  await tx.execute(sql`
    UPDATE participants p SET name = ${DELETED_PERSON} FROM memberships m
    WHERE m.user_id = ${userId} AND m.group_id = p.group_id AND m.participant_id = p.id
  `)

  // Named groups left with no active members are permanently tombstoned and their receipts queued for purge.
  const leftGroupIds = left.rows.map((row) => row.group_id)
  const deletedReceiptIds: string[] = []
  if (leftGroupIds.length > 0) {
    const orphaned = await tx.execute<{ id: string; revision: number }>(sql`
      SELECT g.id, g.revision
      FROM groups g
      WHERE g.id IN (${textList(leftGroupIds)})
        AND g.kind = 'named'
        AND NOT EXISTS (SELECT 1 FROM deleted_groups dg WHERE dg.group_id = g.id)
        AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = g.id AND m.active)
      ORDER BY g.id
      FOR UPDATE
    `)
    for (const group of orphaned.rows) {
      const receiptIds = await tombstoneGroup(tx, { group, principal })
      deletedReceiptIds.push(...receiptIds)
    }
  }

  // Read before the account rows go; Apple is called only after the commit.
  const apple = await applePending(tx, userId)
  await tx.update(oauthConnections).set({ revokedAt: new Date() }).where(and(eq(oauthConnections.userId, userId), isNull(oauthConnections.revokedAt)))
  for (const table of [authSchema.oauthAccessToken, authSchema.oauthRefreshToken, authSchema.oauthConsent, authSchema.session, authSchema.account])
    await tx.delete(table).where(eq(table.userId, userId))
  await tx.delete(authSchema.apikey).where(eq(authSchema.apikey.referenceId, userId))
  await tx.delete(idempotencyKeys).where(like(idempotencyKeys.principal, `${userId}:%`))
  for (const table of [mcpRateLimits, writeRateLimits]) await tx.delete(table).where(eq(table.userId, userId))

  await tx
    .update(authSchema.user)
    .set({ name: DELETED_PERSON, email: deletedAccountEmail(userId), emailVerified: false, image: null, updatedAt: new Date() })
    .where(eq(authSchema.user.id, userId))
  await tx.insert(deletedAccounts).values({ userId })
  return { deleted: true as const, groupsLeft: left.rows.length, apple, deletedReceiptIds }
}

/** The client a consent page names, or null when it is unknown or disabled. */
export async function consentClient(db: Db, data: { clientId: string }) {
  const [client] = await db
    .select({ clientId: authSchema.oauthClient.clientId, name: authSchema.oauthClient.name, disabled: authSchema.oauthClient.disabled })
    .from(authSchema.oauthClient)
    .where(eq(authSchema.oauthClient.clientId, data.clientId))
  if (!client || client.disabled) return null
  return { clientId: client.clientId, name: client.name }
}
