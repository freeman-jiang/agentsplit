// Recurring expenses. Each live expense of a series may hold one open link
// with the date of its next occurrence. The hourly job (app.ts
// `scheduled`) creates due occurrences; reads never write (docs/history/v2/DECISIONS.md,
// P-BAL-30 and P-RECUR-08).
import { and, eq, isNull, sql } from 'drizzle-orm'
import { expenseDocuments, groups, recurringLinks } from '../../db/schema/app'
import { todayUtc } from '../shared/dates'
import { inExpenseDateRange } from '../shared/expense-rules'
import { idOfBytes, randomId } from '../shared/ids'
import { LIMITS } from '../shared/limits'
import type { Recurrence } from '../shared/vocabulary'
import { requireMember, type Principal } from './core/access'
import { recordExpenseEvent } from './activity'
import { serializableAttempts, type Db } from './core/db'
import { documentRows, EXPENSE_FIELDS, fieldColumn, isActiveSeries, loadExpenses, openLink } from './expense-read'
import { displayNames } from './people'
import { textList } from './sql'

const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate()

/**
 * The date after `from` in a series. A monthly series keeps its anchor day
 * where the month has it, and the month's last day otherwise, so Jan 31 gives
 * Feb 28 and then Mar 31 (P-RECUR-07).
 */
export function nextDate(data: { from: string; rule: Exclude<Recurrence, 'none'>; anchorDay: number }): string {
  const [year = 0, month = 1, day = 1] = data.from.split('-').map(Number)
  const date =
    data.rule === 'monthly'
      ? new Date(Date.UTC(year, month, Math.min(data.anchorDay, daysIn(year, month))))
      : new Date(Date.UTC(year, month - 1, day + (data.rule === 'daily' ? 1 : 7)))
  return todayUtc(date)
}

const dayOf = (date: string) => Number(date.slice(8, 10))

/** The recurring link of an expense, as the expense write context (ledger.ts) reads it. */
export type LinkState = { readonly id: string; readonly actedOn: boolean }

type Frame = { readonly recurrence: Recurrence; readonly expenseDate: string }
type SeriesEvent = { kind: 'delete' } | { kind: 'save'; previous: Frame | null; current: Frame }
type Due = { nextExpenseDate: string; anchorDay: number }
type SeriesChange = { kind: 'keep' } | { kind: 'stop'; id: string } | { kind: 'open'; due: Due } | { kind: 'move'; id: string; due: Due }

function nextDue(data: { from: string; rule: Exclude<Recurrence, 'none'>; anchorDay: number }): Due | null {
  if (!inExpenseDateRange(data.from)) return null
  const nextExpenseDate = nextDate(data)
  return inExpenseDateRange(nextExpenseDate) ? { nextExpenseDate, anchorDay: data.anchorDay } : null
}

/** A historical occurrence can never restart or stop a series (P-RECUR-23). */
function planSeries(link: LinkState | null, event: SeriesEvent): SeriesChange {
  if (link?.actedOn) return { kind: 'keep' }
  if (event.kind === 'delete' || event.current.recurrence === 'none') return link ? { kind: 'stop', id: link.id } : { kind: 'keep' }
  const { previous, current } = event
  // Preserve the anchor through a short month unless the date or rule changed (P-RECUR-20).
  if (link && (!previous || (previous.recurrence === current.recurrence && previous.expenseDate === current.expenseDate))) return { kind: 'keep' }
  const due = nextDue({ from: current.expenseDate, rule: event.current.recurrence, anchorDay: dayOf(current.expenseDate) })
  if (!due) return link ? { kind: 'stop', id: link.id } : { kind: 'keep' }
  return link ? { kind: 'move', id: link.id, due } : { kind: 'open', due }
}

/** Apply the decision in the transaction that locked the expense. */
export async function syncRecurrence(tx: Db, data: { groupId: string; expenseId: string; link: LinkState | null; event: SeriesEvent }) {
  const change = planSeries(data.link, data.event)
  switch (change.kind) {
    case 'keep':
      return
    case 'stop':
      await tx.delete(recurringLinks).where(and(eq(recurringLinks.id, change.id), isNull(recurringLinks.nextExpenseCreatedAt)))
      return
    case 'open':
      await tx.insert(recurringLinks).values({ id: randomId(), groupId: data.groupId, currentFrameExpenseId: data.expenseId, ...change.due })
      return
    case 'move':
      await tx.update(recurringLinks).set(change.due).where(eq(recurringLinks.id, change.id))
      return
  }
}

