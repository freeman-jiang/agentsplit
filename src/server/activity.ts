// The activity log: the one writer of activity rows, their snapshots and texts,
// and the SQL that reads who did what. Activities are append-only, so the
// readers also understand every format the current app and earlier v2 wrote.
import { sql, type SQL } from 'drizzle-orm'
import type { activities } from '../../db/schema/app'
import type { CurrencyCode } from '../shared/currencies'
import { DELETED_PERSON } from '../shared/account'
import { participantNameOf } from '../shared/groups'
import { titleWithVendor } from '../shared/history'
import type { V2ExpenseSnapshot, V2GroupSnapshot } from '../shared/snapshots'
import type { ActivityType, ExpenseKind, Recurrence, Role, SplitMode } from '../shared/vocabulary'
import { randomId } from '../shared/ids'
import type { Principal } from './core/access'
import { ADVISORY_LOCKS, BusyAdvisoryLock, type Db } from './core/db'
import { accountName } from './people'
import { iso } from './sql'

// ---------- actors ----------

/** The author the readers show for an activity without a user: the hourly recurring job (P-RECUR-17). */
const SYSTEM_ACTOR = 'Automatic recurrence'
/** The author the attribution shows for a user whose name was not recorded. */
const UNKNOWN_ACTOR = 'Member'

/** The actor columns of an activity row; null is the system (the hourly job). */
const actorColumns = (principal: Principal | null) =>
  principal
    ? { source: principal.source, actorName: principal.name, actorUserId: principal.userId, agentKeyId: principal.agentKeyId }
    : { source: 'system' as const, actorName: null, actorUserId: null, agentKeyId: null }

/**
 * Is the author of activity row `alias` a deleted account? A row that names
 * its author without a user ID (history imported from the current app) names
 * them by its participant, so that participant's account counts.
 */
export const actorDeleted = (alias: SQL) => sql`(EXISTS (SELECT 1 FROM deleted_accounts da WHERE da.user_id = ${alias}.actor_user_id)
  OR (${alias}.actor_user_id IS NULL AND ${alias}.actor_name IS NOT NULL AND EXISTS (SELECT 1 FROM memberships dm JOIN deleted_accounts da ON da.user_id = dm.user_id
    WHERE dm.group_id = ${alias}.group_id AND dm.participant_id = ${alias}.participant_id)))`

/**
 * The author name of activity row `alias` as recorded, or "Deleted person" when
 * that account was deleted since (actorDeleted). Rows are append-only, so the
 * readers replace the name; every read of `actor_name` goes through here.
 */
export const recordedActorName = (alias: SQL) => sql<string | null>`CASE WHEN ${actorDeleted(alias)} THEN ${DELETED_PERSON}::text ELSE nullif(btrim(${alias}.actor_name), '') END`

/** The name to show for the author of activity row `a`, as recorded. */
export const actorName = sql`CASE WHEN a.source = 'system' AND a.actor_name IS NULL THEN ${SYSTEM_ACTOR} ELSE ${recordedActorName(sql`a`)} END`

/**
 * The source of activity row `alias` as it is shown and exported. Agent writes
 * are `agent`, as in the current app and the imported history. Rows that v2
 * wrote before this rule have `mcp`, and activities are permanent, so the
 * readers rename them (docs/history/v2/DECISIONS.md, parity audit, P-DB-79).
 */
export const activitySource = (alias: SQL) => sql`CASE WHEN ${alias}.source = 'mcp' THEN 'agent' ELSE ${alias}.source END`

/**
 * Is activity row `alias` a real create or edit? A baseline is not
 * (isBaseline in src/shared/history.ts, P-HIST-09).
 */
export const notBaseline = (alias: SQL) => sql`${alias}.source <> 'baseline' AND (${alias}.expense_revision IS NULL OR ${alias}.expense_revision > 0)`

// ---------- attribution ----------

/** One create or update of an expense, for attribution. `currentName` is the verified account's name now, when asked for. */
export type AttributionEvent = {
  type: 'create_expense' | 'update_expense'
  time: string
  userId: string | null
  actorName: string | null
  source: string
  currentName: string | null
}

/**
 * The create and update events of expense `expenseId`, oldest first, without
 * baselines, as a JSON array of AttributionEvent. `through` keeps the events
 * up to one recorded event; the names are then the ones recorded at the time,
 * not the accounts' current names, as in the current app (P-FEED-40).
 */
