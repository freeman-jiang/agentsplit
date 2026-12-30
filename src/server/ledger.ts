// Ledger reads and writes. Every function checks group access itself, so the
// RPC handlers and the MCP tools cannot skip it. Writes take a transaction.
import { and, eq, notInArray, sql, type SQL } from 'drizzle-orm'
import { expenseDocuments, expensePayers, expenses, expenseShares } from '../../db/schema/app'
import { Conflict, Invalid, NotFound } from '../shared/api'
import type { CurrencyCode } from '../shared/currencies'
import { UNKNOWN_CATEGORY, validateExpense, type ExpenseDraft, type ResolvedExpense } from '../shared/expense-rules'
import { fieldProblemsText } from '../shared/errors'
import { randomId } from '../shared/ids'
import { compareIds } from '../shared/ids'
import { weightText } from '../shared/split'
import { formatMinor, type Minor } from '../shared/minor'
import type { Role } from '../shared/vocabulary'
import { memberCte, myMemberships, requireActive, type Membership, type Principal } from './core/access'
import { recordExpenseEvent, type SnapshotGroup } from './activity'
import type { Db } from './core/db'
import { documentRows, EXPENSE_FIELDS, EXPENSE_ORDERS, expenseColumns, filterConditions, loadExpenses, toExpense, type ExpenseField, type ExpenseFilter, type ExpenseParts, type ExpenseRow, type OrderedRow, type ReadExpense, type StoredDocument } from './expense-read'
import { idempotent, storedRequestJson, type StoredRequest } from './idempotency'
import { participantsJson } from './people'
import { deletedForGood } from './receipt-quota'
import { assertPrivateWrite, privateContextOf, type PrivateContext } from './private-context'
import { syncRecurrence, type LinkState } from './recurring'
import { textList } from './sql'

// ---------- reads ----------

export async function listGroups(db: Db, principal: Principal) {
  const result = await db.execute<{ id: string; slug: string | null; name: string; default_currency: CurrencyCode; role: Role; participant_id: string | null }>(sql`
    SELECT g.id, g.slug, g.name, g.default_currency, m.role, m.participant_id
    FROM ${myMemberships(principal.userId)} m JOIN groups g ON g.id = m.group_id
    WHERE g.kind = 'named'
    ORDER BY g.name, g.id`)
  return result.rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, defaultCurrency: r.default_currency, role: r.role, participantId: r.participant_id }))
}

type GroupRow = {
  id: string
  context_expense_id: string | null
  slug: string | null
  name: string
  default_currency: CurrencyCode
  information: string
  revision: number
  role: Role
  participant_id: string | null
  active: boolean
  participants: { id: string; name: string; deletedAt: string | null }[]
}

/**
 * A group with its participants, in one statement that also checks the
 * caller's membership, so the request makes one round trip.
 */
export async function getGroup(db: Db, data: { principal: Principal; groupId: string }) {
  const result = await db.execute<GroupRow>(sql`
    WITH ${memberCte(data)}
    SELECT g.id, g.slug, g.name, g.default_currency, g.information, g.revision, g.role, g.participant_id, g.active,
      (SELECT pc.expense_id FROM private_contexts pc WHERE pc.group_id = g.id) AS context_expense_id,
      ${participantsJson(sql`g.id`)} AS participants
    FROM g
  `)
  const g = requireActive(result.rows[0])
  return {
    id: g.id,
    contextExpenseId: g.context_expense_id,
    slug: g.slug,
    name: g.name,
    defaultCurrency: g.default_currency,
    role: g.role,
    participantId: g.participant_id,
    information: g.information,
    revision: g.revision,
    participants: g.participants,
  }
}

