// Ungrouped (private) expenses. Each one gets its own private context: a
// hidden group whose ID is the expense ID and whose people never change. Only
// those people can see it, and repayments inside it settle only that expense.
// Ported from the current app's src/lib/ungrouped-expenses.ts and
// src/lib/ungrouped-access.ts; the write rules are in private-context.ts.
import { and, eq, sql } from 'drizzle-orm'
import { groups, memberships, participants, privateContexts, privatePeople } from '../../db/schema/app'
import { Conflict, Forbidden, Invalid, type PrivatePerson as PrivatePersonSchema } from '../shared/api'
import { PEOPLE_RULE, type ExpenseDraft } from '../shared/expense-rules'
import { INVITED_PERSON_PROBLEM, invitedPerson, normalizeEmail, participantNameOf } from '../shared/groups'
import { randomId } from '../shared/ids'
import { LIMITS, participantLimitMessage } from '../shared/limits'
import { groupNamedBy, ID_IS_GROUP_URL, myMemberships, requireMember, type Principal } from './core/access'
import { groupSnapshot, PRIVATE_CONTEXT_TEXT, PRIVATE_INVITATION_RENEWED, recordGroupEvent } from './activity'
import type { Db } from './core/db'
import { idempotent } from './idempotency'
import { createInvitation, revokeInvitations } from './invitations'
import { createExpense } from './ledger'
import { contacts, displayNames } from './people'

export type PrivatePerson = typeof PrivatePersonSchema.Type

/**
 * Creates an ungrouped expense with two or more people: existing contacts by
 * account, or new people by exact email, who get a private link. The caller
 * must be one of the people. The private context and its people are written
 * first, so the expense write checks the private rules (private-context.ts):
 * the people must be exactly the payers and the people who share the cost.
 *
 * Invitation URLs hold one-time secrets, so they are returned once and never
 * stored in idempotency_keys: a retried request returns the same expense and
 * participants with an empty invitations list. Names are not stored there
 * either, so a retry reads them as they are now: a person who has deleted their
 * account since is "Deleted person".
 */
export async function createUngroupedExpense(
  tx: Db,
  data: {
    principal: Principal
    baseUrl: string
    /** null lets the server mint the ID inside the idempotent write, so retries without a caller-chosen ID replay cleanly. */
    expenseId: string | null
    /** null for a caller that never retries with the same key. */
    idempotencyKey: string | null
    people: readonly PrivatePerson[]
    expense: ExpenseDraft
  },
) {
  let freshLinks: { email: string; url: string; expiresAt: string }[] | null = null
  const names = new Map<string, string>()
  const result = await idempotent(
    tx,
    {
      principal: data.principal,
      key: data.idempotencyKey,
      request: { op: 'create_ungrouped', expenseId: data.expenseId, people: data.people, expense: data.expense },
    },
    async () => {
      const expenseId = data.expenseId ?? randomId()
      const known = await contacts(tx, { userId: data.principal.userId })
      if (data.people.length > LIMITS.participantsPerGroup) throw new Invalid({ message: participantLimitMessage, field: 'people' })
      const people = data.people.map((person) => {
        if (person.kind === 'account') {
          const account = known.find((c) => c.id === person.userId)
          if (!account) throw new Invalid({ message: 'Choose an existing contact or invite someone by email.', field: 'people' })
          return { localId: person.id, name: participantNameOf(account.name), email: normalizeEmail(account.email), userId: account.id as string | null }
        }
        const invited = invitedPerson(person)
        if (!invited) throw new Invalid({ message: INVITED_PERSON_PROBLEM, field: 'people' })
        const { name, email } = invited
        // An email that belongs to a known contact links that account; nobody needs an invitation then.
        const account = known.find((c) => normalizeEmail(c.email) === email)
        return { localId: person.id, name: account ? participantNameOf(account.name) : name, email, userId: account?.id ?? null }
      })
      // A common prefix keeps the people's local order and makes reusable labels ("me", "friend") unique.
      const stored = people.map((p) => ({ ...p, id: `${expenseId}_${p.localId}` }))
      if (
        !stored.some((p) => p.userId === data.principal.userId) ||
        new Set(stored.map((p) => p.localId)).size !== stored.length ||
        new Set(stored.map((p) => p.email)).size !== stored.length
      )
        throw new Invalid({ message: PEOPLE_RULE, field: 'people' })

      // The ID is in use when an expense or a group has it. Only the expense's people learn its revision, as in createExpense.
      const named = await groupNamedBy(tx, { id: expenseId })
      const prior = await tx.execute<{ revision: number; visible: boolean }>(sql`
        SELECT e.revision, EXISTS (SELECT 1 FROM ${myMemberships(data.principal.userId)} m WHERE m.group_id = e.group_id) AS visible
        FROM expenses e WHERE e.id = ${expenseId}`)
      const [expense] = prior.rows
      if (expense || named === expenseId) throw new Conflict({ entity: 'expense', id: expenseId, currentRevision: expense?.visible ? expense.revision : 0 })
      if (named) throw new Invalid({ message: ID_IS_GROUP_URL, field: 'expenseId' })

      const groupId = expenseId
      const group = { id: groupId, kind: 'private' as const, slug: null, name: data.expense.title, defaultCurrency: data.expense.currency, revision: 1 }
      await tx.insert(groups).values(group)
      await tx.insert(participants).values(stored.map((p) => ({ id: p.id, groupId, name: p.name })))
      await tx.insert(memberships).values(
        stored.flatMap((p) =>
          p.userId ? [{ userId: p.userId, groupId, participantId: p.id, role: p.userId === data.principal.userId ? ('admin' as const) : ('member' as const) }] : [],
        ),
      )
      // The expense row follows; its reference is checked at commit (migration 0015).
      await tx.insert(privateContexts).values({ groupId, expenseId })
      await tx.insert(privatePeople).values(stored.map((p) => ({ participantId: p.id, groupId, email: p.email })))
      await recordGroupEvent(tx, {
        groupId,
        type: 'create_group',
        principal: data.principal,
        data: PRIVATE_CONTEXT_TEXT,
        snapshot: groupSnapshot({ group: { ...group, information: '' }, participants: stored }),
      })
      const toStored = new Map(stored.map((p) => [p.localId, p.id]))
      const local = (id: string) => toStored.get(id) ?? id
      // This outer write owns the idempotency key; passing it again would collide on the same (principal, key).
      const created = await createExpense(tx, {
        principal: data.principal,
        groupId,
        expenseId,
        idempotencyKey: null,
        expense: {
          ...data.expense,
          payers: data.expense.payers.map((p) => ({ ...p, participantId: local(p.participantId) })),
          shares: data.expense.shares.map((s) => ({ ...s, participantId: local(s.participantId) })),
        },
      })

      const links: { email: string; url: string; expiresAt: string }[] = []
      for (const person of stored.filter((p) => !p.userId)) {
        const invitation = await createInvitation(tx, {
          groupId,
          email: person.email,
          participantId: person.id,
          participantName: person.name,
          createdBy: data.principal.userId,
          baseUrl: data.baseUrl,
        })
        links.push({ email: invitation.email, url: invitation.url, expiresAt: invitation.expiresAt })
      }
      freshLinks = links
      for (const person of stored) names.set(person.id, person.name)
      return {
        expenseId,
        groupId,
        revision: created.revision,
        invitations: [] as { email: string; url: string; expiresAt: string }[],
        participants: stored.map((p) => ({ localId: p.localId, participantId: p.id })),
      }
    },
  )
  if (names.size === 0) {
    const current = await tx.execute<{ id: string; name: string }>(displayNames(sql`${result.groupId}`))
    for (const person of current.rows) names.set(person.id, person.name)
  }
  const people = result.participants.map(({ localId, participantId }) => {
    const name = names.get(participantId)
    if (name === undefined) throw new Error(`Private context ${result.groupId} has no participant ${participantId}`)
    return { localId, participantId, name }
  })
  return { ...result, participants: people, invitations: freshLinks ?? result.invitations }
}

