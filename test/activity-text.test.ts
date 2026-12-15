// Activity rows are append-only, so an access text keeps the name of its time.
// The readers must show "Deleted person" in each text whose participant
// belongs to a deleted account; a text that keeps the name shows it to every
// member, which nothing in development would notice.
import { describe, expect, it } from 'vitest'
import { accessText, activityText } from '~/server/activity'
import { DELETED_PERSON } from '~/shared/account'

const NAME = 'Bob Builder'
const TEXTS: Record<keyof typeof accessText, { written: string; renamed: string }> = {
  joined: { written: accessText.joined(NAME), renamed: accessText.joined(DELETED_PERSON) },
  left: { written: accessText.left(NAME), renamed: accessText.left(DELETED_PERSON) },
  removed: { written: accessText.removed(NAME), renamed: accessText.removed(DELETED_PERSON) },
  deleted: { written: accessText.deleted(NAME), renamed: accessText.deleted(DELETED_PERSON) },
  role: { written: accessText.role({ name: NAME, role: 'admin' }), renamed: accessText.role({ name: DELETED_PERSON, role: 'admin' }) },
  bound: {
    written: accessText.bound({ member: NAME, participant: 'Bob' }),
    renamed: accessText.bound({ member: DELETED_PERSON, participant: DELETED_PERSON }),
  },
  invitation: {
    written: accessText.invitation({ action: 'created', participantName: NAME }),
    renamed: accessText.invitation({ action: 'created', participantName: DELETED_PERSON }),
  },
}

describe('activityText', () => {
  it.each(Object.entries(TEXTS))('renames the participant of a deleted account in the %s text', (_, { written, renamed }) => {
    const row = { type: 'update_group' as const, data: written, saved: null, participantId: 'p-bob' }
    expect(activityText(row, new Set(['p-bob']))).toBe(renamed)
    expect(activityText(row, new Set(['p-other']))).toBe(written)
  })

  it('keeps the role that the text recorded', () => {
    const row = { type: 'update_group' as const, data: accessText.role({ name: NAME, role: 'member' }), saved: null, participantId: 'p-bob' }
    expect(activityText(row, new Set(['p-bob']))).toBe(accessText.role({ name: DELETED_PERSON, role: 'member' }))
  })

  it('leaves the text of an expense event alone', () => {
    const row = { type: 'create_expense' as const, data: `${NAME} joined`, saved: null, participantId: 'p-bob' }
    expect(activityText(row, new Set(['p-bob']))).toBe(`${NAME} joined`)
  })
})
