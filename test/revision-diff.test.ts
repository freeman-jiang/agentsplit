// The revision panel marks a field as changed only when it changed. People
// come back from saved revisions in any order, so "Split between" must not
// change with a notes-only edit.
import { describe, expect, it } from 'vitest'
import { changedFields, editChange, fieldChanged } from '~/client/components/log/revision-diff'
import { describeRevision, REVISION_FIELDS } from '~/shared/history'
import { readSnapshot } from '~/shared/snapshots'

const shares = [
  { participantId: 'alice', name: 'Alice', amount: '20.00', weight: '1' },
  { participantId: 'bob', name: 'Bob', amount: '10.00', weight: '1' },
]

const revision = (data: { revision: number; notes: string; shares: typeof shares; amount?: string }) => {
  const state = readSnapshot({
    categories: new Map(),
    raw: {
      schemaVersion: 2,
      kind: 'expense',
      group: { id: 'g', name: 'Home', slug: null, currency: 'USD' },
      expense: {
        id: 'e',
        revision: data.revision,
        kind: 'expense',
        title: 'Groceries',
        vendor: null,
        notes: data.notes,
        categoryId: 0,
        expenseDate: '2026-11-01',
        currency: 'USD',
        amount: data.amount ?? '30.00',
        splitMode: 'amount',
        payers: [{ participantId: 'alice', name: 'Alice', amount: data.amount ?? '30.00' }],
        shares: data.shares,
        recurrence: 'none',
        createdAt: '2026-11-01T00:00:00.000Z',
        documentCount: 0,
        documents: [],
      },
    },
  })
  if (state._tag !== 'expense') throw new Error('Expected an expense')
  return describeRevision(state.expense)
}

const changes = (previous: ReturnType<typeof revision>, current: ReturnType<typeof revision>) =>
  REVISION_FIELDS.filter(([field]) => fieldChanged({ field, previous: previous[field], current: current[field] })).map(([field]) => field)

describe('revision panel changes', () => {
  it('marks only the notes after a notes-only edit that lists the people in another order', () => {
    const before = revision({ revision: 1, notes: '', shares })
    const after = revision({ revision: 2, notes: 'Paid in cash', shares: [...shares].reverse() })
    expect(before.splits).not.toBe(after.splits)
    expect(changes(before, after)).toEqual(['notes'])
  })

  it('still marks "Split between" when a share changes', () => {
    const before = revision({ revision: 1, notes: '', shares })
    const after = revision({
      revision: 2,
      notes: '',
      shares: [
        { participantId: 'bob', name: 'Bob', amount: '15.00', weight: '1' },
        { participantId: 'alice', name: 'Alice', amount: '15.00', weight: '1' },
      ],
    })
    expect(changes(before, after)).toEqual(['splits'])
  })
})

// The Log row's label must never call a money edit "text only": that would
// hide a change to who owes whom.
describe('Log row labels', () => {
  const label = (before: ReturnType<typeof revision>, after: ReturnType<typeof revision>) => editChange(changedFields({ previous: before, current: after }))

  it('labels a notes-only edit as text, whatever the order of the people', () => {
    expect(label(revision({ revision: 1, notes: '', shares }), revision({ revision: 2, notes: 'Paid in cash', shares: [...shares].reverse() }))).toEqual({ kind: 'text', label: 'Notes only' })
  })

  it('labels an amount edit as money, by its amount and not by the shares it moves', () => {
    const after = revision({
      revision: 2,
      notes: 'Tip added',
      amount: '40.00',
      shares: [
        { participantId: 'alice', name: 'Alice', amount: '20.00', weight: '1' },
        { participantId: 'bob', name: 'Bob', amount: '20.00', weight: '1' },
      ],
    })
    expect(label(revision({ revision: 1, notes: '', shares }), after)).toEqual({ kind: 'money', label: 'Amount changed' })
  })

  it('gives no label when nothing changed', () => {
    expect(label(revision({ revision: 1, notes: '', shares }), revision({ revision: 2, notes: '', shares }))).toBeUndefined()
  })
})
