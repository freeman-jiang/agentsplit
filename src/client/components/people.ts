// How the app names a group's people. A deleted person keeps their name
// wherever the ledger names them, with a "(deleted)" mark, and the forms
// offer only the people of the group now.
import type { Participant, Person as GroupPerson } from '~/shared/api'

type Person = typeof Participant.Type

/** A person's name as every list shows it: "Sam (deleted)" for a deleted person. */
export const personLabel = (person: { readonly name: string; readonly deletedAt: string | null }) => (person.deletedAt === null ? person.name : `${person.name} (deleted)`)

/** The label of each person by ID, for expense rows, balances and settlements. */
export const labelsOf = (people: readonly Person[]): ReadonlyMap<string, string> => new Map(people.map((p) => [p.id, personLabel(p)]))

/** The people a form offers: everyone who is not deleted, and the deleted people in `keep`, whom the entry already names or who still have a balance to settle. */
export function selectable<P extends Person>(data: { people: readonly P[]; keep: Iterable<string> }): readonly P[] {
  const keep = new Set(data.keep)
  return data.people.filter((p) => p.deletedAt === null || keep.has(p.id))
}

/** The IDs of the deleted people, for history that names people by their saved name. */
export const deletedIds = (people: readonly Person[]): ReadonlySet<string> => new Set(people.flatMap((p) => (p.deletedAt === null ? [] : [p.id])))

/** A saved name with the "(deleted)" mark when that person is deleted now. The saved name stays, because the Log shows each revision as it was saved. */
export const savedLabel = (data: { id: string; name: string; deleted: ReadonlySet<string> }) => (data.deleted.has(data.id) ? `${data.name} (deleted)` : data.name)

/** What deleting `person` changes, for the confirmation. */
export function deleteConsequences(person: Pick<typeof GroupPerson.Type, 'status' | 'inExpenses'>) {
  const access = person.status === 'joined' ? 'Their access to the group ends now. ' : person.status === 'invited' ? 'Their invitation is revoked. ' : ''
  const ledger = person.inExpenses
    ? 'Their expenses, balance and history stay, marked as deleted, and you can still record payments to settle their balance. A recurring expense that includes them keeps including them until you edit it. '
    : 'They are in no expenses. '
  return `${access}${ledger}You cannot add them to new expenses, and you cannot undo this.`
}
