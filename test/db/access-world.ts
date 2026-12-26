// The people, groups and credentials of the access table (test/db/access-table.test.ts).
// Each world has its own rows: a named group, a private expense, a second group
// of one member, and a stranger's group. Every text in them is a secret that only
// some people may read, so a leak shows in the body of any answer.
import { eq, sql } from 'drizzle-orm'
import { apikey, oauthClient, oauthConsent, session } from '../../db/schema/auth'
import { oauthConnections, receipts } from '../../db/schema/app'
import { OAUTH_CONNECTION_CLAIM, mcpResource, oauthIssuer } from '../../src/server/auth/constants'
import type { Principal } from '../../src/server/core/access'
import type { Db } from '../../src/server/core/db'
import { changeAccess } from '../../src/server/groups'
import { createExpense, updateExpense } from '../../src/server/ledger'
import { receiptUrl } from '../../src/server/receipts'
import { createUngroupedExpense } from '../../src/server/ungrouped'
import { randomId } from '../../src/shared/ids'
import type { Role } from '../../src/shared/vocabulary'
import { draft } from '../kit/drafts'
import { png } from '../kit/images'
import { principal } from '../kit/people'
import { signIn } from '../kit/session'
import { BASE, SECRET, type Harness } from './harness'

/**
 * member: also the only member of a second group. payer: a member of the group
 * who also made the private expense, with friend and invited. legacy: a member
 * without a participant. invited: has open invitations to both, and joined neither.
 */
export const PEOPLE = ['stranger', 'former', 'invited', 'member', 'admin', 'payer', 'friend', 'legacy'] as const
export type Person = (typeof PEOPLE)[number]

/** What a call names: the IDs of one group, or of a private expense's context. */
export type Target = {
  readonly kind: 'named' | 'private'
  readonly groupId: string
  readonly expenseId: string
  readonly revision: number
  /** The people of the expense; the first paid. */
  readonly people: readonly string[]
  /** A participant that no account holds, or the one of the open invitation in a private context. */
  readonly spare: string
  readonly receiptId: string
  readonly receiptUrl: string
  readonly activityId: string
  readonly invitationId: string
  readonly inviteUrl: string
  /** A member whom an admin may remove. */
  readonly userId: string
  readonly name: string
  /** An API key of the member. */
  readonly keyId: string
}

export type World = {
  readonly id: (person: Person) => string
  readonly email: (person: Person) => string
  readonly named: Target & { readonly slug: string }
  readonly private: Target
  /** The second group of `member`, whose only member they are. */
  readonly second: Target
  /** The stranger's own group. */
  readonly foreign: Target
  /** Each secret text and the people who may read it. */
  readonly secrets: readonly { readonly text: string; readonly readers: readonly Person[] }[]
}

/** The OAuth client of every agent connection. */
export const CLIENT = 'https://agent.example/client.json'
const DAY = 86_400_000

let worlds = 0

