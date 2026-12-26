// CSV and JSON exports of a group's live expenses (and, in JSON, its history).
// Formats follow the current app (src/lib/export-csv.ts, src/lib/export-json.ts)
// with the docs/history/v2/DECISIONS.md changes: no user IDs, connection IDs or email
// addresses (P-EXPORT-14), rows in a defined order (P-EXPORT-29), and the group
// name in both file names (P-EXPORT-15).
import { sql, type SQL } from 'drizzle-orm'
import { DELETED_PERSON } from '../shared/account'
import { Invalid } from '../shared/api'
import { CURRENCIES, type CurrencyCode } from '../shared/currencies'
import { legacyDateTime, todayUtc } from '../shared/dates'
import { megabytes } from '../shared/limits'
import type { FileExportFormat } from '../shared/paths'
import { formatMinor, minor, minorOf } from '../shared/minor'
import { renameStoredPeople } from '../shared/snapshots'
import { mainPayer, weightText } from '../shared/split'
import { RECURRENCE_NAMES, SPLIT_MODE_LABELS, SPLIT_MODE_NAMES, type ActivityType } from '../shared/vocabulary'
import { memberCte, requireActive, type Principal } from './core/access'
import { activitySource, activityText, actorDeleted, recordedActorName, savedTitle } from './activity'
import type { Db } from './core/db'
import { EXPORT_BATCH, EXPORT_MAX_BYTES } from './download-limits'
import { expenseColumns, toExpense, type ExpenseRow } from './expense-read'
import { deletedParticipantsJson, participantsJson } from './people'
import { iso, isoMicro } from './sql'

type ActivityRow = {
  seq: string
  id: string
  time: string
  type: ActivityType
  participantId: string | null
  expenseId: string | null
  data: string | null
  saved: { title: string; vendor: string | null } | null
  expenseRevision: number | null
  snapshot: unknown
  source: string
  actorName: string | null
  actorDeleted: boolean
}
type Header = {
  active: boolean | null
  id: string
  name: string
  slug: string | null
  information: string
  default_currency: CurrencyCode
  participants: { id: string; name: string; deletedAt: string | null }[]
  /** The participants bound to a deleted account, whom the stored snapshots rename. */
  deleted_people: string[]
}
type PagedExpenseRow = ExpenseRow & { cursor_date: string; cursor_created: string }

export type ExportOptions = {
  readonly principal: Principal
  readonly groupId: string
  readonly maxBytes?: number
  readonly batchSize?: number
}