export const attributionEvents = (data: { groupId: SQL; expenseId: SQL; through?: SQL }) => sql`
  coalesce((SELECT json_agg(json_build_object('type', a.type, 'time', ${iso(sql`a.time`)}, 'userId', a.actor_user_id, 'actorName', ${recordedActorName(sql`a`)}, 'source', ${activitySource(sql`a`)},
      'currentName', ${data.through === undefined ? sql`(SELECT ${accountName(sql`u.name`)} FROM "user" u WHERE u.id = a.actor_user_id AND u.email_verified)` : sql`NULL`}) ORDER BY a.sequence)
    FROM activities a WHERE a.expense_id = ${data.expenseId} AND a.group_id = ${data.groupId} AND a.type IN ('create_expense', 'update_expense') AND ${notBaseline(sql`a`)}
      ${data.through === undefined ? sql`` : sql`AND a.sequence <= (SELECT b.sequence FROM activities b WHERE b.id = ${data.through})`}), '[]')`

type Actor = { userId: string | null; name: string; source: string }

/**
 * The current app's expenseAttributions: who added and last edited an expense,
 * from its events, never from the payer. An event without a user is shown only
 * for the system. `viewer` gets the time of their own last edit.
 */
export function attributionOf(data: { events: readonly AttributionEvent[]; viewer: string }) {
  const row: { createdAt: string | null; updatedAt: string | null; lastEditedByYouAt: string | null; createdBy: Actor | null; updatedBy: Actor | null } = {
    createdAt: null,
    updatedAt: null,
    lastEditedByYouAt: null,
    createdBy: null,
    updatedBy: null,
  }
  for (const event of data.events) {
    const actor =
      event.userId || event.source === 'system'
        ? { userId: event.userId, name: event.currentName ?? event.actorName ?? (event.source === 'system' ? SYSTEM_ACTOR : UNKNOWN_ACTOR), source: event.source }
        : null
    if (event.type === 'create_expense') {
      if (row.createdAt === null) {
        row.createdBy = actor
        row.createdAt = event.time
      }
    } else {
      row.updatedBy = actor
      row.updatedAt = event.time
      if (event.userId === data.viewer) row.lastEditedByYouAt = event.time
    }
  }
  return row
}

// ---------- texts ----------

/**
 * The texts of access changes. Each names people by name, never by email or
 * user ID, so readers show it in full (P-ACCESS-30). The Log reads an
 * update_group text as "<text> by <actor>.". A member's name is its account's
 * name, which a sign-in can leave blank: the text then says what
 * participantNameOf says, because history keeps the text as written.
 */
export const accessText = {
  joined: (name: string) => `${participantNameOf(name)} joined`,
  left: (name: string) => `${participantNameOf(name)} left`,
  removed: (name: string) => `${participantNameOf(name)} removed`,
  deleted: (name: string) => `${name} deleted from the group`,
  role: (data: { name: string; role: Role }) => `${participantNameOf(data.name)} made ${data.role === 'admin' ? 'an admin' : 'a member'}`,
  bound: (data: { member: string; participant: string }) => `Member identity of ${participantNameOf(data.member)} bound to ${data.participant}`,
  invitation: (data: { action: 'created' | 'revoked'; participantName: string | null }) =>
    `Invitation ${data.action}${data.participantName ? ` for ${data.participantName}` : ''}`,
}

/**
 * The actions of the current app's access texts, "<action>: <target>" (its
 * group-access.ts log calls: each access request, and two phrases). Its
 * targets are user IDs and emails, so readers show only the action
 * (P-ACCESS-30, P-EXPORT-14). v2 wrote names in this form before its
 * sentences, and those rows read the same way.
 */
const V1_ACCESS_ACTIONS: ReadonlySet<string> = new Set([
  'join',
  'leave',
  'invite',
  'revoke_invitation',
  'remove_member',
  'set_role',
  'bind_member',
  'Member identity bound',
  'Invitation created',
])

/** The create_group text of a private context, and the text of its renewed invitation. */
export const PRIVATE_CONTEXT_TEXT = 'Private expense'
export const PRIVATE_INVITATION_RENEWED = 'Private expense invitation renewed'

const ACCESS_TYPES: ReadonlySet<ActivityType> = new Set(['join_group', 'leave_group', 'update_group'])

/**
 * The saved title of activity row `alias` as JSON `{ title, vendor }`, for an
 * expense event without stored text: v2 rows from before the text rule have
 * none, so it comes from the last saved snapshot at that event (P-EXP-107).
 * That is the row's own snapshot when it has one, so only a row without one
 * looks back. NULL for any other row.
 */