type RenewedResult = {
  groupId: string
  id: string
  email: string
  participantId: string
  participantName: string
  expiresAt: string
  url: string
}

/**
 * Issues a new private link for an original person who has not joined, and
 * revokes the earlier ones. Only the expense's creator may do this. When
 * `idempotencyKey` is given, a replay keeps the issued link intact and returns
 * `url: null` (the secret is never stored).
 */
export async function renewPrivateInvitation(
  tx: Db,
  data: { principal: Principal; baseUrl: string; groupId: string; participantId: string },
): Promise<RenewedResult>
export async function renewPrivateInvitation(
  tx: Db,
  data: { principal: Principal; baseUrl: string; groupId: string; participantId: string; idempotencyKey: string | null },
): Promise<Omit<RenewedResult, 'url'> & { url: string | null }>
export async function renewPrivateInvitation(
  tx: Db,
  data: { principal: Principal; baseUrl: string; groupId: string; participantId: string; idempotencyKey?: string | null },
): Promise<Omit<RenewedResult, 'url'> & { url: string | null }> {
  const membership = await requireMember(tx, { principal: data.principal, groupId: data.groupId })
  const { groupId } = membership
  let freshUrl: string | null = null
  const result = await idempotent(
    tx,
    {
      principal: data.principal,
      key: data.idempotencyKey ?? null,
      request: { op: 'renew_private_invitation', groupId, participantId: data.participantId },
    },
    async () => {
      const [person] = await tx
        .select({ email: privatePeople.email, name: participants.name, joined: memberships.userId })
        .from(privatePeople)
        .innerJoin(participants, eq(participants.id, privatePeople.participantId))
        .leftJoin(memberships, and(eq(memberships.groupId, privatePeople.groupId), eq(memberships.participantId, privatePeople.participantId)))
        .where(and(eq(privatePeople.participantId, data.participantId), eq(privatePeople.groupId, groupId)))
      if (membership.role !== 'admin' || !person) throw new Forbidden({ message: 'Only the expense creator can reissue its original invitations.' })
      if (person.joined) throw new Invalid({ message: 'This person has already joined.', field: 'participantId', reason: 'state' })
      await revokeInvitations(tx, { groupId, participantId: data.participantId })
      const invitation = await createInvitation(tx, {
        groupId,
        email: person.email,
        participantId: data.participantId,
        participantName: person.name,
        createdBy: data.principal.userId,
        baseUrl: data.baseUrl,
      })
      await recordGroupEvent(tx, { groupId, type: 'update_group', principal: data.principal, data: PRIVATE_INVITATION_RENEWED })
      freshUrl = invitation.url
      return { groupId, ...invitation, url: null as string | null }
    },
  )
  return { ...result, url: freshUrl }
}