type Cursor = { readonly k: string; readonly c: string; readonly i: string }
// btoa takes bytes. Escape only the code units it cannot encode, so old and new cursors use the same JSON reader.
const encodeCursor = (c: Cursor) => btoa(JSON.stringify(c).replace(/[\u0100-\uffff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`))
/** The keys of a cursor that encodeCursor wrote for `order`. */
const decodeCursor = (data: { text: string; order: (typeof EXPENSE_ORDERS)[keyof typeof EXPENSE_ORDERS] }) => {
  try {
    const value = JSON.parse(atob(data.text)) as Cursor
    if (typeof value.k === 'string' && typeof value.c === 'string' && typeof value.i === 'string' && value.i !== '') {
      const keys = { a: value.k, b: value.c, id: value.i }
      // PostgreSQL has no year 0 and no NUL.
      const storable = !keys.a.startsWith('0000') && !keys.b.startsWith('0000') && !keys.id.includes('\0')
      if (storable && data.order.valid(keys)) return keys
    }
  } catch {
    // Bad Base64 or JSON gets the same cursor error as invalid keys.
  }
  throw new Invalid({ message: 'Use the previous page’s nextCursor or null for the first page.', field: 'cursor' })
}

export async function listExpenses(
  db: Db,
  data: {
    principal: Principal
    groupId: string
    filter: ExpenseFilter
    cursor: string | null
    /** Rows to skip after the cursor. MCP's list_expenses pages by offset, as the current app did, or by the cursor. */
    offset?: number
    limit: number
    parts?: ExpenseParts
  },
) {
  const f = data.filter
  const { limit } = data
  const where: SQL[] = [sql`g.active AND e.group_id = g.id`, sql`e.deleted_at IS NULL`, ...filterConditions(f)]
  const order = EXPENSE_ORDERS[f.sort ?? 'date']
  if (data.cursor !== null) where.push(order.after(decodeCursor({ text: data.cursor, order })))
  // Select the page before looking up names, shares and attribution. An empty page still returns the membership.
  type Row = { active: boolean } & ((ExpenseRow & OrderedRow) | { id: null })
  const result = await db.execute<Row>(sql`
    WITH ${memberCte(data)}
    SELECT g.active, ${expenseColumns(data.parts)}, ${order.keys}
    FROM g LEFT JOIN LATERAL (
      SELECT e.* FROM expenses e
      WHERE ${sql.join(where, sql` AND `)}
      ORDER BY ${order.by}
      LIMIT ${limit + 1} OFFSET ${data.offset ?? 0}
    ) e ON true
    ORDER BY ${order.by}
  `)
  requireActive(result.rows[0])
  const rows = result.rows.filter((row) => row.id !== null)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    expenses: page.map(toExpense),
    nextCursor: rows.length > limit && last ? encodeCursor({ k: last.key_a, c: last.key_b, i: last.id }) : null,
  }
}

export async function getExpense(db: Db, data: { principal: Principal; groupId: string; expenseId: string; parts?: ExpenseParts }) {
  type Row = { active: boolean } & (ExpenseRow | { id: null })
  const result = await db.execute<Row>(sql`
    WITH ${memberCte(data)}
    SELECT g.active, ${expenseColumns(data.parts)}
    FROM g LEFT JOIN expenses e ON g.active AND e.group_id = g.id AND e.id = ${data.expenseId} AND e.deleted_at IS NULL
  `)
  const row = requireActive(result.rows[0])
  if (row.id === null) throw new NotFound({ entity: 'expense', id: data.expenseId })
  return toExpense(row)
}

// ---------- writes ----------

type ExpenseCheckInput = { people: WriteContext['people']; draft: ExpenseDraft; saved: ReadExpense | null }

function resolve(data: ExpenseCheckInput): ResolvedExpense {
  const participantIds = new Set(allowedPeople(data).map((p) => p.id))
  const result = validateExpense({ draft: data.draft, participantIds, savedExpenseDate: data.saved?.expenseDate ?? null })
  if (!result.ok) {
    const [first] = result.issues
    throw new Invalid({ message: fieldProblemsText(result.issues), ...(first ? { field: first.field } : {}) })
  }
  return result.value
}

/**
 * The people an expense write may name: everyone who is not deleted, and a
 * deleted person only in a payment, which settles their balance, or in an
 * expense whose saved version (`saved`) already names them. A draft that
 * names any other deleted person is refused with their name.
 */
function allowedPeople(data: ExpenseCheckInput): WriteContext['people'] {
  if (data.draft.kind === 'payment') return data.people
  const kept = new Set([...(data.saved?.payers ?? []), ...(data.saved?.shares ?? [])].map((p) => p.participantId))
  const named = new Set([...data.draft.payers, ...data.draft.shares].map((p) => p.participantId))
  const refused = data.people.find((p) => p.deletedAt !== null && named.has(p.id) && !kept.has(p.id))
  if (refused) throw new Invalid({ message: `${refused.name} was deleted from this group, so an expense cannot add them.`, field: 'shares' })
  return data.people.filter((p) => p.deletedAt === null || kept.has(p.id))
}

// ---------- write context ----------

/**
 * Everything an expense write reads before it changes anything, read in one
 * statement at the start of the transaction, so no row is read twice and the
 * write makes fewer round trips.
 */
type WriteContext = {
  readonly op: 'create' | 'change'
  readonly expenseId: string | null
  readonly idempotencyKey: string | null
  readonly membership: Membership
  readonly group: SnapshotGroup
  /** Every person of the group, deleted people included: the snapshot names them all, and allowedPeople picks who a write may name. */
  readonly people: readonly { readonly id: string; readonly name: string; readonly deletedAt: string | null }[]
  readonly categories: ReadonlySet<number>
  readonly privateContext: PrivateContext | null
  readonly previous: StoredRequest | null
  /** create: the expense with this ID in any group. A create must not reuse it. */
  readonly existing: { readonly groupId: string; readonly revision: number } | null
  /** change: the expense in this group, locked for the write, with its receipts. */
  readonly expense: ReadExpense | null
  /** change: the expense's recurring link. */
  readonly link: LinkState | null
}

type ContextRow = {
  group_id: string
  slug: string | null
  name: string
  default_currency: string
  role: Role
  participant_id: string | null
  active: boolean
  people: { id: string; name: string; deletedAt: string | null }[]
  categories: number[]
  private_context: PrivateContext | null
  previous: StoredRequest | null
  existing: { groupId: string; revision: number } | null
  expense: ExpenseRow | null
  link: LinkState | null
}

/**
 * Reads the write context and checks membership, as requireMember does. For a
 * change (update or delete), the expense row is locked FOR UPDATE, as the
 * revision check did before. A caller without an idempotency key passes null.
 */
async function loadWriteContext(
  tx: Db,
  data: { principal: Principal; groupId: string; expenseId: string | null; op: 'create' | 'change'; idempotencyKey: string | null },
): Promise<WriteContext> {
  const change = data.op === 'change'
  const none = sql`NULL::json`
  const result = await tx.execute<ContextRow>(sql`
    WITH ${memberCte(data)}${change ? sql`, locked AS (SELECT e.id FROM expenses e WHERE e.id = ${data.expenseId} AND e.group_id = (SELECT id FROM g) FOR UPDATE)` : sql``}
    SELECT g.id AS group_id, g.slug, g.name, g.default_currency, g.role, g.participant_id, g.active,
      ${participantsJson(sql`g.id`)} AS people,
      coalesce((SELECT json_agg(c.id) FROM categories c), '[]') AS categories,
      ${privateContextOf(sql`g.id`)} AS private_context,
      ${data.idempotencyKey === null ? none : storedRequestJson({ principal: data.principal, key: data.idempotencyKey })} AS previous,
      ${change || data.expenseId === null ? none : sql`(SELECT json_build_object('groupId', x.group_id, 'revision', x.revision) FROM expenses x WHERE x.id = ${data.expenseId})`} AS existing,
      ${
        change
          ? sql`(SELECT row_to_json(r) FROM (SELECT ${expenseColumns({ documents: true })} FROM expenses e WHERE e.id = (SELECT id FROM locked)) r)`
          : none
      } AS expense,
      ${
        change
          ? sql`(SELECT json_build_object('id', l.id, 'actedOn', l.next_expense_created_at IS NOT NULL) FROM recurring_links l
              WHERE l.current_frame_expense_id = (SELECT id FROM locked))`
          : none
      } AS link
    FROM g
  `)
  const row = requireActive(result.rows[0])
  return {
    op: data.op,
    expenseId: data.expenseId,
    idempotencyKey: data.idempotencyKey,
    membership: { groupId: row.group_id, role: row.role, participantId: row.participant_id },
    group: { id: row.group_id, name: row.name, slug: row.slug, defaultCurrency: row.default_currency },
    people: row.people,
    categories: new Set(row.categories),
    privateContext: row.private_context,
    previous: row.previous,
    existing: row.existing,
    expense: row.expense ? toExpense(row.expense) : null,
    link: row.link,
  }
}

/** The expense as written, with its receipts, for the activity snapshot and the result. */
async function storedExpense(tx: Db, expenseId: string) {
  const [expense] = await loadExpenses(tx, { ids: [expenseId], parts: { documents: true } })
  if (!expense) throw new NotFound({ entity: 'expense', id: expenseId })
  return expense
}

const record = (tx: Db, data: { context: WriteContext; principal: Principal; type: 'create_expense' | 'update_expense'; expense: ReadExpense; revision: number }) =>
  recordExpenseEvent(tx, {
    type: data.type,
    expense: data.expense,
    revision: data.revision,
    principal: data.principal,
    snapshot: { group: data.context.group, names: new Map(data.context.people.map((p) => [p.id, p.name])) },
  })

/**
 * Replaces an expense's receipts. Every URL must be a receipt uploaded to this
 * group, as in the current app, and not deleted for good; a document keeps its
 * ID only if it already belongs to this expense, so a client cannot collide
 * with another expense's row. `saved` is the expense's receipts before the write.
 */
async function writeDocuments(tx: Db, data: { groupId: string; expenseId: string; documents: readonly StoredDocument[]; saved: readonly StoredDocument[] }) {
  const urls = [...new Set(data.documents.map((d) => d.url))]
  if (urls.length) {
    const registered = await tx.execute<{ url: string; deleted: boolean }>(
      sql`SELECT url, ${deletedForGood(sql`receipts`)} AS deleted
        FROM receipts WHERE group_id = ${data.groupId} AND url IN (${textList(urls)})`,
    )
    if (registered.rows.length !== urls.length) throw new Invalid({ message: 'Attach only receipts uploaded to this group', field: 'documents' })
    if (registered.rows.some((r) => r.deleted)) throw new Invalid({ message: 'A receipt in this list was deleted. Remove it and save again.', field: 'documents' })
  }
  await replaceDocuments(tx, data)
}

async function replaceDocuments(tx: Db, data: { expenseId: string; documents: readonly StoredDocument[]; saved: readonly StoredDocument[] }) {
  if (data.saved.length) await tx.delete(expenseDocuments).where(eq(expenseDocuments.expenseId, data.expenseId))
  if (data.documents.length) await tx.insert(expenseDocuments).values(documentRows({ ...data, keep: new Set(data.saved.map((d) => d.id)) }))
}

function requireCategory(context: WriteContext, categoryId: number) {
  if (!context.categories.has(categoryId)) throw new Invalid({ message: fieldProblemsText([{ field: 'categoryId', message: UNKNOWN_CATEGORY }]), field: 'categoryId' })
}

/**
 * Writes the expense row (`row`, its INSERT or UPDATE) with its payers and
 * shares in one statement. Parts of people who left the expense are deleted;
 * the others are inserted, or updated in place when they changed. Each sub-statement changes
 * different rows, and deferred triggers check the sums at commit.
 */
async function writeExpense(tx: Db, data: { expenseId: string; groupId: string; expense: ResolvedExpense; row: SQL }) {
  const parts = (table: typeof expensePayers, rows: readonly { participantId: string; amount: Minor; weight: string }[]) => ({
    stale: tx
      .delete(table)
      .where(and(eq(table.expenseId, data.expenseId), notInArray(table.participantId, rows.map((r) => r.participantId))))
      .getSQL(),
    upsert: tx
      .insert(table)
      // A write leaves the expense live in its new currency; expense_state_fk refuses any other copy.
      .values(rows.map((r) => ({ expenseId: data.expenseId, groupId: data.groupId, currency: data.expense.currency, live: true, ...r })))
      .onConflictDoUpdate({
        target: [table.expenseId, table.participantId],
        set: { amount: sql`excluded.amount`, weight: sql`excluded.weight`, currency: sql`excluded.currency` },
        setWhere: sql`(excluded.amount, excluded.weight, excluded.currency) IS DISTINCT FROM (${table.amount}, ${table.weight}, ${table.currency})`,
      })
      .getSQL(),
  })
  const payers = parts(expensePayers, data.expense.payers.map((p) => ({ participantId: p.participantId, amount: p.amount, weight: '1' })))
  const shares = parts(expenseShares, data.expense.shares.map((s) => ({ participantId: s.participantId, amount: s.amount, weight: s.weight })))
  await tx.execute(sql`WITH expense_row AS (${data.row}),
    stale_payers AS (${payers.stale}),
    stale_shares AS (${shares.stale}),
    new_payers AS (${payers.upsert})
    ${shares.upsert}`)
}

const columns = (e: ResolvedExpense) =>
  ({
    kind: e.kind,
    title: e.title,
    vendor: e.vendor,
    notes: e.notes,
    categoryId: e.categoryId,
    expenseDate: e.expenseDate,
    currency: e.currency,
    amount: e.amount,
    splitMode: e.splitMode,
    recurrence: e.recurrence,
  }) satisfies Record<ExpenseField, unknown>

/** True when an update would store exactly what is saved. */
function unchanged(data: { before: ReadExpense; after: ResolvedExpense; documentsBefore: readonly StoredDocument[]; documentsAfter: readonly StoredDocument[] | undefined }) {
  const { before, after } = data
  const money = (amount: Minor) => formatMinor({ amount, currency: after.currency })
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  const byId = <T extends { participantId: string }>(list: readonly T[]) => [...list].sort((a, b) => compareIds(a.participantId, b.participantId))
  const docs = (list: readonly StoredDocument[]) => list.map((d) => [d.url, d.width, d.height]).sort()
  return (
    same(
      EXPENSE_FIELDS.map((field) => before[field]),
      EXPENSE_FIELDS.map((field) => (field === 'amount' ? money(after.amount) : after[field])),
    ) &&
    same(
      byId(before.payers.map((p) => ({ participantId: p.participantId, amount: p.amount }))),
      byId(after.payers.map((p) => ({ participantId: p.participantId, amount: money(p.amount) }))),
    ) &&
    same(
      byId(before.shares.map((s) => ({ participantId: s.participantId, amount: s.amount, weight: s.weight }))),
      byId(after.shares.map((s) => ({ participantId: s.participantId, amount: money(s.amount), weight: s.weight }))),
    ) &&
    (data.documentsAfter === undefined || same(docs(data.documentsBefore), docs(data.documentsAfter)))
  )
}

export async function createExpense(
  tx: Db,
  data: {
    principal: Principal
    groupId: string
    /** null lets the server mint the ID inside the idempotent write, so retries without a caller-chosen ID replay cleanly. */
    expenseId: string | null
    /** null for a caller that never retries with the same key. */
    idempotencyKey: string | null
    expense: ExpenseDraft
    documents?: readonly StoredDocument[]
    onCreate?: OnCreate
  },
): Promise<CreatedExpense> {
  const context = await loadWriteContext(tx, { principal: data.principal, groupId: data.groupId, expenseId: data.expenseId, op: 'create', idempotencyKey: data.idempotencyKey })
  const { groupId } = context.membership
  const documents = data.documents ?? []
  return save(tx, {
    context,
    principal: data.principal,
    request: { op: 'create', groupId, expenseId: data.expenseId, expense: data.expense, documents },
    ...(data.onCreate ? { onCreate: data.onCreate } : {}),
  })
}

/** The expense to change: NotFound when it is missing or deleted, Conflict on a stale revision. */
function currentExpense(context: WriteContext, expectedRevision: number) {
  const { expense } = context
  const id = context.expenseId ?? ''
  if (!expense || expense.deleted) throw new NotFound({ entity: 'expense', id })
  if (expense.revision !== expectedRevision) throw new Conflict({ entity: 'expense', id, currentRevision: expense.revision })
  return expense
}

const documentsOf = (expense: ReadExpense): readonly StoredDocument[] => expense.documents ?? []

async function ensureBaseline(tx: Db, data: { context: WriteContext; principal: Principal }) {
  const { expense } = data.context
  // Expenses that predate history get a baseline snapshot before their first edit.
  if (expense && expense.revision === 0) await record(tx, { context: data.context, principal: data.principal, type: 'update_expense', expense, revision: 0 })
}

type UpdateInput = {
  principal: Principal
  expenseId: string
  expectedRevision: number
  /** null for a caller that never retries with the same key. */
  idempotencyKey: string | null
  expense: ExpenseDraft
  /** The full list of receipts; undefined keeps the saved ones. */
  documents: readonly StoredDocument[] | undefined
}

export async function updateExpense(
  tx: Db,
  data: Omit<UpdateInput, 'documents'> & {
    groupId: string
    /** The full list of receipts; omitted keeps the saved ones. */
    documents?: readonly StoredDocument[]
  },
): Promise<ReadExpense> {
  const context = await loadWriteContext(tx, { ...data, op: 'change' })
  return update(tx, { ...data, documents: data.documents, context })
}

/** A full edit and a patch both use the same update request. */
function update(tx: Db, data: Omit<UpdateInput, 'idempotencyKey'> & { context: WriteContext }): Promise<ReadExpense> {
  const { context } = data
  const { groupId } = context.membership
  return save(tx, {
    context,
    principal: data.principal,
    request: { op: 'update', groupId, expenseId: data.expenseId, expectedRevision: data.expectedRevision, expense: data.expense, documents: data.documents ?? null },
  })
}

/** What a create's `onCreate` found out, stored with the expense, so that a replay says it again. Never a secret. */
type CreateNotes = { readonly uploadError: string | null; readonly uploadRequestHash: string | null }
/** Runs once inside the idempotent write, after the expense is stored, and never on an idempotent replay. */
type OnCreate = (expense: ReadExpense) => Promise<CreateNotes>
type CreatedExpense = ReadExpense & Partial<CreateNotes>

// These are also the hashed requests. Keep their field order and omitted-receipt semantics.
type Save =
  | { op: 'create'; groupId: string; expenseId: string | null; expense: ExpenseDraft; documents: readonly StoredDocument[] }
  | { op: 'update'; groupId: string; expenseId: string; expectedRevision: number; expense: ExpenseDraft; documents: readonly StoredDocument[] | null }
type Remove = { op: 'delete'; groupId: string; expenseId: string; expectedRevision: number }
type SaveEvent = Save & { expenseId: string }
type SavePlan =
  | { kind: 'unchanged'; before: ReadExpense }
  | { kind: 'create_expense'; before: null; expenseId: string; expense: ResolvedExpense; revision: 1 }
  | { kind: 'update_expense'; before: ReadExpense; expenseId: string; expense: ResolvedExpense; revision: number; moneyChanged: boolean }
type DeletePlan = { kind: 'delete_expense'; before: ReadExpense; revision: number }

/** Decide from the locked snapshot after access and replay checks, before any writes. */
function planExpense(context: WriteContext, event: SaveEvent): SavePlan
function planExpense(context: WriteContext, event: Remove): DeletePlan
function planExpense(context: WriteContext, event: SaveEvent | Remove): SavePlan | DeletePlan {
  const { existing, privateContext, people } = context
  // Another group's expense does not reveal its revision.
  if (event.op === 'create' && existing && context.expenseId !== null)
    throw new Conflict({ entity: 'expense', id: event.expenseId, currentRevision: existing.groupId === event.groupId ? existing.revision : 0 })
  if (event.op === 'delete') {
    const before = currentExpense(context, event.expectedRevision)
    assertPrivateWrite(privateContext, { expenseId: event.expenseId, op: event.op })
    return { kind: 'delete_expense', before, revision: before.revision + 1 }
  }
  const { expenseId } = event
  const before = event.op === 'create' ? null : currentExpense(context, event.expectedRevision)
  assertPrivateWrite(privateContext, { expenseId, op: event.op, draft: event.expense })
  const expense = resolve({ people, draft: event.expense, saved: before })
  requireCategory(context, expense.categoryId)
  if (!before) return { kind: 'create_expense', before, expenseId, expense, revision: 1 }
  if (unchanged({ before, after: expense, documentsBefore: documentsOf(before), documentsAfter: event.documents ?? undefined }))
    return { kind: 'unchanged', before }
  // A new amount or currency drops a legacy conversion (P-EXP-135).
  const moneyChanged = before.currency !== expense.currency || before.amount !== formatMinor({ amount: expense.amount, currency: expense.currency })
  return { kind: 'update_expense', before, expenseId, expense, revision: before.revision + 1, moneyChanged }
}

async function save(
  tx: Db,
  data: { context: WriteContext; principal: Principal; request: Save; onCreate?: OnCreate },
): Promise<CreatedExpense> {
  const { context, principal, request } = data
  const { groupId, documents } = request
  return idempotent(tx, { principal, key: context.idempotencyKey, request, previous: context.previous }, async () => {
    // Hash the caller's original request. Only a fresh create can need a new ID.
    const event = request.op === 'create' ? { ...request, expenseId: request.expenseId ?? randomId() } : request
    const plan = planExpense(context, event)
    if (plan.kind === 'unchanged') return plan.before
    const { before, expenseId, expense, revision } = plan
    if (before) await ensureBaseline(tx, { context, principal })
    const row = plan.kind === 'create_expense'
      ? tx.insert(expenses).values({ id: expenseId, groupId, revision, ...columns(expense) })
      : tx.update(expenses)
          .set({ ...columns(expense), revision, ...(plan.moneyChanged ? { originalAmount: null, originalCurrency: null, conversionRate: null } : {}) })
          .where(eq(expenses.id, expenseId))
    await writeExpense(tx, { expenseId, groupId, expense, row: row.getSQL() })
    if (documents && (before || documents.length)) await writeDocuments(tx, { groupId, expenseId, documents, saved: before ? documentsOf(before) : [] })
    await syncRecurrence(tx, { groupId, expenseId, link: context.link, event: { kind: 'save', previous: before, current: expense } })
    const stored = await storedExpense(tx, expenseId)
    // The snapshot read precedes the event that names this revision's author.
    const by = await record(tx, { context, principal, type: plan.kind, expense: stored, revision })
    const result = revision === 1 ? { ...stored, addedBy: by } : { ...stored, editedBy: by }
    return plan.kind === 'create_expense' && data.onCreate ? { ...result, ...(await data.onCreate(result)) } : result
  })
}

/**
 * An edit of some fields: each one given replaces the saved value, and the
 * others keep theirs. `payers` is every payer with an amount, or `{ sole }`,
 * one payer of the whole (new) amount. `documents` is the full list of receipts.
 */
export type ExpensePatch = { readonly [K in Exclude<keyof ExpenseDraft, 'payers'>]?: ExpenseDraft[K] } & {
  readonly payers?: ExpenseDraft['payers'] | { readonly sole: string }
  readonly documents?: readonly StoredDocument[]
}

/** The saved expense with a patch applied, as one full draft that is validated again. */
function patched(current: ReadExpense, patch: ExpensePatch): ExpenseDraft {
  const currency = patch.currency ?? current.currency
  const amount = patch.amount ?? current.amount
  const moneyChanged = patch.amount !== undefined || patch.currency !== undefined
  const [only, ...others] = current.payers
  let payers: ExpenseDraft['payers']
  if (patch.payers !== undefined) payers = 'sole' in patch.payers ? [{ participantId: patch.payers.sole, amount }] : patch.payers
  else if (only && others.length === 0) payers = [{ participantId: only.participantId, amount }]
  else if (!moneyChanged) payers = current.payers
  else throw new Invalid({ message: 'This expense has several payers. Send payers with each payer’s new amount.' })
  return {
    kind: patch.kind ?? current.kind,
    title: patch.title ?? current.title,
    vendor: patch.vendor === undefined ? current.vendor : patch.vendor,
    notes: patch.notes ?? current.notes,
    categoryId: patch.categoryId ?? current.categoryId,
    expenseDate: patch.expenseDate ?? current.expenseDate,
    currency,
    amount,
    payers,
    splitMode: patch.splitMode ?? current.splitMode,
    shares: patch.shares ?? current.shares.map((s) => ({ participantId: s.participantId, weight: weightText({ splitMode: current.splitMode, currency: current.currency, weight: s.weight }) })),
    recurrence: patch.recurrence ?? current.recurrence,
  }
}

/**
 * Edits some fields of an expense (MCP update_expense). `attach` runs after
 * the revision check and before the write, and returns receipts to add: they
 * join `documents`, or the saved receipts when the patch has none. A patch
 * that changes nothing and attaches nothing adds no revision, as in the
 * current app. Each call is new, so it takes no idempotency key.
 */
export async function patchExpense(
  tx: Db,
  data: {
    principal: Principal
    groupId: string
    expenseId: string
    expectedRevision: number
    patch: ExpensePatch
    attach?: (expense: ReadExpense) => Promise<readonly StoredDocument[]>
  },
): Promise<ReadExpense> {
  const context = await loadWriteContext(tx, { principal: data.principal, groupId: data.groupId, expenseId: data.expenseId, op: 'change', idempotencyKey: null })
  // A stale revision conflicts before anything is attached, so a failed call changes nothing.
  const current = currentExpense(context, data.expectedRevision)
  const attached = data.attach ? await data.attach(current) : []
  const { documents: listed, ...fields } = data.patch
  if (Object.keys(fields).length === 0 && listed === undefined && attached.length === 0) return current
  return update(tx, {
    principal: data.principal,
    expenseId: data.expenseId,
    expectedRevision: data.expectedRevision,
    expense: patched(current, fields),
    documents: attached.length ? [...(listed ?? documentsOf(current)), ...attached] : listed,
    context,
  })
}

/**
 * Removes receipts from a live expense as one audited revision that changes
 * nothing else: the amounts, payers and splits stay exactly as stored. Used
 * when a receipt is deleted for good (src/server/storage.ts). Returns false
 * when the expense is deleted or has none of the receipts, and writes nothing then.
 */
export async function removeDocuments(tx: Db, data: { principal: Principal; groupId: string; expenseId: string; urls: ReadonlySet<string> }): Promise<boolean> {
  const context = await loadWriteContext(tx, { principal: data.principal, groupId: data.groupId, expenseId: data.expenseId, op: 'change', idempotencyKey: null })
  const current = context.expense
  if (!current || current.deleted) return false
  const saved = documentsOf(current)
  const documents = saved.filter((d) => !data.urls.has(d.url))
  if (documents.length === saved.length) return false
  const revision = current.revision + 1
  await ensureBaseline(tx, { context, principal: data.principal })
  await tx.update(expenses).set({ revision }).where(eq(expenses.id, data.expenseId))
  await replaceDocuments(tx, { expenseId: data.expenseId, documents, saved })
  const stored = await storedExpense(tx, data.expenseId)
  await record(tx, { context, principal: data.principal, type: 'update_expense', expense: stored, revision })
  return true
}

export async function deleteExpense(
  tx: Db,
  data: {
    principal: Principal
    groupId: string
    expenseId: string
    expectedRevision: number
    /** null for a caller that never retries with the same key. */
    idempotencyKey: string | null
  },
): Promise<{ revision: number }> {
  const context = await loadWriteContext(tx, { principal: data.principal, groupId: data.groupId, expenseId: data.expenseId, op: 'change', idempotencyKey: data.idempotencyKey })
  const { groupId } = context.membership
  const request: Remove = { op: 'delete', groupId, expenseId: data.expenseId, expectedRevision: data.expectedRevision }
  return idempotent(tx, { principal: data.principal, key: data.idempotencyKey, request, previous: context.previous }, async () => {
    const { kind, before, revision } = planExpense(context, request)
    await ensureBaseline(tx, { context, principal: data.principal })
    await tx.update(expenses).set({ deletedAt: new Date(), revision }).where(eq(expenses.id, data.expenseId))
    await syncRecurrence(tx, { groupId, expenseId: data.expenseId, link: context.link, event: { kind: 'delete' } })
    await recordExpenseEvent(tx, { type: kind, expense: before, revision, principal: data.principal, snapshot: null })
    return { revision }
  })
}