export async function createWorld(h: Harness): Promise<World> {
  const n = `w${++worlds}`
  const id = (person: Person) => `${n}-${person}`
  // The capital tells an ID from a slug, as in a random ID.
  const newId = (name: string) => `G${n}-${name}`.padEnd(21, '0')
  const who = (person: Person): Principal => principal(id(person), { name: `Account ${id(person)}` })
  await Promise.all(PEOPLE.map((person) => h.account(id(person), { name: who(person).name })))

  const { id: keyId } = await h.apiKeyWithId(id('member'))

  /** A registered receipt with its object, whose bytes hold a secret. */
  async function receipt(db: Db, data: { groupId: string; by: Person; name: string }) {
    const key = `receipts/${newId(`r-${data.name}`)}.png`
    const bytes = png({ width: 40, height: 30, bytes: 96 })
    bytes.set(new TextEncoder().encode(`Bytes ${n} ${data.name}`), 40)
    h.storage.objects.set(key, { bytes, contentType: 'image/png' })
    const row = { id: newId(`rid-${data.name}`), groupId: data.groupId, url: receiptUrl(key), createdBy: id(data.by), bytes: bytes.length }
    await db.insert(receipts).values(row)
    return { id: randomId(), receiptId: row.id, url: row.url, width: 40, height: 30 }
  }
  const latestActivity = async (db: Db, groupId: string) =>
    (await db.execute<{ id: string }>(sql`SELECT id FROM activities WHERE group_id = ${groupId} ORDER BY sequence DESC LIMIT 1`)).rows[0]?.id ?? ''

  /** A named group with one recurring expense, its receipt and one open invitation. */
  async function namedGroup(data: {
    name: string
    by: Person
    uploader: Person
    people: readonly string[]
    members: readonly [[string, string, 'admin'], ...[string, string | null, Role][]]
    invite: { participantId: string; email: string }
    amount: string
    userId: string
  }): Promise<Target & { slug: string }> {
    const groupId = newId(data.name)
    const slug = `${n}-slug-${data.name}`
    await h.group({ id: groupId, slug, name: `Group ${n} ${data.name}`, people: [...data.people], members: data.members })
    return h.tx(async (db) => {
      const { receiptId, ...document } = await receipt(db, { groupId, by: data.uploader, name: data.name })
      const people = data.people.slice(0, 2)
      const expense = await createExpense(db, {
        principal: who(data.by),
        groupId,
        expenseId: newId(`e-${data.name}`),
        idempotencyKey: null,
        expense: draft({ payer: people[0] ?? '', people, title: `Title ${n} ${data.name}`, vendor: `Vendor ${n} ${data.name}`, notes: `Notes ${n} ${data.name}`, amount: data.amount, recurrence: 'monthly' }),
        documents: [document],
      })
      const activityId = await latestActivity(db, groupId)
      const { invitation } = await changeAccess(db, { principal: who(data.by), baseUrl: BASE, idempotencyKey: null, request: { action: 'invite', groupId, ...data.invite } })
      return {
        kind: 'named',
        name: `Group ${n} ${data.name}`,
        keyId,
        groupId,
        slug,
        expenseId: expense.id,
        revision: expense.revision,
        people,
        spare: data.people.at(-1) ?? '',
        receiptId,
        receiptUrl: document.url,
        activityId,
        invitationId: invitation?.id ?? '',
        inviteUrl: invitation?.url ?? '',
        userId: data.userId,
      }
    })
  }

  const p = (name: string) => `${n}-p-${name}`
  const email = (person: Person) => who(person).email
  const named = await namedGroup({
    name: 'home',
    by: 'admin',
    uploader: 'payer',
    people: [p('admin'), p('member'), p('payer'), p('former'), p('invited'), p('spare')],
    members: [
      [id('admin'), p('admin'), 'admin'],
      [id('member'), p('member'), 'member'],
      [id('payer'), p('payer'), 'member'],
      [id('former'), p('former'), 'member'],
      [id('legacy'), null, 'member'],
    ],
    invite: { participantId: p('invited'), email: email('invited') },
    amount: '4321.10',
    userId: id('payer'),
  })
  await h.tx((db) => changeAccess(db, { principal: who('former'), baseUrl: BASE, idempotencyKey: null, request: { action: 'leave', groupId: named.groupId } }))
  const own = (name: string, by: Person, amount: string) =>
    namedGroup({
      name,
      by,
      uploader: by,
      people: [p(`${name}-1`), p(`${name}-2`), p(`${name}-3`)],
      members: [[id(by), p(`${name}-1`), 'admin']],
      invite: { participantId: p(`${name}-2`), email: `${n}-${name}@example.com` },
      amount,
      userId: id(by),
    })
  const second = await own('second', 'member', '3217.30')
  const foreign = await own('foreign', 'stranger', '2173.50')

  const secret = await h.tx(async (db): Promise<Target> => {
    const people = ['me', 'friend', 'invited'].map((localId) => `${newId('private')}_${localId}`)
    const expense = draft({ payer: 'me', people: ['me', 'friend', 'invited'], title: `Title ${n} private`, vendor: `Vendor ${n} private`, notes: `Notes ${n} private`, amount: '8765.40' })
    const created = await createUngroupedExpense(db, {
      principal: who('payer'),
      baseUrl: BASE,
      expenseId: newId('private'),
      idempotencyKey: randomId(),
      people: [
        { kind: 'account', id: 'me', userId: id('payer') },
        { kind: 'email', id: 'friend', name: `Placeholder ${n} friend`, email: email('friend') },
        { kind: 'email', id: 'invited', name: `Placeholder ${n} invited`, email: email('invited') },
      ],
      expense,
    })
    const { groupId, expenseId } = created
    const link = (person: Person) => created.invitations.find((i) => i.email === email(person))?.url ?? ''
    await changeAccess(db, { principal: who('friend'), baseUrl: BASE, idempotencyKey: null, request: { action: 'join', shareUrl: link('friend') } })
    const { receiptId, ...document } = await receipt(db, { groupId, by: 'payer', name: 'private' })
    const [me = ''] = people
    const { revision } = await updateExpense(db, {
      principal: who('payer'),
      groupId,
      expenseId,
      expectedRevision: created.revision,
      idempotencyKey: null,
      expense: { ...expense, payers: [{ participantId: me, amount: expense.amount }], shares: people.map((participantId) => ({ participantId, weight: '1' })) },
      documents: [document],
    })
    const open = await db.execute<{ id: string }>(sql`SELECT id FROM invitations WHERE group_id = ${groupId} AND accepted_at IS NULL`)
    return {
      kind: 'private',
      name: expense.title,
      keyId,
      groupId,
      expenseId,
      revision,
      people,
      spare: people[2] ?? '',
      receiptId,
      receiptUrl: document.url,
      activityId: await latestActivity(db, groupId),
      invitationId: open.rows[0]?.id ?? '',
      inviteUrl: link('invited'),
      userId: id('friend'),
    }
  })

  /** An expense's texts, its amount and the share of each person. */
  const texts = (name: string, amounts: readonly [string, string], readers: readonly Person[]) =>
    [`Title ${n} ${name}`, `Vendor ${n} ${name}`, `Notes ${n} ${name}`, `Bytes ${n} ${name}`, ...amounts].map((text) => ({ text, readers }))
  const inGroup: Person[] = ['member', 'admin', 'payer', 'legacy']
  return {
    id,
    email,
    named,
    private: secret,
    second,
    foreign,
    secrets: [
      ...texts('home', ['4321.10', '2160.55'], inGroup),
      ...[`Group ${n} home`, named.slug, `Name ${p('spare')}`].map((text) => ({ text, readers: inGroup })),
      ...texts('private', ['8765.40', '2921.80'], ['payer', 'friend']),
      ...texts('second', ['3217.30', '1608.65'], ['member']),
      ...[`Group ${n} second`, `Name ${p('second-2')}`, `${n}-second@example.com`].map((text) => ({ text, readers: ['member' as const] })),
      ...texts('foreign', ['2173.50', '1086.75'], ['stranger']),
      ...[`Group ${n} foreign`, `Name ${p('foreign-2')}`, `${n}-foreign@example.com`].map((text) => ({ text, readers: ['stranger' as const] })),
      // The email of a person is for the people of a shared group, and that of an invited person for whoever may invite.
      { text: email('admin'), readers: inGroup },
      { text: email('member'), readers: inGroup },
      { text: email('payer'), readers: [...inGroup, 'friend'] },
      { text: email('friend'), readers: ['friend', 'payer'] },
      { text: email('stranger'), readers: ['stranger'] },
      { text: email('invited'), readers: ['invited', 'admin', 'payer'] },
    ],
  }
}