/** Keep the header, every expense page and the history at one point in time, even when an edit moves a row past the cursor. */
function inSnapshot<A>(read: (db: Db, data: ExportOptions) => Promise<A>) {
  return (db: Db, data: ExportOptions) => db.transaction((tx) => read(tx, data), { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

/** Group metadata and participant lists (at most LIMITS.participantsPerGroup), with membership check. */
async function loadHeader(db: Db, data: { principal: Principal; groupId: string }) {
  const result = await db.execute<Header>(sql`
    WITH ${memberCte(data)}
    SELECT g.active, g.id, g.name, g.slug, g.information, g.default_currency,
      ${participantsJson(sql`g.id`)} AS participants,
      ${deletedParticipantsJson(sql`g.id`)} AS deleted_people
    FROM g
  `)
  return requireActive(result.rows[0])
}

/**
 * Walks live expenses in oldest-first export order (expense date, creation time, ID)
 * in bounded keyset pages, avoiding a single giant json_agg row in PostgreSQL.
 */
async function eachExpenseBatch(
  db: Db,
  data: { groupId: string; batchSize: number },
  visit: (rows: readonly ReturnType<typeof toExpense>[]) => void,
) {
  let cursor: { date: string; created: string; id: string } | null = null
  for (;;) {
    const after: SQL = cursor
      ? sql`AND (e.expense_date, e.created_at, e.id) > (${cursor.date}::date, ${cursor.created}::timestamptz, ${cursor.id})`
      : sql``
    const result: { rows: PagedExpenseRow[] } = await db.execute<PagedExpenseRow>(sql`
      SELECT ${expenseColumns({ documents: true })}, e.expense_date::text AS cursor_date, ${isoMicro(sql`e.created_at`)} AS cursor_created
      FROM expenses e
      WHERE e.group_id = ${data.groupId} AND e.deleted_at IS NULL ${after}
      ORDER BY e.expense_date, e.created_at, e.id
      LIMIT ${data.batchSize}
    `)
    if (result.rows.length === 0) break
    visit(result.rows.map(toExpense))
    if (result.rows.length < data.batchSize) break
    const last = result.rows.at(-1)
    if (!last) break
    cursor = { date: last.cursor_date, created: last.cursor_created, id: last.id }
  }
}

/** Walks a group's activities in sequence order in bounded keyset pages. */
async function eachActivityBatch(
  db: Db,
  data: { groupId: string; batchSize: number },
  visit: (rows: readonly ActivityRow[]) => void,
) {
  let lastSeq: string | null = null
  for (;;) {
    const after: SQL = lastSeq === null ? sql`` : sql`AND a.sequence > ${lastSeq}::bigint`
    const result: { rows: ActivityRow[] } = await db.execute<ActivityRow>(sql`
      SELECT a.sequence::text AS seq, a.id, ${iso(sql`a.time`)} AS time, a.type,
        a.participant_id AS "participantId", a.expense_id AS "expenseId", a.data,
        ${savedTitle(sql`a`)} AS saved, a.expense_revision AS "expenseRevision",
        a.snapshot, ${activitySource(sql`a`)} AS source,
        ${recordedActorName(sql`a`)} AS "actorName", ${actorDeleted(sql`a`)} AS "actorDeleted"
      FROM activities a
      WHERE a.group_id = ${data.groupId} ${after}
      ORDER BY a.sequence
      LIMIT ${data.batchSize}
    `)
    if (result.rows.length === 0) break
    visit(result.rows)
    if (result.rows.length < data.batchSize) break
    const last = result.rows.at(-1)
    if (!last) break
    lastSeq = last.seq
  }
}

/** Accumulates UTF-8 text fragments up to `maxBytes`, failing fast before reading more rows. */
function boundedBuffer(maxBytes: number) {
  const parts: string[] = []
  let bytes = 0
  return {
    push(chunk: string) {
      bytes += Buffer.byteLength(chunk, 'utf8')
      if (bytes > maxBytes) {
        throw new Invalid({
          message: `This export exceeds the ${megabytes(maxBytes)} export size limit. Use CSV or filtered lists instead.`,
          reason: 'precondition',
        })
      }
      parts.push(chunk)
    },
    finish: () => parts.join(''),
  }
}

// ---------- file names ----------

const exportFileName = (data: { group: string; format: FileExportFormat; date: string }) => `AgentSplit Export - ${data.group} - ${data.date}.${data.format}`

// ---------- JSON ----------

export const exportJson = inSnapshot(async (db, data) => {
  const maxBytes = data.maxBytes ?? EXPORT_MAX_BYTES
  const batchSize = data.batchSize ?? EXPORT_BATCH
  const g = await loadHeader(db, data)
  const deleted = new Set(g.deleted_people)
  const out = boundedBuffer(maxBytes)
  const meta = JSON.stringify({
    id: g.id,
    name: g.name,
    slug: g.slug,
    information: g.information,
    currency: CURRENCIES[g.default_currency].symbol,
    currencyCode: g.default_currency,
  })
  out.push(`${meta.slice(0, -1)},"expenses":[`)
  let firstExpense = true
  await eachExpenseBatch(db, { groupId: g.id, batchSize }, (rows) => {
    for (const e of rows) {
      out.push(
        `${firstExpense ? '' : ','}${JSON.stringify({
          id: e.id,
          createdAt: e.createdAt,
          // The current app exported expense dates as UTC midnight timestamps.
          expenseDate: legacyDateTime(e.expenseDate),
          title: e.title,
          vendor: e.vendor,
          category: e.category ? { grouping: e.category.grouping, name: e.category.name } : null,
          amount: e.amount,
          currencyCode: e.currency,
          originalAmount: e.originalAmount,
          originalCurrency: e.originalCurrency,
          conversionRate: e.conversionRate,
          paidById: mainPayer(e),
          payers: e.payers.map((p) => ({ participantId: p.participantId, amount: p.amount })),
          paidFor: e.shares.map((s) => ({ participantId: s.participantId, shares: weightText({ splitMode: e.splitMode, currency: e.currency, weight: s.weight }), amount: s.amount })),
          isReimbursement: e.kind === 'payment',
          splitMode: SPLIT_MODE_NAMES[e.splitMode],
          recurrenceRule: RECURRENCE_NAMES[e.recurrence],
          notes: e.notes,
          revision: e.revision,
          documents: (e.documents ?? []).map((d) => ({ id: d.id, url: d.url, width: d.width, height: d.height })),
        })}`,
      )
      firstExpense = false
    }
  })
  out.push(`],"participants":${JSON.stringify(g.participants)},"activities":[`)
  let firstActivity = true
  await eachActivityBatch(db, { groupId: g.id, batchSize }, (rows) => {
    // Snapshots as stored, in either format, with deleted people renamed. No actor user IDs or connection IDs.
    for (const a of rows) {
      out.push(
        `${firstActivity ? '' : ','}${JSON.stringify({
          id: a.id,
          time: a.time,
          activityType: a.type.toUpperCase(),
          participantId: a.participantId,
          expenseId: a.expenseId,
          data: activityText({ row: a, deleted }),
          expenseRevision: a.expenseRevision,
          snapshot: renameStoredPeople({ raw: a.snapshot, deleted, name: DELETED_PERSON }),
          source: a.source,
          actorName: a.actorName,
        })}`,
      )
      firstActivity = false
    }
  })
  out.push(']}')
  return { groupId: g.id, filename: exportFileName({ group: g.name, format: 'json', date: todayUtc() }), contentType: 'application/json', content: out.finish() }
})

// ---------- CSV ----------

/** Spreadsheets run a cell that starts with = + - @ tab or CR as a formula (CWE-1236); a leading ' stops that. */
const escapeFormula = (value: string) => (/^[=+\-@\t\r]/.test(value) ? `'${value}` : value)
/** json2csv's default: every value quoted, quotes doubled, empty for null. */
const cell = (value: string | null) => (value === null ? '' : `"${value.replace(/"/g, '""')}"`)

export const exportCsv = inSnapshot(async (db, data) => {
  const maxBytes = data.maxBytes ?? EXPORT_MAX_BYTES
  const batchSize = data.batchSize ?? EXPORT_BATCH
  const g = await loadHeader(db, data)
  const out = boundedBuffer(maxBytes)
  const header = [
    'Date',
    'Description',
    'Vendor',
    'Category',
    'Currency',
    'Cost',
    'Original cost',
    'Original currency',
    'Conversion rate',
    'Is Reimbursement',
    'Split mode',
    ...g.participants.map((p) => escapeFormula(p.name)),
  ]
  // The byte order mark tells spreadsheets the file is UTF-8.
  out.push(`\uFEFF${header.map(cell).join(',')}`)
  await eachExpenseBatch(db, { groupId: g.id, batchSize }, (rows) => {
    for (const e of rows) {
      const paid = new Map(e.payers.map((p) => [p.participantId, minorOf(p.amount, e.currency)]))
      const owed = new Map(e.shares.map((s) => [s.participantId, minorOf(s.amount, e.currency)]))
      const line = [
        e.expenseDate,
        escapeFormula(e.title),
        escapeFormula(e.vendor ?? ''),
        escapeFormula(e.category?.name ?? ''),
        e.currency,
        e.amount,
        e.originalAmount,
        e.originalCurrency,
        e.conversionRate,
        e.kind === 'payment' ? 'Yes' : 'No',
        SPLIT_MODE_LABELS[e.splitMode],
        // Each person's net change, as the balances tab counts it: paid minus share.
        ...g.participants.map((p) => formatMinor({ amount: minor((paid.get(p.id) ?? 0n) - (owed.get(p.id) ?? 0n)), currency: e.currency })),
      ]
      out.push(`\n${line.map(cell).join(',')}`)
    }
  })
  return {
    groupId: g.id,
    filename: exportFileName({ group: g.name, format: 'csv', date: todayUtc() }),
    contentType: 'text/csv; charset=utf-8',
    content: out.finish(),
  }
})

/**
 * The file of the export.group RPC and the export_group MCP tool. Its name and
 * content type are not the ones of the download routes (export-routes.ts).
 */
export async function exportFile(db: Db, data: { principal: Principal; groupId: string; format: FileExportFormat }) {
  const file = await EXPORTS[data.format](db, { principal: data.principal, groupId: data.groupId })
  return { filename: `agentsplit-${file.groupId}.${data.format}`, contentType: RPC_CONTENT_TYPES[data.format], content: file.content }
}

/** The download of each file format. */
export const EXPORTS = { json: exportJson, csv: exportCsv } as const satisfies Record<FileExportFormat, typeof exportJson>

const RPC_CONTENT_TYPES = { json: 'application/json', csv: 'text/csv' } as const satisfies Record<FileExportFormat, string>
