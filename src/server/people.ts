// People: the names shown for participants, and the accounts a caller may add
// to an ungrouped expense.
import { sql, type SQL } from 'drizzle-orm'
import { UNNAMED_MEMBER } from '../shared/groups'
import { myMemberships } from './core/access'
import type { Db } from './core/db'
import { iso } from './sql'

/**
 * The name to show for a participant: the bound, verified account's current
 * name, else `name`, the participant's own name, as in the current app
 * (P-GROUP-55). A blank account name (Apple can sign in without one) counts
 * as none, as participantNameOf does. The group filter lets the
 * (group_id, participant_id) unique index find the membership.
 */
export const displayName = (data: { group: SQL; participant: SQL; name: SQL }) => sql`coalesce(
  (SELECT nullif(btrim(bu.name), '') FROM memberships bm JOIN "user" bu ON bu.id = bm.user_id AND bu.email_verified
    WHERE bm.group_id = ${data.group} AND bm.participant_id = ${data.participant}),
  ${data.name})`

/** An account's name as it shows: a blank name shows as participantNameOf shows it. */
export const accountName = (name: SQL) => sql`coalesce(nullif(btrim(${name}), ''), ${UNNAMED_MEMBER}::text)`

/**
 * The participants of group `groupId` bound to a deleted account, as a JSON
 * array of IDs. History readers show them as "Deleted person" in saved
 * snapshots, which keep the names of their time (readSnapshot).
 */
export const deletedParticipantsJson = (groupId: SQL) => sql`coalesce((SELECT json_agg(dm.participant_id) FROM memberships dm
  JOIN deleted_accounts da ON da.user_id = dm.user_id WHERE dm.group_id = ${groupId} AND dm.participant_id IS NOT NULL), '[]')`

/** The display name of participant row `p`. */
export const participantName = displayName({ group: sql`p.group_id`, participant: sql`p.id`, name: sql`p.name` })

/**
 * The participants of group `groupId` with their display names, as rows
 * `p(id, name, deleted_at)`. Deleted people stay, because expenses, balances
 * and the history name them; `deleted_at` is their deletion time as ISO text.
 */
export const displayNames = (groupId: SQL) => sql`
  SELECT p.id, ${participantName} AS name, ${iso(sql`p.deleted_at`)} AS deleted_at
  FROM participants p WHERE p.group_id = ${groupId}`

/**
 * The participants of group `groupId` with their display names, as a JSON
 * array of `{id, name, deletedAt}` by name, deleted people included. Every
 * current view lists people with it (P-GROUP-55); pickers offer only the
 * people with `deletedAt: null`.
 */
export const participantsJson = (groupId: SQL) =>
  sql`coalesce((SELECT json_agg(json_build_object('id', p.id, 'name', p.name, 'deletedAt', p.deleted_at) ORDER BY p.name, p.id) FROM (${displayNames(groupId)}) p), '[]')`

/**
 * The caller and the verified accounts with a linked participant in any group
 * or context the caller can see. Nobody else is discoverable.
 */
export const contactsSql = (userId: string) => sql`
  SELECT u.id, ${accountName(sql`u.name`)} AS name, u.email FROM "user" u
  WHERE u.email_verified AND (u.id = ${userId} OR u.id IN (
    SELECT pm.user_id FROM memberships pm
    WHERE pm.active AND pm.participant_id IS NOT NULL
      AND pm.group_id IN (SELECT group_id FROM ${myMemberships(userId)} mine)))`

export async function contacts(db: Db, data: { userId: string }) {
  const result = await db.execute<{ id: string; name: string; email: string }>(contactsSql(data.userId))
  return result.rows
}
