// Groups and access: the directory, group settings and people, and
// email-bound invitations. Every function checks access itself, so the RPC
// handlers and the MCP tools cannot skip it. Ported from the current app's
// createGroup and updateGroup (src/lib/api.ts) and src/lib/group-access.ts.
import { and, eq, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import { deletedGroups, groups, invitations, memberships, participants, recurringLinks } from '../../db/schema/app'
import { user } from '../../db/schema/auth'
import { Conflict, Forbidden, groupAccessDenied, Invalid, NotFound } from '../shared/api'
import type { AccessRequest, CreatedInvitation, GroupChanges, GroupCreated, GroupCreateInput } from '../shared/api/groups'
import type { CurrencyCode } from '../shared/currencies'
import { normalizeEmail, normalizeSlug, participantNameOf, slugProblem } from '../shared/groups'
import { groupLimitMessage, LIMITS, participantLimitMessage } from '../shared/limits'
import type { GroupKind, Role } from '../shared/vocabulary'
import { randomId } from '../shared/ids'
import type { Db } from './core/db'
import { createInvitation, findInvitation, invitationProblem, listedInvitation, openInvitation, revokeInvitations, tokenOfLink } from './invitations'
import { groupIdOf, groupIdOfInput, groupNamedBy, groupRef, ID_IS_GROUP_URL, lockGroupRef, memberCte, myMemberships, requireActive, requireMember, type Principal } from './core/access'
import { accessText, groupSnapshot, recordGroupEvent } from './activity'
import { formatTotals, netsCte, totalsJson } from './balances'
import { idempotent } from './idempotency'
import { accountName, displayNames } from './people'
import { deletedForGood } from './receipt-quota'
import { iso, textList } from './sql'

/** The named groups that `userId` created, from their create_group activities (LIMITS.groupsCreated). Groups stay counted after deletion. */
export const groupsCreated = (userId: string) => sql`(SELECT count(*)::int FROM activities a JOIN groups g ON g.id = a.group_id AND g.kind = 'named'
  WHERE a.type = 'create_group' AND a.actor_user_id = ${userId})`

type AccessInput = typeof AccessRequest.Type
type CreateInput = typeof GroupCreateInput.Type
type ChangesInput = typeof GroupChanges.Type

// ---------- reads ----------

/**
 * A page of the caller's named groups, newest first, as the CTE `page`: the
 * directory and MCP's list_groups list the same groups in the same order.
 * `refs` keeps only the groups that its references name.
 */
const groupPage = (data: { principal: Principal; offset: number; limit: number; refs?: SQL }) => sql`page AS (
  SELECT g.id, g.slug, g.name, g.information, g.revision, g.default_currency, g.created_at,
    (SELECT count(*)::int FROM participants p WHERE p.group_id = g.id AND p.deleted_at IS NULL) AS participant_count,
    (m.role = 'admin' AND (SELECT count(*)::int FROM memberships am WHERE am.group_id = g.id AND am.active) = 1) AS can_delete
  FROM ${myMemberships(data.principal.userId)} m JOIN groups g ON g.id = m.group_id
  WHERE g.kind = 'named'
    ${data.refs ? sql`AND g.id IN (SELECT ${groupIdOf(sql`r.ref`)} FROM ${data.refs})` : sql``}
  ORDER BY g.created_at DESC, g.id DESC
  OFFSET ${data.offset} LIMIT ${data.limit + 1}
)`

type DirectoryRow = {
  groups: { id: string; slug: string | null; name: string; participantCount: number; createdAt: string; revision: number; canDelete: boolean }[]
  totals: { currency: CurrencyCode; net: string }[]
  unbound: number
}

/**
 * The /groups page in one statement: a page of the caller's named groups,
 * newest first, and the caller's net balance per currency across every active
 * membership, private expenses included, so it matches the home total.
 */
export async function listDirectory(db: Db, data: { principal: Principal; offset: number }) {
  const { offset } = data
  const result = await db.execute<DirectoryRow>(sql`
    WITH mine AS ${myMemberships(data.principal.userId)},
    ${groupPage({ principal: data.principal, offset, limit: LIMITS.directoryPage })},
    ${netsCte}
    SELECT
      coalesce((SELECT json_agg(json_build_object('id', id, 'slug', slug, 'name', name, 'participantCount', participant_count,
        'createdAt', ${iso(sql`created_at`)}, 'revision', revision, 'canDelete', can_delete) ORDER BY created_at DESC, id DESC) FROM page), '[]') AS groups,
      ${totalsJson} AS totals,
      (SELECT count(*)::int FROM mine WHERE participant_id IS NULL) AS unbound
  `)
  const [row] = result.rows
  if (!row) throw new Error('The directory query returned no row')
  return {
    groups: row.groups.slice(0, LIMITS.directoryPage),
    nextOffset: row.groups.length > LIMITS.directoryPage ? offset + LIMITS.directoryPage : null,
    totals: formatTotals(row.totals),
    unboundGroupCount: row.unbound,
  }
}

type PageRow = {
  id: string
  slug: string | null
  name: string
  information: string
  revision: number
  default_currency: CurrencyCode
  created_at: string
  participant_count: number
}

/**
 * MCP's list_groups: a page of the caller's named groups, newest first, by
 * offset, as the current app paged them. `groupIds` keeps only the groups it
 * names (IDs or slugs), and one that is not the caller's denies the whole read.
 */
export async function listGroupPage(db: Db, data: { principal: Principal; offset: number; limit: number; groupIds?: readonly string[] }) {
  const requested = data.groupIds ? [...new Set(data.groupIds.map(groupRef))] : undefined
  if (requested?.length === 0) return { groups: [], hasMore: false }
  const refs = requested && sql`unnest(ARRAY[${textList(requested)}]::text[]) AS r(ref)`
  if (refs) {
    const denied = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM ${refs}
      WHERE NOT EXISTS (SELECT 1 FROM ${myMemberships(data.principal.userId)} m WHERE m.group_id = ${groupIdOf(sql`r.ref`)})`)
    if (denied.rows[0]?.n !== 0) throw groupAccessDenied()
  }
  const result = await db.execute<PageRow>(sql`
    WITH ${groupPage({ principal: data.principal, offset: data.offset, limit: data.limit, ...(refs ? { refs } : {}) })}
    SELECT id, slug, name, information, revision, default_currency, ${iso(sql`created_at`)} AS created_at, participant_count
    FROM page ORDER BY page.created_at DESC, page.id DESC`)
  return {
    groups: result.rows.slice(0, data.limit).map((g) => ({
      id: g.id,
      slug: g.slug,
      name: g.name,
      information: g.information,
      revision: g.revision,
      defaultCurrency: g.default_currency,
      createdAt: g.created_at,
      participantCount: g.participant_count,
    })),
    hasMore: result.rows.length > data.limit,
  }
}

type DetailsRow = {
  kind: GroupKind
  id: string
  slug: string | null
  name: string
  information: string
  default_currency: CurrencyCode
  revision: number
  role: Role
  participant_id: string | null
  active: boolean
  people: {
    id: string
    name: string
    memberEmail: string | null
    memberRole: Role | null
    userId: string | null
    invitedEmail: string | null
    inExpenses: boolean
    reserved: boolean
    deletedAt: string | null
  }[]
  unbound: { userId: string; name: string; email: string; role: Role }[]
  members: { userId: string; name: string; email: string; role: Role; participantId: string | null }[]
  invitations: { id: string; email: string; participantId: string | null; participantName: string | null; expiresAt: string }[]
  context_expense_id: string | null
  created: string
}

/** Whether participant `person` pays or shares in any expense, deleted ones included. */
const inExpenses = (person: SQL) =>
  sql`(EXISTS (SELECT 1 FROM expense_payers x WHERE x.participant_id = ${person}) OR EXISTS (SELECT 1 FROM expense_shares x WHERE x.participant_id = ${person}))`

/**
 * Whether participant `person` of group `group` is bound to an account, now
 * or before, or named by an open invitation; such a person keeps their name.
 * A revoked or expired invitation reserves nothing.
 */
const reserved = (data: { group: SQL; person: SQL }) =>
  sql`(EXISTS (SELECT 1 FROM memberships r WHERE r.group_id = ${data.group} AND r.participant_id = ${data.person})
    OR EXISTS (SELECT 1 FROM invitations r WHERE r.group_id = ${data.group} AND r.participant_id = ${data.person} AND ${openInvitation(sql`r`)}))`

/**
 * The Settings tab and MCP's get_group in one statement that also checks the
 * caller's membership. Only admins see invitations.
 */
export async function getGroupDetails(db: Db, data: { principal: Principal; groupId: string }) {
  const result = await db.execute<DetailsRow>(sql`
    WITH ${memberCte(data)},
    pending AS (
      SELECT i.id, i.email, i.participant_id, i.participant_name, i.expires_at FROM invitations i, g
      WHERE i.group_id = g.id AND g.role = 'admin' AND ${listedInvitation({ i: sql`i`, kind: sql`g.kind` })}
    )
    SELECT g.*, ${iso(sql`g.created_at`)} AS created,
      (SELECT pc.expense_id FROM private_contexts pc WHERE pc.group_id = g.id) AS context_expense_id,
      coalesce((SELECT json_agg(json_build_object(
          'id', p.id, 'name', d.name,
          'memberEmail', u.email, 'memberRole', m.role, 'userId', m.user_id,
          'invitedEmail', (SELECT pi.email FROM pending pi WHERE pi.participant_id = p.id LIMIT 1),
          'inExpenses', ${inExpenses(sql`p.id`)},
          'reserved', ${reserved({ group: sql`g.id`, person: sql`p.id` })},
          'deletedAt', d.deleted_at
        ) ORDER BY p.created_at, p.id)
        FROM participants p
        JOIN (${displayNames(sql`g.id`)}) d ON d.id = p.id
        LEFT JOIN memberships m ON m.group_id = g.id AND m.participant_id = p.id AND m.active
        LEFT JOIN "user" u ON u.id = m.user_id
        WHERE p.group_id = g.id), '[]') AS people,
      coalesce((SELECT json_agg(json_build_object('userId', u.id, 'name', ${accountName(sql`u.name`)}, 'email', u.email, 'role', m.role) ORDER BY m.created_at, u.id)
        FROM memberships m JOIN "user" u ON u.id = m.user_id
        WHERE m.group_id = g.id AND m.active AND m.participant_id IS NULL), '[]') AS unbound,
      coalesce((SELECT json_agg(json_build_object('userId', u.id, 'name', ${accountName(sql`u.name`)}, 'email', u.email, 'role', m.role, 'participantId', m.participant_id)
          ORDER BY m.created_at, u.id)
        FROM memberships m JOIN "user" u ON u.id = m.user_id WHERE m.group_id = g.id AND m.active), '[]') AS members,
      coalesce((SELECT json_agg(json_build_object('id', id, 'email', email, 'participantId', participant_id, 'participantName', participant_name,
          'expiresAt', ${iso(sql`expires_at`)}) ORDER BY expires_at, id)
        FROM pending), '[]') AS invitations
    FROM g
  `)
  const g = requireActive(result.rows[0])
  return {
    kind: g.kind,
    id: g.id,
    slug: g.slug,
    name: g.name,
    information: g.information,
    defaultCurrency: g.default_currency,
    revision: g.revision,
    role: g.role,
    participantId: g.participant_id,
    people: g.people.map((p) => ({
      id: p.id,
      name: p.name,
      status: p.userId ? ('joined' as const) : p.invitedEmail ? ('invited' as const) : ('none' as const),
      email: p.memberEmail ?? p.invitedEmail,
      role: p.memberRole,
      userId: p.userId,
      inExpenses: p.inExpenses,
      reserved: p.reserved,
      deletedAt: p.deletedAt,
    })),
    unboundMembers: g.unbound,
    invitations: g.invitations,
    canDelete: g.kind === 'named' && g.role === 'admin' && g.members.length === 1,
    /** Every active member in the order they joined, with their account name; MCP's get_group lists them. */
    members: g.members,
    /** The expense of a private context; null for a named group. */
    contextExpenseId: g.context_expense_id,
    createdAt: g.created,
  }
}

// ---------- writes: settings and people ----------

/** The normalized slug, null to remove it, or an Invalid error. */
function checkedSlug(raw: string | null): string | null {
  const slug = normalizeSlug(raw ?? '')
  if (!slug) return null
  if (slug === 'reviewer-sign-in') throw new Invalid({ message: 'This URL is reserved.', field: 'slug' })
  const problem = slugProblem(slug)
  if (problem) throw new Invalid({ message: problem, field: 'slug' })
  return slug
}

/**
 * Claims a slug for a group. A transaction-scoped lock serializes competing
 * claims, creates included, before the unique index sees them. Another
 * group's ID in any case is in use too: lookup tries IDs first, so that ID
 * would win over the slug.
 */
async function claimSlug(tx: Db, data: { slug: string; groupId: string }) {
  await lockGroupRef(tx, data.slug)
  const [taken] = await tx
    .select({ id: groups.id })
    .from(groups)
    .where(and(or(eq(groups.slug, data.slug), sql`lower(${groups.id}) = ${data.slug}`), ne(groups.id, data.groupId)))
  if (taken) throw new Invalid({ message: 'This group URL is already in use.', field: 'slug' })
}

/** The group and its people as they are now, for a history snapshot. Deleted people leave the saved settings. */
async function currentSnapshot(tx: Db, groupId: string) {
  const [group] = await tx.select().from(groups).where(eq(groups.id, groupId))
  if (!group) throw new NotFound({ entity: 'group', id: groupId })
  const people = await tx.execute<{ id: string; name: string }>(sql`${displayNames(sql`${groupId}`)} AND p.deleted_at IS NULL ORDER BY p.created_at, p.id`)
  return groupSnapshot({ group, participants: people.rows })
}

/**
 * Creates a named group with the caller as its admin, and an invitation for
 * each participant with an email, checked as an invite checks it. An
 * invitation URL holds its secret, so it is returned once and never stored;
 * a retried create returns `url: null`. `onCreate` reads the new group once, and
 * what it returns is stored as `created`, so that a retry answers with it too.
 */
export async function createGroup<A = never>(
  tx: Db,
  data: {
    principal: Principal
    baseUrl: string
    groupId: string | null
    idempotencyKey: string | null
    group: CreateInput
    onCreate?: (groupId: string) => Promise<A>
  },
): Promise<typeof GroupCreated.Type & { created?: A }> {
  const urls = new Map<string, string>()
  const result = await idempotent(tx, { principal: data.principal, key: data.idempotencyKey, request: { op: 'create_group', groupId: data.groupId, group: data.group } }, async () => {
    const groupId = data.groupId ?? randomId()
    const named = await groupNamedBy(tx, { id: groupId })
    if (named === groupId) throw new Invalid({ message: 'Group ID is already in use; read it before retrying or choose a new ID', field: 'groupId', reason: 'state' })
    if (named) throw new Invalid({ message: ID_IS_GROUP_URL, field: 'groupId' })
    // Fair use. Under SERIALIZABLE, two creates that both read the count cannot both commit past it.
    const created = await tx.execute<{ count: number }>(sql`SELECT ${groupsCreated(data.principal.userId)} AS count`)
    if ((created.rows[0]?.count ?? 0) >= LIMITS.groupsCreated) throw new Invalid({ message: groupLimitMessage })
    const creator = { id: randomId(), name: participantNameOf(data.principal.name) }
    const others = data.group.participants.map((p) => ({ id: randomId(), name: p.name, email: p.email ?? null }))
    const people = [creator, ...others.map(({ id, name }) => ({ id, name }))]
    if (people.length > LIMITS.participantsPerGroup) throw new Invalid({ message: participantLimitMessage, field: 'participants' })
    if (new Set(people.map((p) => p.name)).size !== people.length)
      throw new Invalid({ message: 'The creator is added automatically. Give each other participant a distinct name.', field: 'participants' })
    const slug = checkedSlug(data.group.slug)
    if (slug) await claimSlug(tx, { slug, groupId })
    await writeNewGroup(tx, {
      group: { id: groupId, slug, name: data.group.name, information: data.group.information, defaultCurrency: data.group.defaultCurrency },
      people,
      members: [{ userId: data.principal.userId, participantId: creator.id, role: 'admin' }],
      creator: data.principal,
    })
    const invitations: (typeof CreatedInvitation.Type)[] = []
    for (const person of others) {
      if (person.email === null) continue
      const { url, ...invitation } = await inviteParticipant(tx, { groupId, participant: person, email: person.email, principal: data.principal, baseUrl: data.baseUrl })
      urls.set(invitation.id, url)
      invitations.push({ ...invitation, url: null })
    }
    return { id: groupId, slug, revision: 1, invitations, ...(data.onCreate ? { created: await data.onCreate(groupId) } : {}) }
  })
  return { ...result, invitations: result.invitations.map((i) => ({ ...i, url: urls.get(i.id) ?? null })) }
}

/**
 * The rows of a new named group at revision 1: the group, its people in the
 * given order, the memberships and the create_group event of `creator`.
 * createGroup writes them after its checks; the test kit's seedGroup writes
 * them with fixed IDs.
 */
export async function writeNewGroup(
  tx: Db,
  data: {
    group: { id: string; slug: string | null; name: string; information: string; defaultCurrency: CurrencyCode }
    people: readonly { id: string; name: string }[]
    members: readonly { userId: string; participantId: string | null; role: Role }[]
    creator: Principal
  },
): Promise<void> {
  const groupId = data.group.id
  await tx.insert(groups).values({ ...data.group, kind: 'named', revision: 1 })
  // One statement per row keeps created_at in insertion order, so the creator is listed first.
  for (const person of data.people) await tx.insert(participants).values({ ...person, groupId, createdAt: sql`clock_timestamp()` })
  if (data.members.length) await tx.insert(memberships).values(data.members.map((m) => ({ ...m, groupId })))
  await recordGroupEvent(tx, { groupId, type: 'create_group', principal: data.creator, groupRevision: 1, data: data.group.name, snapshot: await currentSnapshot(tx, groupId) })
}

async function lockGroup(tx: Db, groupId: string) {
  const [row] = await tx.select().from(groups).where(eq(groups.id, groupId)).for('update')
  if (!row) throw new NotFound({ entity: 'group', id: groupId })
  return row
}

/**
 * Changes group settings and people. Only admins may; `changes` is partial,
 * and `participants`, when given, is the full list of people who are not
 * deleted (see GroupChanges). People bound to an account or named by an open
 * invitation keep their name. A person leaves only through deletePerson.
 */
export async function updateGroup(
  tx: Db,
  data: { principal: Principal; groupId: string; expectedRevision: number; idempotencyKey: string | null; changes: ChangesInput },
): Promise<{ id: string; slug: string | null; revision: number }> {
  const { groupId } = await requireMember(tx, { ...data, admin: 'Only group admins can edit group settings' })
  const request = { op: 'update_group', groupId, expectedRevision: data.expectedRevision, changes: data.changes }
  return idempotent(tx, { principal: data.principal, key: data.idempotencyKey, request }, async () => {
    const group = await lockGroup(tx, groupId)
    if (group.kind === 'private')
      throw new Invalid({ message: 'A private expense is not a named group. Its people and visibility cannot be changed through group settings.' })
    if (group.revision !== data.expectedRevision) throw new Conflict({ entity: 'group', id: groupId, currentRevision: group.revision })
    const changes = data.changes
    if (Object.keys(changes).length === 0) return { id: group.id, slug: group.slug, revision: group.revision }

    if (changes.participants) await replacePeople(tx, { groupId, people: changes.participants })

    const slug = changes.slug === undefined ? group.slug : checkedSlug(changes.slug)
    // A slug the group gives up names no group from now on, and any group may claim it.
    if (slug && slug !== group.slug) await claimSlug(tx, { slug, groupId })
    const revision = group.revision + 1
    await tx
      .update(groups)
      .set({
        revision,
        slug,
        ...(changes.name === undefined ? {} : { name: changes.name }),
        ...(changes.information === undefined ? {} : { information: changes.information }),
        ...(changes.defaultCurrency === undefined ? {} : { defaultCurrency: changes.defaultCurrency }),
      })
      .where(eq(groups.id, groupId))
    await recordGroupEvent(tx, { groupId, type: 'update_group', principal: data.principal, groupRevision: revision, snapshot: await currentSnapshot(tx, groupId) })
    return { id: groupId, slug, revision }
  })
}

async function replacePeople(tx: Db, data: { groupId: string; people: NonNullable<ChangesInput['participants']> }) {
  const everyone = await tx.execute<{ id: string; name: string; reserved: boolean; deleted_at: string | null }>(sql`
    SELECT d.id, d.name, d.deleted_at,
      ${reserved({ group: sql`${data.groupId}`, person: sql`d.id` })} AS reserved
    FROM (${displayNames(sql`${data.groupId}`)}) d
  `)
  const current = everyone.rows.filter((p) => p.deleted_at === null)
  // Fair use. A group that is over the limit already can still rename people.
  if (data.people.length > LIMITS.participantsPerGroup && data.people.length > current.length)
    throw new Invalid({ message: participantLimitMessage, field: 'participants' })
  const byId = new Map(current.map((p) => [p.id, p]))
  const deleted = new Map(everyone.rows.filter((p) => p.deleted_at !== null).map((p) => [p.id, p.name]))
  const seen = new Set<string>()
  for (const person of data.people) {
    if (person.id === undefined) continue
    const deletedName = deleted.get(person.id)
    if (deletedName !== undefined)
      throw new Invalid({ message: `${deletedName} was deleted from this group. Leave deleted people out of the list.`, field: 'participants', reason: 'state' })
    if (!byId.has(person.id))
      throw new Invalid({ message: 'Existing participant IDs must belong to this group; omit the ID to add someone new', field: 'participants' })
    if (seen.has(person.id)) throw new Invalid({ message: 'Duplicate participant ID', field: 'participants' })
    seen.add(person.id)
  }
  // A new name must differ from every other name in the list; two existing people may keep the same name (P-GROUP-72). Deleted people do not count.
  data.people.forEach((person, i) => {
    if (data.people.some((other, j) => j !== i && other.name === person.name && (person.id === undefined || other.id === undefined)))
      throw new Invalid({ message: `Another person is already called ${person.name}. Give each person a distinct name.`, field: 'participants' })
  })
  const kept = new Map(data.people.flatMap((p) => (p.id === undefined ? [] : [[p.id, p.name] as const])))
  for (const person of current) {
    // Leaving a person out never deletes them: deletion revokes access and keeps them in the ledger, so it is its own request.
    if (!kept.has(person.id))
      throw new Invalid({ message: `${person.name} is missing from the list. To remove a person, delete them instead.`, field: 'participants', reason: 'state' })
    if (person.reserved && kept.get(person.id) !== person.name)
      throw new Invalid({ message: 'Members and invited participant identities cannot be renamed.', field: 'participants', reason: 'state' })
  }
  for (const [id, name] of kept)
    if (byId.get(id)?.name !== name) await tx.update(participants).set({ name }).where(and(eq(participants.id, id), eq(participants.groupId, data.groupId)))
  for (const person of data.people)
    if (person.id === undefined)
      await tx.insert(participants).values({ id: randomId(), groupId: data.groupId, name: person.name, createdAt: sql`clock_timestamp()` })
}

/**
 * Deletes a person from a named group. Only admins may, and never themselves
 * (they leave instead). The person's row stays as a tombstone, because the
 * ledger and the history name them: their expenses and balances keep them,
 * marked as deleted, and no new expense can include them, except a payment
 * that settles their balance. Their membership ends and their open
 * invitations are revoked in the same transaction. The group's revision moves
 * on, as for any change of its people.
 */
export async function deletePerson(
  tx: Db,
  data: { principal: Principal; groupId: string; expectedRevision: number; idempotencyKey: string | null; participantId: string },
): Promise<{ id: string; slug: string | null; revision: number }> {
  const me = await requireMember(tx, { ...data, admin: 'Only group admins can delete people' })
  const groupId = me.groupId
  const request = { op: 'delete_person', groupId, expectedRevision: data.expectedRevision, participantId: data.participantId }
  return idempotent(tx, { principal: data.principal, key: data.idempotencyKey, request }, async () => {
    const group = await lockGroup(tx, groupId)
    if (group.kind === 'private') throw new Invalid({ message: 'The people of a private expense cannot be deleted.' })
    if (group.revision !== data.expectedRevision) throw new Conflict({ entity: 'group', id: groupId, currentRevision: group.revision })
    const [person] = await tx
      .execute<{ id: string; name: string; deleted_at: string | null }>(sql`${displayNames(sql`${groupId}`)} AND p.id = ${data.participantId}`)
      .then((r) => r.rows)
    if (!person) throw new Invalid({ message: 'Choose a person in this group.', field: 'participantId' })
    if (person.deleted_at !== null) throw new Invalid({ message: `${person.name} is already deleted.`, field: 'participantId', reason: 'state' })
    if (person.id === me.participantId) throw new Invalid({ message: 'You cannot delete yourself. Leave the group instead.', field: 'participantId', reason: 'state' })
    await revokeInvitations(tx, { groupId, participantId: person.id })
    // The membership keeps its participant, so the ledger still shows the account's name, and that account cannot claim another person here.
    await tx
      .update(memberships)
      .set({ active: false })
      .where(and(eq(memberships.groupId, groupId), eq(memberships.participantId, person.id), eq(memberships.active, true)))
    await tx.update(participants).set({ deletedAt: sql`now()` }).where(and(eq(participants.id, person.id), eq(participants.groupId, groupId)))
    const revision = group.revision + 1
    await tx.update(groups).set({ revision }).where(eq(groups.id, groupId))
    await recordGroupEvent(tx, {
      groupId,
      type: 'update_group',
      principal: data.principal,
      groupRevision: revision,
      data: accessText.deleted(person.name),
      participantId: person.id,
      snapshot: await currentSnapshot(tx, groupId),
    })
    return { id: groupId, slug: group.slug, revision }
  })
}

/**
 * Permanently tombstones a named group whose locked row is `group`: records it
 * in `deleted_groups`, frees its slug (bumping its revision with an activity
 * snapshot), revokes all open invitations, stops open recurring links, and
 * marks every non-deleted receipt of the group in `deleted_receipts` so its
 * storage object can be purged after commit (freeing every uploader's quota).
 * Returns the newly marked receipt IDs for the caller's after-commit purge.
 */
export async function tombstoneGroup(
  tx: Db,
  data: { group: { id: string; revision: number }; principal: Principal },
): Promise<string[]> {
  const { group, principal } = data
  await tx.insert(deletedGroups).values({ groupId: group.id, deletedBy: principal.userId })
  const revision = group.revision + 1
  await tx.update(groups).set({ slug: null, revision }).where(eq(groups.id, group.id))
  await recordGroupEvent(tx, {
    groupId: group.id,
    type: 'update_group',
    principal,
    groupRevision: revision,
    data: 'Group deleted',
    snapshot: await currentSnapshot(tx, group.id),
  })
  await revokeInvitations(tx, { groupId: group.id, all: true })
  await tx.delete(recurringLinks).where(and(eq(recurringLinks.groupId, group.id), isNull(recurringLinks.nextExpenseCreatedAt)))
  const marked = await tx.execute<{ receipt_id: string }>(sql`
    INSERT INTO deleted_receipts (receipt_id, deleted_by)
    SELECT r.id, ${principal.userId}
    FROM receipts r
    WHERE r.group_id = ${group.id}
      AND NOT ${deletedForGood(sql`r`)}
    ON CONFLICT (receipt_id) DO NOTHING
    RETURNING receipt_id
  `)
  return marked.rows.map((r) => r.receipt_id)
}

/**
 * Permanently deletes a named group. Only a signed-in person via the app (never
 * an agent or API key) who is the sole remaining active member (and admin) may
 * delete it. Returns the receipt IDs newly marked for storage purge after commit.
 */
export async function deleteGroup(
  tx: Db,
  data: { principal: Principal; groupId: string; expectedRevision: number; idempotencyKey: string | null },
): Promise<{ id: string; deleted: true; deletedReceiptIds: string[] }> {
  if (data.principal.source !== 'web' || data.principal.agentKeyId !== null)
    throw new Forbidden({ message: 'Only a signed-in person can delete a group.' })
  let deletedReceiptIds: string[] = []
  const request = { op: 'delete_group', groupId: data.groupId, expectedRevision: data.expectedRevision }
  const result = await idempotent(tx, { principal: data.principal, key: data.idempotencyKey, request }, async () => {
    const me = await requireMember(tx, { principal: data.principal, groupId: data.groupId, admin: 'Only group admins can delete a group.' })
    const groupId = me.groupId
    const group = await lockGroup(tx, groupId)
    const [alreadyDeleted] = await tx.select({ groupId: deletedGroups.groupId }).from(deletedGroups).where(eq(deletedGroups.groupId, groupId))
    if (alreadyDeleted) throw groupAccessDenied()
    if (group.kind !== 'named')
      throw new Invalid({ message: 'A private expense is not a named group. Delete the expense instead.' })
    if (group.revision !== data.expectedRevision) throw new Conflict({ entity: 'group', id: groupId, currentRevision: group.revision })
    const [active] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(memberships)
      .where(and(eq(memberships.groupId, groupId), eq(memberships.active, true)))
    if ((active?.count ?? 0) > 1)
      throw new Invalid({ message: 'Only the last remaining member can delete a group.', reason: 'state' })
    await tx
      .update(memberships)
      .set({ active: false })
      .where(and(eq(memberships.userId, data.principal.userId), eq(memberships.groupId, groupId)))
    await recordGroupEvent(tx, {
      groupId,
      type: 'leave_group',
      principal: data.principal,
      data: accessText.left(data.principal.name),
      participantId: me.participantId,
    })
    deletedReceiptIds = await tombstoneGroup(tx, { group, principal: data.principal })
    return { id: groupId, deleted: true as const }
  })
  return { ...result, deletedReceiptIds }
}

// ---------- writes: access ----------

type AccessResult = {
  groupId: string
  joined: boolean
  invitation: { id: string; email: string; participantId: string | null; participantName: string | null; expiresAt: string; url: string | null } | null
}

/** The invitation that a join's link names, or an error. */
async function invitationOfLink(tx: Db, data: { shareUrl: string; baseUrl: string }) {
  const token = tokenOfLink(data)
  if (!token) throw new Invalid({ message: 'Use an email-bound invitation link from this app. A group URL does not grant access.', field: 'shareUrl' })
  const invitation = await findInvitation(tx, token)
  if (!invitation) throw new NotFound({ entity: 'invitation', id: 'token' })
  return invitation
}

/**
 * Every membership change: join, leave, invite, revoke, remove, set a role,
 * and bind an identity. Each writes its activity. Invitee emails stay out of
 * the log (docs/history/v2/DECISIONS.md, P-ACCESS-30). An invitation URL holds its secret, so
 * it is returned once and never stored; a retried invite returns `url: null`.
 */
export async function changeAccess(
  tx: Db,
  data: { principal: Principal; baseUrl: string; idempotencyKey: string | null; request: AccessInput },
): Promise<AccessResult> {
  let url: string | null = null
  const result = await idempotent(tx, { principal: data.principal, key: data.idempotencyKey, request: { op: 'access', ...data.request } }, async () => {
    const out = await applyAccess(tx, data)
    url = out.url
    return out.result
  })
  return url && result.invitation ? { ...result, invitation: { ...result.invitation, url } } : result
}

async function applyAccess(
  tx: Db,
  data: { principal: Principal; baseUrl: string; request: AccessInput },
): Promise<{ result: AccessResult; url: string | null }> {
  const input = data.request
  const me = data.principal
  const pendingInvitation = input.action === 'join' ? await invitationOfLink(tx, { shareUrl: input.shareUrl, baseUrl: data.baseUrl }) : null
  const groupId = pendingInvitation?.groupId ?? (input.action === 'join' ? null : (await resolveGroup(tx, input.groupId)))
  if (!groupId) throw groupAccessDenied()
  const group = await lockGroup(tx, groupId)
  const [groupDeleted] = await tx.select({ groupId: deletedGroups.groupId }).from(deletedGroups).where(eq(deletedGroups.groupId, groupId))
  const [membership] = await tx.select().from(memberships).where(and(eq(memberships.userId, me.userId), eq(memberships.groupId, groupId)))
  const done = (joined = true): { result: AccessResult; url: null } => ({ result: { groupId, joined, invitation: null }, url: null })
  const log = (entry: { type: 'join_group' | 'leave_group' | 'update_group'; data: string; participantId?: string | null }) =>
    recordGroupEvent(tx, { groupId, principal: me, ...entry })

  if (input.action === 'join') {
    const invitation = pendingInvitation
    if (!invitation) throw groupAccessDenied()
    const problem = invitationProblem({ invitation, email: me.email })
    if (problem === 'closed') throw new Forbidden({ message: 'This invitation is expired, revoked, or addressed to a different email' })
    if (groupDeleted) throw groupAccessDenied()
    if (problem === 'no-participant' || !invitation.participantId)
      throw new Invalid({ message: 'This older invitation has no participant identity. Ask an admin to issue a new invitation.', reason: 'state' })
    if (membership?.participantId && membership.participantId !== invitation.participantId)
      throw new Invalid({ message: 'Your account is already tied to another participant in this group.', reason: 'state' })
    const [claimed] = await tx
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.groupId, groupId), eq(memberships.participantId, invitation.participantId), ne(memberships.userId, me.userId)))
    if (claimed) throw new Invalid({ message: 'This participant is already tied to another account.', reason: 'state' })
    if (invitation.acceptedAt) {
      if (membership?.active) return done()
      throw new Invalid({ message: 'Invitation already used', reason: 'state' })
    }
    await tx.update(invitations).set({ acceptedAt: new Date() }).where(eq(invitations.id, invitation.id))
    if (membership)
      await tx
        .update(memberships)
        .set({ active: true, participantId: invitation.participantId, role: membership.active ? membership.role : 'member' })
        .where(and(eq(memberships.userId, me.userId), eq(memberships.groupId, groupId)))
    else await tx.insert(memberships).values({ userId: me.userId, groupId, role: 'member', participantId: invitation.participantId })
    await log({ type: 'join_group', data: accessText.joined(me.name), participantId: invitation.participantId })
    return done()
  }

  if (groupDeleted || !membership?.active) throw groupAccessDenied()
  if (group.kind === 'private') {
    if (input.action === 'remove_member' || input.action === 'set_role') throw new Forbidden({ message: 'Private expense membership cannot be reassigned.' })
    if (input.action === 'invite' || input.action === 'bind_member') {
      const [person] = await tx.execute<{ email: string }>(
        sql`SELECT email FROM private_people WHERE group_id = ${groupId} AND participant_id = ${input.participantId}`,
      ).then((r) => r.rows)
      if (!person || person.email !== normalizeEmail(input.email))
        throw new Forbidden({ message: 'Only the original people may access this private expense.' })
    }
  }
  if (input.action !== 'leave' && membership.role !== 'admin') throw new Forbidden({ message: 'Only group admins can manage access' })

  if (input.action === 'invite' || input.action === 'bind_member') {
    const [participant] = await tx.select().from(participants).where(and(eq(participants.id, input.participantId), eq(participants.groupId, groupId)))
    if (!participant) throw new Invalid({ message: 'Choose a participant in this group.', field: 'participantId' })
    if (participant.deletedAt) throw new Invalid({ message: `${participant.name} was deleted from this group.`, field: 'participantId', reason: 'state' })
    if (input.action === 'invite') {
      const { url, ...invitation } = await inviteParticipant(tx, { groupId, participant, email: input.email, principal: me, baseUrl: data.baseUrl })
      return { result: { groupId, joined: true, invitation: { ...invitation, url: null } }, url }
    }
    const { target, targetAccess } = await claimableBy(tx, { groupId, participantId: participant.id, email: normalizeEmail(input.email) })
    if (!target?.emailVerified || target.id !== input.userId || !targetAccess?.active)
      throw new Invalid({ message: 'The verified email must match the existing member account.' })
    if (targetAccess.participantId) throw new Invalid({ message: 'This member already has a fixed identity.', reason: 'state' })
    await tx.update(memberships).set({ participantId: participant.id }).where(and(eq(memberships.userId, target.id), eq(memberships.groupId, groupId)))
    await log({ type: 'update_group', data: accessText.bound({ member: target.name, participant: participant.name }), participantId: participant.id })
    return done()
  }

  if (input.action === 'revoke_invitation') {
    const [row] = await revokeInvitations(tx, { groupId, invitationId: input.invitationId })
    if (!row) throw new NotFound({ entity: 'pendingInvitation', id: input.invitationId })
    await log({ type: 'update_group', data: accessText.invitation({ action: 'revoked', participantName: row.participantName }), participantId: row.participantId })
    return done()
  }

  const targetUserId = input.action === 'leave' ? me.userId : input.userId
  const [target] = await tx
    .select({ role: memberships.role, active: memberships.active, participantId: memberships.participantId, name: user.name })
    .from(memberships)
    .innerJoin(user, eq(user.id, memberships.userId))
    .where(and(eq(memberships.userId, targetUserId), eq(memberships.groupId, groupId)))
  if (!target?.active) throw new NotFound({ entity: 'member', id: targetUserId })
  const nextRole = input.action === 'set_role' ? input.role : null
  if (target.role === 'admin' && nextRole !== 'admin') {
    const [admins] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(memberships)
      .where(and(eq(memberships.groupId, groupId), eq(memberships.active, true), eq(memberships.role, 'admin')))
    if ((admins?.count ?? 0) <= 1) throw new Invalid({ message: 'Choose another admin before removing or demoting the last admin', reason: 'state' })
  }
  const where = and(eq(memberships.userId, targetUserId), eq(memberships.groupId, groupId))
  if (nextRole) {
    await tx.update(memberships).set({ role: nextRole }).where(where)
    await log({ type: 'update_group', data: accessText.role({ name: target.name, role: nextRole }), participantId: target.participantId })
    return done()
  }
  await tx.update(memberships).set({ active: false }).where(where)
  if (input.action === 'leave') {
    await log({ type: 'leave_group', data: accessText.left(target.name), participantId: target.participantId })
    return done(false)
  }
  await log({ type: 'update_group', data: accessText.removed(target.name), participantId: target.participantId })
  return done()
}

/**
 * Checks that the account of `email` may take the participant, as invite and
 * bind_member require, and returns that account and its membership, if any.
 */
async function claimableBy(tx: Db, data: { groupId: string; participantId: string; email: string }) {
  const { groupId, participantId, email } = data
  const [target] = await tx.select().from(user).where(sql`lower(${user.email}) = ${email}`)
  const [targetAccess] = target ? await tx.select().from(memberships).where(and(eq(memberships.userId, target.id), eq(memberships.groupId, groupId))) : []
  if (targetAccess?.participantId && targetAccess.participantId !== participantId)
    throw new Invalid({ message: 'That account is already tied to a different participant.', reason: 'state' })
  const [claimed] = await tx.select({ userId: memberships.userId }).from(memberships).where(and(eq(memberships.groupId, groupId), eq(memberships.participantId, participantId)))
  if (claimed && claimed.userId !== target?.id) throw new Invalid({ message: 'That participant is already tied to another account.', reason: 'state' })
  const [pending] = await tx
    .execute(sql`SELECT 1 FROM invitations i WHERE i.group_id = ${groupId} AND ${openInvitation(sql`i`)} AND (i.email = ${email} OR i.participant_id = ${participantId}) LIMIT 1`)
    .then((result) => result.rows)
  if (pending) throw new Invalid({ message: 'An invitation already reserves this email or participant. Revoke it before making another.', reason: 'state' })
  return { target, targetAccess }
}

/**
 * Invites `email` to join as `participant` and writes the activity: the one
 * invite of an admin's invite and of a new group's participants. The caller
 * checks that the principal is an admin of the group.
 */
async function inviteParticipant(
  tx: Db,
  data: { groupId: string; participant: { id: string; name: string }; email: string; principal: Principal; baseUrl: string },
) {
  const { groupId, participant } = data
  const email = normalizeEmail(data.email)
  const { targetAccess } = await claimableBy(tx, { groupId, participantId: participant.id, email })
  if (targetAccess?.active) throw new Invalid({ message: 'That account is already a member. Bind its identity in member settings if needed.', reason: 'state' })
  const invitation = await createInvitation(tx, {
    groupId,
    email,
    participantId: participant.id,
    participantName: participant.name,
    createdBy: data.principal.userId,
    baseUrl: data.baseUrl,
  })
  await recordGroupEvent(tx, {
    groupId,
    principal: data.principal,
    type: 'update_group',
    data: accessText.invitation({ action: 'created', participantName: participant.name }),
    participantId: participant.id,
  })
  return invitation
}

async function resolveGroup(tx: Db, ref: string) {
  const result = await tx.execute<{ id: string | null }>(sql`
    SELECT g.id FROM groups g
    WHERE g.id = ${groupIdOfInput(ref)}
      AND NOT EXISTS (SELECT 1 FROM deleted_groups dg WHERE dg.group_id = g.id)
  `)
  return result.rows[0]?.id ?? null
}

/**
 * The one switch for a signed-in visitor whose email is not the invited one,
 * while the invitation is still open. `name-address` names the invited address,
 * so a person with two sign-ins (Apple and Google) knows which one to use; it
 * discloses that address to whoever holds the link. `unavailable` says only
 * that the invitation does not work, as before Apple. It stays `unavailable`,
 * which discloses nothing, until the owner decides.
 */
const OPEN_INVITATION_FOR_ANOTHER_EMAIL: 'name-address' | 'unavailable' = 'unavailable'

/** What the invite page shows to the signed-in visitor. Anything but a usable invitation for this account is "unavailable", but see the switch above. */
export async function previewInvitation(db: Db, data: { principal: Principal; token: string }) {
  const invitation = await findInvitation(db, data.token)
  if (!invitation) return { status: 'unavailable' as const }
  if (invitationProblem({ invitation, email: data.principal.email })) {
    // Open for its own address: the caller's email is the only problem.
    const open = invitationProblem({ invitation, email: invitation.email }) === null
    return open && OPEN_INVITATION_FOR_ANOTHER_EMAIL === 'name-address'
      ? { status: 'other-account' as const, invitedEmail: invitation.email }
      : { status: 'unavailable' as const }
  }
  const [group] = await db
    .execute<{ kind: GroupKind; name: string }>(sql`
      SELECT g.kind, g.name FROM groups g
      WHERE g.id = ${invitation.groupId}
        AND NOT EXISTS (SELECT 1 FROM deleted_groups dg WHERE dg.group_id = g.id)
        AND (${invitation.acceptedAt === null} OR EXISTS (SELECT 1 FROM ${myMemberships(data.principal.userId)} me WHERE me.group_id = g.id))
    `)
    .then((r) => r.rows)
  // No such group, or an accepted invitation of a person who is no longer in it.
  if (!group) return { status: 'unavailable' as const }
  return { status: 'valid' as const, kind: group.kind, groupName: group.name, participantName: invitation.participantName ?? '' }
}