/**
 * The ID of the occurrence a link creates. It depends only on the link, so a
 * second run that somehow reaches the same link fails on the primary key
 * instead of creating a duplicate.
 */
async function occurrenceId(linkId: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`agentsplit-recurrence:${linkId}`)))
  return idOfBytes(digest.slice(0, 21))
}

type DueLink = { id: string; group_id: string; current_frame_expense_id: string; next_expense_date: string; anchor_day: number }

/** The next due link, if any, locked for this transaction. Links in `skip` failed earlier in this run. */
async function nextDueLink(tx: Db, data: { today: string; groupId?: string | undefined; skip: ReadonlySet<string> }) {
  const due = await tx.execute<DueLink>(sql`
    SELECT l.id, l.group_id, l.current_frame_expense_id, l.next_expense_date::text AS next_expense_date, l.anchor_day
    FROM recurring_links l
    WHERE l.next_expense_created_at IS NULL AND l.next_expense_date <= ${data.today}::date
      AND l.next_expense_date BETWEEN ${LIMITS.expenseDateMin}::date AND ${LIMITS.expenseDateMax}::date
      AND NOT EXISTS (SELECT 1 FROM deleted_groups dg WHERE dg.group_id = l.group_id)
      ${data.groupId ? sql`AND l.group_id = ${data.groupId}` : sql``}
      ${data.skip.size ? sql`AND l.id NOT IN (${textList([...data.skip])})` : sql``}
    ORDER BY l.next_expense_date, l.id
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  `)
  return due.rows[0] ?? null
}

/**
 * Creates the occurrence that `link` is due for and opens the next link. The
 * link row is locked and closed in the same transaction, so a rerun or a
 * concurrent run never creates the same occurrence twice. Returns null when
 * the series ended without its link being removed (legacy data): the link is
 * dropped then.
 */
async function materialize(tx: Db, data: { link: DueLink; principal: Principal | null }): Promise<string | null> {
  const { link } = data
  const [frame] = await loadExpenses(tx, { ids: [link.current_frame_expense_id], parts: { documents: true } })
  if (!frame || frame.deleted || frame.recurrence === 'none') {
    await tx.delete(recurringLinks).where(eq(recurringLinks.id, link.id))
    return null
  }
  const id = await occurrenceId(link.id)
  const date = link.next_expense_date
  // The copy keeps every stored part exactly, so its sums hold as the frame's do (P-RECUR-15).
  const copied = sql.join(
    EXPENSE_FIELDS.filter((field) => field !== 'expenseDate').map(fieldColumn),
    sql`, `,
  )
  await tx.execute(sql`
    INSERT INTO expenses (id, group_id, revision, expense_date, ${copied})
    SELECT ${id}, group_id, 1, ${date}::date, ${copied} FROM expenses WHERE id = ${frame.id}
  `)
  // The frame is live, so its rows' currency and liveness are the copy's too (expense_state_fk).
  await tx.execute(sql`INSERT INTO expense_payers (expense_id, group_id, participant_id, amount, weight, currency, live)
    SELECT ${id}, group_id, participant_id, amount, weight, currency, live FROM expense_payers WHERE expense_id = ${frame.id}`)
  await tx.execute(sql`INSERT INTO expense_shares (expense_id, group_id, participant_id, amount, weight, currency, live)
    SELECT ${id}, group_id, participant_id, amount, weight, currency, live FROM expense_shares WHERE expense_id = ${frame.id}`)
  // Receipt pointers are copied as new rows; the frame keeps its own (P-RECUR-16).
  const documents = frame.documents ?? []
  if (documents.length) await tx.insert(expenseDocuments).values(documentRows({ expenseId: id, documents, keep: new Set() }))
  await tx.update(recurringLinks).set({ nextExpenseCreatedAt: new Date() }).where(eq(recurringLinks.id, link.id))
  const due = nextDue({ from: date, rule: frame.recurrence, anchorDay: link.anchor_day })
  if (due) await tx.insert(recurringLinks).values({ id: randomId(), groupId: link.group_id, currentFrameExpenseId: id, ...due })
  const [stored] = await loadExpenses(tx, { ids: [id], parts: { documents: true } })
  const [group] = await tx.select().from(groups).where(eq(groups.id, link.group_id))
  if (!stored || !group) throw new Error(`Recurring occurrence ${id} was not stored`)
  const people = await tx.execute<{ id: string; name: string }>(displayNames(sql`${link.group_id}`)).then((r) => r.rows)
  // Without a user it shows as the system actor (P-RECUR-17).
  await recordExpenseEvent(tx, {
    type: 'create_expense',
    expense: stored,
    revision: 1,
    principal: data.principal,
    snapshot: { group, names: new Map(people.map((p) => [p.id, p.name])) },
  })
  return id
}

