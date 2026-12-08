import type { Activity } from '~/shared/api'
import { describeRevision, REVISION_FIELDS, type RevisionField, type SavedExpense } from '~/shared/history'
import { savedLabel } from '../people'

/** Fields with one person per line. The order of the people carries no meaning, and saved revisions do not keep one order. */
const PEOPLE_FIELDS: ReadonlySet<RevisionField> = new Set(['payer', 'splits'])

const sortedLines = (text: string) => text.split('\n').sort().join('\n')

/**
 * Whether a field of the revision panel changed from the preceding revision.
 * People compare as a set of lines, so a notes-only edit does not mark
 * "Split between" as changed when the people come back in another order.
 */
export function fieldChanged(data: { field: RevisionField; previous: string; current: string }): boolean {
  if (data.previous === data.current) return false
  return !PEOPLE_FIELDS.has(data.field) || sortedLines(data.previous) !== sortedLines(data.current)
}

type Revision = Record<RevisionField, string>
type RevisionPair = { readonly previous: Revision; readonly current: Revision }

/** A saved expense whose deleted people carry the "(deleted)" mark. Both revisions of a pair get the same marks, so the marks change no field. */
export function markDeleted(data: { expense: SavedExpense; deleted: ReadonlySet<string> }): SavedExpense {
  const mark = <P extends { readonly participantId: string; readonly name: string }>(p: P): P => ({ ...p, name: savedLabel({ id: p.participantId, name: p.name, deleted: data.deleted }) })
  return { ...data.expense, payers: data.expense.payers.map(mark), shares: data.expense.shares.map(mark) }
}

/** An edit's saved revision and the one before it, as panel text. Undefined unless both are saved expense states. */
export function revisionPair(activity: typeof Activity.Type, deleted: ReadonlySet<string> = new Set()): RevisionPair | undefined {
  if (activity.snapshot?._tag !== 'expense' || activity.previousSnapshot?._tag !== 'expense') return undefined
  return {
    previous: describeRevision(markDeleted({ expense: activity.previousSnapshot.expense, deleted })),
    current: describeRevision(markDeleted({ expense: activity.snapshot.expense, deleted })),
  }
}

export const changedFields = (pair: RevisionPair): ReadonlyArray<RevisionField> =>
  REVISION_FIELDS.map(([field]) => field).filter((field) => fieldChanged({ field, previous: pair.previous[field], current: pair.current[field] }))

/**
 * What each field is about. Money fields decide who owes whom. A wrong "text
 * only" would hide a money change, so every field that is not plainly
 * descriptive is money. Recurrence changes only the copies that the schedule
 * makes later, so it is text.
 *
 * A money edit names one lead cause, the lowest `rank`: an amount edit also
 * changes every share, and a payer edit can too, so "amount" and "payer" win
 * over "split".
 */
const FIELD_KINDS: Record<RevisionField, { readonly kind: 'money'; readonly rank: number; readonly label: string } | { readonly kind: 'text'; readonly name: string }> = {
  title: { kind: 'text', name: 'title' },
  vendor: { kind: 'text', name: 'vendor' },
  amount: { kind: 'money', rank: 0, label: 'Amount changed' },
  date: { kind: 'text', name: 'date' },
  payer: { kind: 'money', rank: 2, label: 'Payer changed' },
  splits: { kind: 'money', rank: 3, label: 'Split changed' },
  splitMode: { kind: 'money', rank: 3, label: 'Split changed' },
  reimbursement: { kind: 'money', rank: 4, label: 'Type changed' },
  category: { kind: 'text', name: 'category' },
  originalAmount: { kind: 'money', rank: 1, label: 'Amount changed' },
  conversionRate: { kind: 'money', rank: 1, label: 'Exchange rate changed' },
  recurrence: { kind: 'text', name: 'recurrence' },
  notes: { kind: 'text', name: 'notes' },
  attachments: { kind: 'text', name: 'receipts' },
}

export type EditChange = { readonly kind: 'money' | 'text'; readonly label: string }

const listed = (names: ReadonlyArray<string>) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

/** The label of an edit's Log row. Undefined when no field changed, so an unknown edit gets no label instead of a wrong one. */
export function editChange(fields: ReadonlyArray<RevisionField>): EditChange | undefined {
  const kinds = fields.map((field) => FIELD_KINDS[field])
  const money = kinds.flatMap((k) => (k.kind === 'money' ? [k] : [])).sort((a, b) => a.rank - b.rank)[0]
  if (money) return { kind: 'money', label: money.label }
  const text = listed(kinds.flatMap((k) => (k.kind === 'text' ? [k.name] : [])))
  return text ? { kind: 'text', label: `${text.charAt(0).toUpperCase()}${text.slice(1)} only` } : undefined
}