export const savedTitle = (alias: SQL) => {
  const titleOf = (snapshot: SQL) =>
    sql`CASE WHEN ${snapshot}->'expense'->>'title' IS NOT NULL THEN json_build_object('title', ${snapshot}->'expense'->>'title', 'vendor', ${snapshot}->'expense'->>'vendor') END`
  return sql`CASE WHEN ${alias}.data IS NOT NULL OR ${alias}.expense_id IS NULL THEN NULL
  WHEN ${alias}.snapshot IS NOT NULL THEN ${titleOf(sql`${alias}.snapshot`)}
  ELSE (SELECT ${titleOf(sql`s.snapshot`)}
    FROM activities s WHERE s.group_id = ${alias}.group_id AND s.expense_id = ${alias}.expense_id AND s.sequence <= ${alias}.sequence AND s.snapshot IS NOT NULL
    ORDER BY s.sequence DESC LIMIT 1) END`
}

/**
 * How a reader finds each access text that names its participant, the
 * activity type that writes it, and the same text with "Deleted person" in
 * place of the names. Rows are append-only, so a text keeps the name of its
 * time; activityText renames the participant of a deleted account, as
 * readSnapshot renames them in snapshots. One entry per accessText builder, so
 * a new text cannot skip the rename. Each pattern matches a whole text of its
 * type only, so "Jake joined" inside an invitation text is no join. A name can
 * be empty in rows that an earlier writer made.
 */
const DELETED_SUBJECT: {
  readonly [K in keyof typeof accessText]: { readonly type: ActivityType; readonly pattern: RegExp; readonly renamed: (match: RegExpExecArray) => string }
} = {
  invitation: {
    type: 'update_group',
    pattern: /^Invitation (created|revoked) for .*$/s,
    renamed: (match) => accessText.invitation({ action: match[1] === 'created' ? 'created' : 'revoked', participantName: DELETED_PERSON }),
  },
  // The participant is the row's: once it is bound, the member and the participant are one person.
  bound: {
    type: 'update_group',
    pattern: /^Member identity of .* bound to .*$/s,
    renamed: () => accessText.bound({ member: DELETED_PERSON, participant: DELETED_PERSON }),
  },
  role: {
    type: 'update_group',
    pattern: /^.* made (an admin|a member)$/s,
    renamed: (match) => accessText.role({ name: DELETED_PERSON, role: match[1] === 'an admin' ? 'admin' : 'member' }),
  },
  deleted: { type: 'update_group', pattern: /^.* deleted from the group$/s, renamed: () => accessText.deleted(DELETED_PERSON) },
  removed: { type: 'update_group', pattern: /^.* removed$/s, renamed: () => accessText.removed(DELETED_PERSON) },
  joined: { type: 'join_group', pattern: /^.* joined$/s, renamed: () => accessText.joined(DELETED_PERSON) },
  left: { type: 'leave_group', pattern: /^.* left$/s, renamed: () => accessText.left(DELETED_PERSON) },
}

/** The text of an access change about a deleted account that two access texts could have written, such as an invitation for "Joe made an admin" and the promotion of "Invitation created for Joe". */
export const AMBIGUOUS_DELETED_SUBJECT = `Access changed for ${DELETED_PERSON}`

/** Each rename of access text `text` of a row of `type`, one per access text that matches it. */
const deletedSubjectReadings = (data: { type: ActivityType; text: string }) =>
  new Set(
    Object.values(DELETED_SUBJECT).flatMap(({ type, pattern, renamed }) => {
      const match = type === data.type ? pattern.exec(data.text) : null
      return match ? [renamed(match)] : []
    }),
  )

/** Access text `text` of a row of `type` with "Deleted person" for the names of its participant, or the text unchanged when no access text matches. */
function withDeletedSubject(data: { type: ActivityType; text: string }): string {
  const [first, ...others] = deletedSubjectReadings(data)
  if (first === undefined) return data.text
  return others.length ? AMBIGUOUS_DELETED_SUBJECT : first
}

/** The text of an access change without a participant that two access texts could have written: neither its action nor its subject is known. */
export const AMBIGUOUS_UNLINKED = 'Access changed'

/**
 * An invitation text that an earlier writer stored without its participant, in
 * a group with a deleted account: the row cannot say whether its name is the
 * deleted person's, so it shows only the action, as the current app's texts do,
 * or AMBIGUOUS_UNLINKED when another access text could have written it. Null for
 * any other text.
 */
function unlinkedInvitation(text: string): string | null {
  const match = DELETED_SUBJECT.invitation.pattern.exec(text)
  if (!match) return null
  if (deletedSubjectReadings({ type: 'update_group', text }).size > 1) return AMBIGUOUS_UNLINKED
  return `Invitation ${match[1] === 'created' ? 'created' : 'revoked'}`
}