/** The scheduled job's bound per run; the next run continues where this one stopped. */
const MAX_OCCURRENCES_PER_RUN = 50
/** Hard cap on loop iterations (including skipped failures and stale links) so one run always terminates promptly. */
const MAX_STEPS_PER_RUN = MAX_OCCURRENCES_PER_RUN * 4

/**
 * Creates due occurrences one by one, each opening the next link, so missed
 * periods are caught up (P-RECUR-09). `step` runs one occurrence in a
 * transaction. With `onError`, a link that fails is reported, skipped for
 * the rest of the run, and the run goes on with the other links (P-RECUR-24);
 * without it, the first failure fails the call.
 */
async function createDue(data: {
  today: string
  groupId?: string
  principal: Principal | null
  step: <A>(begin: () => (tx: Db) => Promise<A>) => Promise<A>
  onError?: (error: unknown, linkId: string) => void
}): Promise<string[]> {
  const created: string[] = []
  const skip = new Set<string>()
  for (let steps = 0; created.length < MAX_OCCURRENCES_PER_RUN && steps < MAX_STEPS_PER_RUN; steps++) {
    const attempt: { linkId: string | null } = { linkId: null }
    let step: { done: true } | { done: false; id: string | null }
    try {
      step = await data.step(() => {
        // A retry can fail before it selects a link. Only skip one it actually selected.
        attempt.linkId = null
        return async (tx) => {
          const link = await nextDueLink(tx, { today: data.today, groupId: data.groupId, skip })
          if (!link) return { done: true as const }
          attempt.linkId = link.id
          return { done: false as const, id: await materialize(tx, { link, principal: data.principal }) }
        }
      })
    } catch (error) {
      if (!data.onError || attempt.linkId === null) throw error
      data.onError(error, attempt.linkId)
      skip.add(attempt.linkId)
      continue
    }
    if (step.done) break
    if (step.id) created.push(step.id)
  }
  return created
}

/**
 * The hourly job: every due occurrence, each in its own SERIALIZABLE
 * transaction; `groupId` limits it to one group. A failing link goes to
 * `onError` and is skipped; the next run tries it again.
 */
export const materializeDue = (db: Db, data: { today: string; groupId?: string; onError: (error: unknown, linkId: string) => void }) =>
  createDue({ ...data, principal: null, step: (begin) => serializableAttempts(db, begin) })

/**
 * A member's explicit request to create the due occurrences of one group
 * (P-RECUR-12), in the caller's write transaction, so they commit together.
 */
export async function processGroup(tx: Db, data: { principal: Principal; groupId: string; today: string }) {
  const { groupId } = await requireMember(tx, data)
  return { createdExpenseIds: await createDue({ today: data.today, groupId, principal: data.principal, step: (begin) => begin()(tx) }) }
}

/** Active series in a group: expenses with an open link, largest first (P-RECUR-25). */
export async function listRecurring(db: Db, data: { principal: Principal; groupId: string }) {
  const { groupId } = await requireMember(db, data)
  const rows = await db.execute<{ id: string }>(sql`
    SELECT e.id
    FROM recurring_links l JOIN expenses e ON e.id = l.current_frame_expense_id
    WHERE l.group_id = ${groupId} AND l.next_expense_created_at IS NULL AND e.deleted_at IS NULL
    ORDER BY e.amount DESC, e.id
  `)
  const expenses = await loadExpenses(db, { ids: rows.rows.map((r) => r.id) })
  return expenses.flatMap((expense) => {
    const link = openLink(expense)
    return link && isActiveSeries(expense) ? [{ expense, nextDate: link.nextExpenseDate }] : []
  })
}