// ---------- credentials ----------

/** How a caller signs in: a web session, an API key, or an agent connection that may write or only read. */
export type Login = 'session' | 'key' | 'write' | 'read'
export type Caller = { readonly person: Person | null; readonly login: Login | null; /** The credential no longer works. */ readonly dead?: 'revoked' | 'expired' }
export const callerName = (c: Caller) => (c.login === null ? 'signed out' : `${c.person}, ${c.dead ? `${c.dead} ` : ''}${c.login}`)

/** The request headers that carry a caller's credential, made on first use and kept. */
export function credentials(h: Harness) {
  const made = new Map<string, Promise<Record<string, string>>>()
  const expiredKeys: (typeof apikey.$inferSelect)[] = []
  const expiredSessions: (typeof session.$inferSelect)[] = []

  async function sessionOf(userId: string, dead: Caller['dead']) {
    return h.withDb(async (db) => {
      const { header } = await signIn(db, { userId, secret: SECRET, baseUrl: BASE })
      const token = decodeURIComponent(header.slice(header.indexOf('=') + 1)).split('.')[0] ?? ''
      if (dead === 'expired') expiredSessions.push(...(await db.update(session).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(session.token, token)).returning()))
      if (dead === 'revoked') await db.delete(session).where(eq(session.token, token))
      return { cookie: header }
    })
  }

  async function keyOf(userId: string, dead: Caller['dead']) {
    const { key, id } = await h.apiKeyWithId(userId)
    const [row] = await h.withDb(async (db) => {
      if (dead === 'revoked') await db.delete(apikey).where(eq(apikey.id, id))
      // The table sends more calls with one key than its own limit allows.
      const changes = { rateLimitEnabled: false, ...(dead === 'expired' ? { expiresAt: new Date(Date.now() - 1000) } : {}) }
      return db.update(apikey).set(changes).where(eq(apikey.id, id)).returning()
    })
    if (dead === 'expired' && row) expiredKeys.push(row)
    return { 'x-api-key': key }
  }

  async function connectionOf(userId: string, data: { write: boolean; dead: Caller['dead'] }) {
    const id = randomId()
    const scopes = ['agentsplit:read', ...(data.write ? ['agentsplit:write'] : [])]
    await h.withDb(async (db) => {
      await db.insert(oauthClient).values({ id: 'agent', clientId: CLIENT, name: 'Agent', redirectUris: ['https://agent.example/callback'] }).onConflictDoNothing()
      const now = new Date()
      // One consent of the client covers every connection of the account; each token keeps its own scopes.
      const consent = { id: `consent-${userId}`, clientId: CLIENT, userId, scopes: ['agentsplit:read', 'agentsplit:write'], createdAt: now, updatedAt: now }
      await db.insert(oauthConsent).values(consent).onConflictDoNothing()
      await db.insert(oauthConnections).values({ id, authorizationCodeId: id, userId, clientId: CLIENT, scopes, revokedAt: data.dead === 'revoked' ? now : null })
    })
    const seconds = Math.floor(Date.now() / 1000)
    const [iat, exp] = data.dead === 'expired' ? [seconds - 2 * 3600, seconds - 3600] : [seconds, seconds + DAY / 1000]
    const payload = { iss: oauthIssuer(BASE), aud: mcpResource(BASE), sub: userId, azp: CLIENT, client_id: CLIENT, scope: scopes.join(' '), iat, exp, [OAUTH_CONNECTION_CLAIM]: id }
    const { token } = await h.authApi((api) => api.signJWT({ body: { payload } }))
    return { authorization: `Bearer ${token}` }
  }

  /** Puts the expired keys and sessions back: the server deletes one when it meets it, and the next call would find an unknown one. */
  const restoreExpired = () =>
    h.withDb(async (db) => {
      if (expiredKeys.length) await db.insert(apikey).values(expiredKeys).onConflictDoNothing()
      if (expiredSessions.length) await db.insert(session).values(expiredSessions).onConflictDoNothing()
    })

  const headersOf = (w: World, caller: Caller): Promise<Record<string, string>> => {
    const { person, login, dead } = caller
    if (person === null || login === null) return Promise.resolve({})
    const userId = w.id(person)
    const name = `${userId} ${login} ${dead ?? ''}`
    const known = made.get(name)
    if (known) return known
    const fresh = login === 'session' ? sessionOf(userId, dead) : login === 'key' ? keyOf(userId, dead) : connectionOf(userId, { write: login === 'write', dead })
    made.set(name, fresh)
    return fresh
  }
  return { headersOf, restoreExpired }
}