/** An activity row as activityText reads it. `actorDeleted`: the row's actor is a deleted account (recordedActorName). */
export type ActivityTextRow = {
  type: ActivityType
  data: string | null
  saved: { title: string; vendor: string | null } | null
  participantId: string | null
  actorDeleted: boolean
}

/**
 * The text of an activity as it is shown and exported: an expense event's
 * "<vendor> — <title>" (stored, or from savedTitle), the current app's access
 * change without its target, an access change about a deleted account with
 * "Deleted person" for its names, and any other text unchanged. The change is
 * about a deleted account when its participant is in `deleted` (the
 * participants of deleted accounts), or when it is a leave by a deleted
 * actor: a member without a participant leaves as the row's actor. An
 * invitation text without a participant loses its name once the group has a
 * deleted account (unlinkedInvitation).
 */
export function activityText(data: { row: ActivityTextRow; deleted: ReadonlySet<string> }): string | null {
  const { row } = data
  if (row.data === null) return row.saved ? titleWithVendor(row.saved) : null
  if (!ACCESS_TYPES.has(row.type)) return row.data
  const at = row.data.indexOf(': ')
  const action = at === -1 ? null : row.data.slice(0, at)
  if (action !== null && V1_ACCESS_ACTIONS.has(action)) return action
  const deletedSubject = (row.participantId !== null && data.deleted.has(row.participantId)) || (row.type === 'leave_group' && row.actorDeleted)
  if (deletedSubject) return withDeletedSubject({ type: row.type, text: row.data })
  if (row.participantId === null && row.type === 'update_group' && data.deleted.size > 0) return unlinkedInvitation(row.data) ?? row.data
  return row.data
}

// ---------- snapshots ----------

/** The group as an expense snapshot names it. */
export type SnapshotGroup = { readonly id: string; readonly name: string; readonly slug: string | null; readonly defaultCurrency: string }

/** What a revision's snapshot stores of an expense, as the read model (expense-read.ts) gives it. */
export type RevisionExpense = {
  readonly id: string
  readonly groupId: string
  readonly revision: number
  readonly kind: ExpenseKind
  readonly title: string
  readonly vendor: string | null
  readonly notes: string
  readonly categoryId: number
  readonly expenseDate: string
  readonly currency: CurrencyCode
  readonly amount: string
  readonly originalAmount: string | null
  readonly originalCurrency: CurrencyCode | null
  readonly conversionRate: string | null
  readonly splitMode: SplitMode
  readonly payers: readonly { readonly participantId: string; readonly amount: string }[]
  readonly shares: readonly { readonly participantId: string; readonly amount: string; readonly weight: string }[]
  readonly recurrence: Recurrence
  readonly createdAt: string
  readonly updatedAt: string
  readonly documentCount: number
  /** null when the read did not include them. */
  readonly documents: readonly { readonly id: string; readonly url: string; readonly width: number; readonly height: number }[] | null
}

/**
 * The v2 history snapshot of one expense revision, with its receipt pointers,
 * so that a receipt removed later stays in the earlier revision. Attribution
 * is not part of a revision: it comes from the activities themselves.
 */
export function expenseSnapshot(data: { group: SnapshotGroup; expense: RevisionExpense; names: ReadonlyMap<string, string> }) {
  const e = data.expense
  const name = (participantId: string) => data.names.get(participantId) ?? ''
  return {
    schemaVersion: 2,
    kind: e.kind,
    group: { id: data.group.id, name: data.group.name, slug: data.group.slug, currency: data.group.defaultCurrency },
    expense: {
      id: e.id,
      groupId: e.groupId,
      revision: e.revision,
      kind: e.kind,
      title: e.title,
      vendor: e.vendor,
      notes: e.notes,
      categoryId: e.categoryId,
      expenseDate: e.expenseDate,
      currency: e.currency,
      amount: e.amount,
      ...(e.originalAmount === null ? {} : { originalAmount: e.originalAmount, originalCurrency: e.originalCurrency, conversionRate: e.conversionRate }),
      splitMode: e.splitMode,
      payers: e.payers.map((p) => ({ participantId: p.participantId, amount: p.amount, name: name(p.participantId) })),
      shares: e.shares.map((s) => ({ participantId: s.participantId, amount: s.amount, weight: s.weight, name: name(s.participantId) })),
      recurrence: e.recurrence,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      documentCount: e.documentCount,
      documents: (e.documents ?? []).map((d) => ({ id: d.id, url: d.url, width: d.width, height: d.height })),
    },
  } satisfies typeof V2ExpenseSnapshot.Encoded
}

