// How the app names a group's people. A deleted person keeps their name
// wherever the ledger names them, with a "(deleted)" mark, and the forms
// offer only the people of the group now.
import type { Participant } from '~/shared/api'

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
