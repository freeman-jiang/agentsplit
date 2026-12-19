// Who is calling, and the one group membership check. Every service and MCP
// tool resolves a group reference here, so an ID and a current slug in any
// case name the same group everywhere (agentsplit_group_id, 0021).
import { sql, type SQL } from 'drizzle-orm'
import { Forbidden, groupAccessDenied } from '../../shared/api'
import type { ActivitySource, Role } from '../../shared/vocabulary'
import type { Db } from './db'

export type Principal = {
  readonly userId: string
  readonly name: string
  readonly email: string
  /** The activity source: `agent` for an API key or OAuth connection, as in the current app (P-DB-79). */
  readonly source: Exclude<ActivitySource, 'system'>
  /** The API key or OAuth connection an agent used; null on the web. */
  readonly agentKeyId: string | null
}

export type Membership = { groupId: string; role: Role; participantId: string | null }

/** The ID of the group that reference `ref` names, or NULL: its ID or its current slug in any case. A slug the group gave up names none. */
export const groupIdOf = (ref: SQL) => sql`agentsplit_group_id(${ref})`

/** A group reference that the caller sent. PostgreSQL text cannot hold a NUL byte, so such a reference names no group and is denied before any query. */
export function groupRef(ref: string): string {
  if (ref.includes('\0')) throw groupAccessDenied()
  return ref
}

/** groupIdOf for a reference that the caller sent. */
export const groupIdOfInput = (ref: string) => groupIdOf(sql`${groupRef(ref)}`)

/**
 * Holds, until commit, the one lock for the writes that make `text` a group
 * reference: a slug claim and a new group with that ID. A competing write
 * waits here instead of racing. Its snapshot can predate the wait, so
 * SERIALIZABLE aborts it at the conflict, and its retry sees the first write.
 */
export async function lockGroupRef(tx: Db, text: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(lower(${text}), 0))`)
}

/**
 * The group that `id` already names as a reference (groupIdOf), or null. A new
 * group ID must name none, so that every reference names one group. The result
 * equals `id` when a group has that ID; any other result is the group whose
 * slug `id` is (ID_IS_GROUP_URL). It takes lockGroupRef first.
 */
/** The refusal of a new ID that is another group's slug. */
export const ID_IS_GROUP_URL = 'This ID is already a group URL. Choose another ID.'

export async function groupNamedBy(tx: Db, data: { id: string }): Promise<string | null> {
  await lockGroupRef(tx, data.id)
  const result = await tx.execute<{ id: string | null }>(sql`SELECT ${groupIdOf(sql`${data.id}`)} AS id`)
  return result.rows[0]?.id ?? null
}

/**
 * The caller's membership of group `group` as the CTE `g`: the group's columns
 * with the member's `role`, `participant_id` and `active`. No row, or an
 * inactive one, means no access. A statement that starts with it reads rows
 * only from a group the caller belongs to, in the same round trip.
 */
export const memberCte = (data: { principal: Principal; groupId: string }) => sql`g AS (
  SELECT g.*, m.role, m.participant_id, m.active
  FROM groups g JOIN memberships m ON m.group_id = g.id AND m.user_id = ${data.principal.userId}
  WHERE g.id = ${groupIdOfInput(data.groupId)}
    AND NOT EXISTS (SELECT 1 FROM deleted_groups dg WHERE dg.group_id = g.id))`

/**
 * The caller's active memberships, as the subquery `(group_id, participant_id,
 * role)`, for reads across groups: join it or filter by it. The one-group
 * check is memberCte.
 */
export const myMemberships = (userId: string) =>
  sql`(SELECT m.group_id, m.participant_id, m.role FROM memberships m WHERE m.user_id = ${userId} AND m.active
    AND NOT EXISTS (SELECT 1 FROM deleted_groups dg WHERE dg.group_id = m.group_id))`

/** The row of a statement built on memberCte, or the denial. A group that does not exist and one the caller cannot see look the same. */
export function requireActive<T extends { active: boolean | null }>(row: T | undefined): T {
  if (!row?.active) throw groupAccessDenied()
  return row
}

/** The membership check on its own. `admin` is the refusal for a caller who is not an admin. */
export async function requireMember(db: Db, data: { principal: Principal; groupId: string; admin?: string }): Promise<Membership> {
  const result = await db.execute<{ id: string; role: Role; participant_id: string | null; active: boolean }>(
    sql`WITH ${memberCte(data)} SELECT id, role, participant_id, active FROM g`,
  )
  const row = requireActive(result.rows[0])
  if (data.admin !== undefined && row.role !== 'admin') throw new Forbidden({ message: data.admin })
  return { groupId: row.id, role: row.role, participantId: row.participant_id }
}
