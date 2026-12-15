// Activity rows are append-only, so an access text keeps the name of its time.
// The readers must show "Deleted person" in each text whose participant
// belongs to a deleted account; a text that keeps the name shows it to every
// member, which nothing in development would notice.
import { describe, expect, it } from 'vitest'
import { accessText, activityText, type ActivityTextRow } from '~/server/activity'
import { DELETED_PERSON } from '~/shared/account'
import type { ActivityType } from '~/shared/vocabulary'

const NAME = 'Bob Builder'
const DELETED = new Set(['p-bob'])
const row = (data: { type: ActivityType; text: string; participantId?: string | null; actorDeleted?: boolean }): ActivityTextRow => ({
  type: data.type,
  data: data.text,
  saved: null,
  participantId: data.participantId === undefined ? 'p-bob' : data.participantId,
  actorDeleted: data.actorDeleted ?? false,
})
const shown = (r: ActivityTextRow) => activityText({ row: r, deleted: DELETED })

/** Each access text as its activity type writes it, and as a reader shows it once its participant's account is deleted. */
const TEXTS: Record<keyof typeof accessText, { type: ActivityType; written: string; renamed: string }> = {
  joined: { type: 'join_group', written: accessText.joined(NAME), renamed: accessText.joined(DELETED_PERSON) },
  left: { type: 'leave_group', written: accessText.left(NAME), renamed: accessText.left(DELETED_PERSON) },
  removed: { type: 'update_group', written: accessText.removed(NAME), renamed: accessText.removed(DELETED_PERSON) },
  deleted: { type: 'update_group', written: accessText.deleted(NAME), renamed: accessText.deleted(DELETED_PERSON) },
  role: { type: 'update_group', written: accessText.role({ name: NAME, role: 'admin' }), renamed: accessText.role({ name: DELETED_PERSON, role: 'admin' }) },
  bound: {
    type: 'update_group',
    written: accessText.bound({ member: NAME, participant: 'Bob' }),
    renamed: accessText.bound({ member: DELETED_PERSON, participant: DELETED_PERSON }),
  },
  invitation: {
    type: 'update_group',
    written: accessText.invitation({ action: 'revoked', participantName: NAME }),
    renamed: accessText.invitation({ action: 'revoked', participantName: DELETED_PERSON }),
  },
}

describe('activityText', () => {
  it.each(Object.entries(TEXTS))('renames the participant of a deleted account in the %s text', (_, { type, written, renamed }) => {
    expect(shown(row({ type, text: written }))).toBe(renamed)
    expect(shown(row({ type, text: written, participantId: 'p-other' }))).toBe(written)
  })

  it('keeps the action when the name looks like another text', () => {
    const invited = accessText.invitation({ action: 'created', participantName: 'Jake joined' })
    expect(shown(row({ type: 'update_group', text: invited }))).toBe(accessText.invitation({ action: 'created', participantName: DELETED_PERSON }))
    const role = accessText.role({ name: 'Ann removed', role: 'member' })
    expect(shown(row({ type: 'update_group', text: role }))).toBe(accessText.role({ name: DELETED_PERSON, role: 'member' }))
  })

  it('names no action when two access texts could have written the text', () => {
    // An invitation for "Joe made an admin" and the promotion of "Invitation created for Joe" store the same text.
    const text = accessText.invitation({ action: 'created', participantName: 'Joe made an admin' })
    expect(text).toBe(accessText.role({ name: 'Invitation created for Joe', role: 'admin' }))
    expect(shown(row({ type: 'update_group', text }))).toBe(`Access changed for ${DELETED_PERSON}`)
  })

  it('drops the name of an invitation text without a participant once the group has a deleted account', () => {
    const text = accessText.invitation({ action: 'revoked', participantName: NAME })
    expect(shown(row({ type: 'update_group', text, participantId: null }))).toBe('Invitation revoked')
    expect(activityText({ row: row({ type: 'update_group', text, participantId: null }), deleted: new Set() })).toBe(text)
    const role = accessText.role({ name: NAME, role: 'admin' })
    expect(shown(row({ type: 'update_group', text: role, participantId: null }))).toBe(role)
    // A revoke for "Bob Builder made an admin" is also the promotion of "Invitation revoked for Bob Builder".
    const either = accessText.invitation({ action: 'revoked', participantName: `${NAME} made an admin` })
    expect(shown(row({ type: 'update_group', text: either, participantId: null }))).toBe('Access changed')
  })

  it('renames a text that an earlier writer made with an empty name', () => {
    expect(shown(row({ type: 'update_group', text: 'Member identity of  bound to Beth' }))).toBe(
      accessText.bound({ member: DELETED_PERSON, participant: DELETED_PERSON }),
    )
  })

  it('renames the leave of a deleted actor who had no participant', () => {
    const text = accessText.left(NAME)
    expect(shown(row({ type: 'leave_group', text, participantId: null, actorDeleted: true }))).toBe(accessText.left(DELETED_PERSON))
    expect(shown(row({ type: 'leave_group', text, participantId: null, actorDeleted: false }))).toBe(text)
  })

  it('leaves the text of an expense event alone', () => {
    expect(shown(row({ type: 'create_expense', text: `${NAME} joined` }))).toBe(`${NAME} joined`)
  })
})