/** The v2 history snapshot of a group and its participants, in the given order. */
export function groupSnapshot(data: {
  group: { id: string; name: string; slug: string | null; information: string; defaultCurrency: CurrencyCode; revision: number }
  participants: readonly { id: string; name: string }[]
}) {
  const { group } = data
  return {
    schemaVersion: 2,
    kind: 'group',
    group: {
      id: group.id,
      name: group.name,
      slug: group.slug,
      information: group.information,
      currency: group.defaultCurrency,
      revision: group.revision,
      participants: data.participants.map((p) => ({ id: p.id, name: p.name })),
    },
  } satisfies typeof V2GroupSnapshot.Encoded
}

// ---------- writers ----------

type ActivityInput = Omit<typeof activities.$inferInsert, 'sequence' | 'time' | 'id'> & ReturnType<typeof actorColumns>

/**
 * Lock the group before PostgreSQL assigns sequence and time. A late commit
 * cannot then change balances at an activity that a reader has already seen.
 * Retry instead of waiting with locks on rows another writer may still need,
 * for example when it creates several recurring expenses in one transaction.
 */
async function appendActivity(tx: Db, row: ActivityInput) {
  const key = sql`${ADVISORY_LOCKS.groupActivity}, hashtext(${row.groupId})`
  const result = await tx.execute<{ acquired: boolean; by: string | null }>(sql`
    WITH gate AS (
      SELECT pg_try_advisory_xact_lock(${key}) AS acquired
    ), recorded AS (
      INSERT INTO activities (id, group_id, type, expense_id, expense_revision, participant_id, group_revision,
        data, snapshot, source, actor_name, actor_user_id, agent_key_id)
      SELECT ${randomId()}, ${row.groupId}, ${row.type}, ${row.expenseId ?? null}, ${row.expenseRevision ?? null},
        ${row.participantId ?? null}, ${row.groupRevision ?? null}, ${row.data ?? null}, ${row.snapshot == null ? null : JSON.stringify(row.snapshot)}::jsonb,
        ${row.source}, ${row.actorName}, ${row.actorUserId}, ${row.agentKeyId}
      FROM gate WHERE acquired
      ${row.expenseRevision === 0 ? sql`ON CONFLICT DO NOTHING` : sql``}
      RETURNING ${recordedActorName(sql`activities`)} AS "by"
    )
    SELECT acquired, (SELECT "by" FROM recorded) AS "by" FROM gate`)
  if (!result.rows[0]?.acquired) throw new BusyAdvisoryLock(key)
  return result.rows[0].by
}

/**
 * Records one expense event in the write's transaction: its text, and for a
 * create or update the snapshot of the revision. `principal` null is the
 * system. A baseline (revision 0) is written once; a second one is skipped.
 * Returns the recorded author name for the write response.
 */
export async function recordExpenseEvent(
  tx: Db,
  data: {
    type: 'create_expense' | 'update_expense' | 'delete_expense'
    expense: RevisionExpense
    revision: number
    principal: Principal | null
    /** The group and the people's names, for the snapshot. A deletion stores none. */
    snapshot: { group: SnapshotGroup; names: ReadonlyMap<string, string> } | null
  },
) {
  return appendActivity(tx, {
    groupId: data.expense.groupId,
    type: data.type,
    expenseId: data.expense.id,
    expenseRevision: data.revision,
    // "<vendor> — <title>", as the current app stores it; a deletion keeps the deleted expense's text.
    data: titleWithVendor(data.expense),
    snapshot: data.snapshot ? expenseSnapshot({ group: data.snapshot.group, expense: data.expense, names: data.snapshot.names }) : null,
    ...actorColumns(data.principal),
  })
}

/** Records one group event: a create, a settings change with its snapshot, or an access change with its text. */
export async function recordGroupEvent(
  tx: Db,
  data: {
    groupId: string
    type: 'create_group' | 'update_group' | 'join_group' | 'leave_group'
    principal: Principal
    data?: string | null
    participantId?: string | null
    groupRevision?: number
    snapshot?: ReturnType<typeof groupSnapshot>
  },
) {
  await appendActivity(tx, {
    groupId: data.groupId,
    type: data.type,
    data: data.data ?? null,
    participantId: data.participantId ?? null,
    groupRevision: data.groupRevision ?? null,
    snapshot: data.snapshot ?? null,
    ...actorColumns(data.principal),
  })
}
