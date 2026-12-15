// Account deletion (src/server/account.ts deleteAccount) through the app, as
// Settings calls it. The other members' balances must not change, the person
// must show as "Deleted person" in current views and in saved history, and no
// credential of the account may still work. A failure here is silent in
// development: the app still renders, with a wrong balance or a name that the
// person asked to remove.
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deletedAccounts } from '../../db/schema/app'
import * as auth from '../../db/schema/auth'
import { deleteAccount, deleteOwnAccount } from '~/server/account'
import { accessText, recordGroupEvent } from '~/server/activity'
import { revokeInvitations } from '~/server/invitations'
import { DELETED_PERSON, deletedAccountEmail } from '~/shared/account'
import { Forbidden, NotFound } from '~/shared/api'
import { draft } from '../kit/drafts'
import { insertImportedExpense } from './history-fixtures'
import { principal, userRows } from '../kit/people'
import { signIn } from '../kit/session'
import { BASE, SECRET, startHarness, webRpc, type Harness } from './harness'

let h: Harness
const cookies: Record<string, string> = {}
const people = ['del-pa', 'del-pb', 'del-pc']
const BOB = { id: 'del-bob', name: 'Bob Builder', email: 'del-bob@example.com' }
let bobKey = ''

const rpc = async (user: string, tag: string, payload: object | null) => {
  const { exit } = await webRpc(h, { tag, cookie: cookies[user] ?? '', payload })
  if (exit._tag !== 'Success') throw new Error(`${tag}: ${JSON.stringify(exit)}`)
  return exit.value as Record<string, unknown>
}

beforeAll(async () => {
  h = await startHarness()
  for (const [id, name] of [
    ['del-alice', 'Alice'],
    [BOB.id, BOB.name],
    ['del-cara', 'Cara'],
    ['solo-dave', 'Dave'],
    ['solo-erin', 'Erin'],
    ['priv-frank', 'Frank'],
  ] as const)
    cookies[id] = (await h.account(id, { name })).cookie
  await h.group({
    id: 'del',
    name: 'Flat',
    people,
    members: [
      ['del-alice', 'del-pa', 'admin'],
      [BOB.id, 'del-pb', 'member'],
      ['del-cara', 'del-pc', 'member'],
    ],
  })
  await h.group({ id: 'solo', name: 'Trip', people: ['solo-pd', 'solo-pe'], members: [['solo-dave', 'solo-pd', 'admin'], ['solo-erin', 'solo-pe', 'member']] })
  await h.privateContext({ owner: 'priv-frank', expenseId: 'priv-expense-000000001' })
  bobKey = await h.apiKey(BOB.id)
  const now = new Date()
  await h.withDb((db) => db.insert(auth.account).values({ id: 'del-google', accountId: 'google-sub-bob', providerId: 'google', userId: BOB.id, createdAt: now, updatedAt: now }))

  // Bob pays one expense and edits it, so saved history has his name as actor, payer and share.
  await rpc(BOB.id, 'expenses.create', {
    groupId: 'del',
    expenseId: 'del-expense-000000001',
    idempotencyKey: 'del-key-0001-0000',
    expense: draft({ payer: 'del-pb', people, title: 'Groceries', amount: '90.00' }),
  })
  await rpc(BOB.id, 'expenses.update', {
    groupId: 'del',
    expenseId: 'del-expense-000000001',
    idempotencyKey: 'del-key-0002-0000',
    expectedRevision: 1,
    expense: draft({ payer: 'del-pb', people, title: 'Groceries and wine', amount: '120.00' }),
  })
  await rpc('del-alice', 'expenses.create', {
    groupId: 'del',
    expenseId: 'del-expense-000000002',
    idempotencyKey: 'del-key-0003-0000',
    expense: draft({ payer: 'del-pa', people: ['del-pa', 'del-pb'], title: 'Taxi', amount: '30.00' }),
  })
  // An expense imported from the current app: its snapshot is schemaVersion 1, with Bob in paidBy and paidFor.
  await h.tx((db) =>
    insertImportedExpense(db, {
      revisions: [
        {
          type: 'create_expense',
          time: '2025-03-04T10:00:00.000Z',
          actorName: BOB.name,
          actorUserId: BOB.id,
          snapshot: {
            id: 'del-imported-00000001',
            groupId: 'del',
            revision: 1,
            title: 'Old rent',
            amount: '20.00',
            currencyCode: 'USD',
            expenseDate: '2025-03-04',
            createdAt: '2025-03-04T10:00:00.000Z',
            categoryId: 0,
            category: null,
            paidBy: { id: 'del-pb', name: 'Name del-pb' },
            paidFor: [
              { participantId: 'del-pa', name: 'Name del-pa', shares: '1' },
              { participantId: 'del-pb', name: 'Name del-pb', shares: '1' },
            ],
            splitMode: 'EVENLY',
            isReimbursement: false,
            notes: null,
            recurrenceRule: 'NONE',
          },
        },
        // The v1 importer kept the actor's participant and name, without a user ID.
        {
          type: 'update_expense',
          time: '2025-03-05T10:00:00.000Z',
          actorName: BOB.name,
          participantId: 'del-pb',
          snapshot: {
            id: 'del-imported-00000001',
            groupId: 'del',
            revision: 2,
            title: 'Old rent',
            amount: '20.00',
            currencyCode: 'USD',
            expenseDate: '2025-03-04',
            createdAt: '2025-03-04T10:00:00.000Z',
            categoryId: 0,
            category: null,
            paidBy: { id: 'del-pb', name: 'Name del-pb' },
            paidFor: [
              { participantId: 'del-pa', name: 'Name del-pa', shares: '1' },
              { participantId: 'del-pb', name: 'Name del-pb', shares: '1' },
            ],
            splitMode: 'EVENLY',
            isReimbursement: false,
            notes: null,
            recurrenceRule: 'NONE',
          },
        },
      ],
      current: {
        kind: 'expense',
        amount: 2000n,
        splitMode: 'evenly',
        payers: [{ participantId: 'del-pb', amount: 2000n }],
        shares: [
          { participantId: 'del-pa', amount: 1000n, weight: '1' },
          { participantId: 'del-pb', amount: 1000n, weight: '1' },
        ],
      },
    }),
  )
  // Alice makes Bob an admin and a member again, so the access texts of the log name him too.
  for (const [n, role] of [[4, 'admin'], [5, 'member']] as const)
    await rpc('del-alice', 'groups.access', { idempotencyKey: `del-key-000${n}-0000`, request: { action: 'set_role', groupId: 'del', userId: BOB.id, role } })
})
afterAll(() => h.close())

type Balances = { currencies: { currency: string; balances: { participantId: string }[]; settlements: { from: string; to: string }[] }[] }
/** The balances in a fixed order: the server sorts them by name, and the name changes. */
const byId = (value: Record<string, unknown>) =>
  (value as Balances).currencies.map((c) => ({
    ...c,
    balances: c.balances.toSorted((a, b) => a.participantId.localeCompare(b.participantId)),
    settlements: c.settlements.toSorted((a, b) => `${a.from} ${a.to}`.localeCompare(`${b.from} ${b.to}`)),
  }))

/** Every place where Bob's name, participant name or email could still show. */
const leaks = (value: unknown) => {
  const text = JSON.stringify(value)
  return [BOB.name, 'Name del-pb', BOB.email].filter((s) => text.includes(s))
}

describe('deleting an account', () => {
  let balancesBefore: Record<string, unknown>
  let deleted: Record<string, unknown>

  beforeAll(async () => {
    balancesBefore = await rpc('del-alice', 'balances.list', { groupId: 'del' })
    expect(leaks(await rpc('del-alice', 'history.activities', { groupId: 'del', limit: 50 }))).not.toEqual([])
    deleted = await rpc(BOB.id, 'account.delete', null)
  })

  it('reports the groups it left and keeps every balance', async () => {
    expect(deleted).toEqual({ deleted: true, groupsLeft: 1, appleSignIn: 'none' })
    expect(byId(await rpc('del-alice', 'balances.list', { groupId: 'del' }))).toEqual(byId(balancesBefore))
    expect(byId(await rpc('del-cara', 'balances.list', { groupId: 'del' }))).toEqual(byId(balancesBefore))
  })

  it('shows "Deleted person" in the group, the expense, the log and saved revisions', async () => {
    const group = await rpc('del-alice', 'groups.get', { groupId: 'del' })
    expect(group['participants']).toContainEqual({ id: 'del-pb', name: DELETED_PERSON, deletedAt: null })
    const expense = await rpc('del-alice', 'expenses.get', { groupId: 'del', expenseId: 'del-expense-000000001' })
    expect(leaks(expense)).toEqual([])

    const log = await rpc('del-alice', 'history.activities', { groupId: 'del', limit: 50 })
    expect(leaks(log)).toEqual([])
    const activities = log['activities'] as { type: string; actorName: string | null; participantId: string | null }[]
    expect(activities.filter((a) => a.type === 'create_expense' || a.type === 'update_expense').map((a) => a.actorName)).toEqual(
      expect.arrayContaining([DELETED_PERSON, 'Alice']),
    )
    expect(activities.find((a) => a.type === 'leave_group')).toMatchObject({ actorName: DELETED_PERSON, participantId: 'del-pb' })

    const first = await rpc('del-alice', 'history.expense', { groupId: 'del', expenseId: 'del-expense-000000001', revision: 1 })
    expect(first['expense']).toMatchObject({ amount: '90.00', payers: [{ participantId: 'del-pb', name: DELETED_PERSON, amount: '90.00' }] })
    expect(leaks(first)).toEqual([])
    expect(leaks(await rpc('del-alice', 'history.expenses', { groupId: 'del', asOf: new Date().toISOString(), filter: {}, limit: 50 }))).toEqual([])
    const imported = await rpc('del-alice', 'history.expense', { groupId: 'del', expenseId: 'del-imported-00000001', revision: 1 })
    expect(imported['expense']).toMatchObject({ schemaVersion: 1, payers: [{ participantId: 'del-pb', name: DELETED_PERSON }] })
  })

  it('renames the person in the JSON export, also in snapshots stored by the current app', async () => {
    const download = await h.fetch(new Request(`${BASE}/groups/del/expenses/export/json`, { headers: { cookie: cookies['del-alice'] ?? '' } }))
    expect(download.status).toBe(200)
    const body = await download.text()
    expect(leaks(body)).toEqual([])
    expect(body).toContain(`"paidBy":{"id":"del-pb","name":"${DELETED_PERSON}"}`)
  })

  it('leaves no session, API key or Google sign-in that works', async () => {
    const { exit } = await webRpc(h, { tag: 'session.me', cookie: cookies[BOB.id] ?? '', payload: null })
    expect(exit).toEqual({ _tag: 'Success', value: null })
    await expect(h.mcp.ok({ name: 'list_groups', headers: { 'x-api-key': bobKey } })).rejects.toThrow(/401/)
    const rows = await h.withDb(async (db) => ({
      sessions: await db.select().from(auth.session).where(eq(auth.session.userId, BOB.id)),
      accounts: await db.select().from(auth.account).where(eq(auth.account.userId, BOB.id)),
      keys: await db.select().from(auth.apikey).where(eq(auth.apikey.referenceId, BOB.id)),
      user: await db.select().from(auth.user).where(eq(auth.user.id, BOB.id)),
      tombstone: await db.select().from(deletedAccounts).where(eq(deletedAccounts.userId, BOB.id)),
    }))
    expect(rows).toMatchObject({ sessions: [], accounts: [], keys: [], user: [{ name: DELETED_PERSON, email: deletedAccountEmail(BOB.id), emailVerified: false, image: null }] })
    expect(rows.tombstone).toHaveLength(1)
  })

  it('lets the same Google email sign up again as a new, empty account', async () => {
    // Better Auth finds a Google user by its account row, then by email; neither points at the deleted account now.
    await h.withDb((db) => db.insert(auth.user).values(userRows([{ userId: 'del-bob-again', name: BOB.name, email: BOB.email }], { verified: true })))
    const again = (await h.withDb((db) => signIn(db, { userId: 'del-bob-again', secret: SECRET, baseUrl: BASE }))).header
    const { exit } = await webRpc(h, { tag: 'groups.list', cookie: again, payload: null })
    expect(exit).toEqual({ _tag: 'Success', value: [] })
  })

  it('refuses to delete the same account twice', async () => {
    await expect(h.tx((db) => deleteAccount(db, { userId: BOB.id }))).rejects.toMatchObject({ _tag: 'Invalid', reason: 'state' })
  })
})

describe('deleting an account that joined after a revoked invitation', () => {
  /**
   * Admin `ann` invites participant `<group>-pg` for `<group>-gina`, revokes the invitation, invites again, and Gina
   * joins and deletes her account. Returns the texts of the group's log, other than its creation, before and after.
   * `legacy`: the revoke row has no participant, as an earlier writer stored it.
   */
  const joinAfterRevoke = async (data: { group: string; legacy: boolean }) => {
    const ann = `${data.group}-ann`
    const gina = `${data.group}-gina`
    cookies[ann] = (await h.account(ann, { name: 'Ann' })).cookie
    cookies[gina] = (await h.account(gina, { name: 'Gina Gale' })).cookie
    await h.group({ id: data.group, people: [`${data.group}-pa`, `${data.group}-pg`], members: [[ann, `${data.group}-pa`, 'admin']] })
    const access = (key: number, request: object) => rpc(ann, 'groups.access', { idempotencyKey: `${data.group}-key-000${key}-0000`, request })
    const invite = (key: number) => access(key, { action: 'invite', groupId: data.group, email: `${gina}@example.com`, participantId: `${data.group}-pg` })
    const first = (await invite(1))['invitation'] as { id: string }
    if (data.legacy)
      // The same revoke as the earlier writer made it: its log row names the participant but does not link it.
      await h.tx(async (db) => {
        const [row] = await revokeInvitations(db, { groupId: data.group, invitationId: first.id })
        await recordGroupEvent(db, {
          groupId: data.group,
          principal: principal(ann),
          type: 'update_group',
          data: accessText.invitation({ action: 'revoked', participantName: row?.participantName ?? '' }),
        })
      })
    else await access(2, { action: 'revoke_invitation', groupId: data.group, invitationId: first.id })
    const second = (await invite(3))['invitation'] as { url: string }
    await rpc(gina, 'groups.access', { idempotencyKey: `${data.group}-key-0004-0000`, request: { action: 'join', shareUrl: second.url } })
    const texts = async () =>
      ((await rpc(ann, 'history.activities', { groupId: data.group, limit: 50 }))['activities'] as { type: string; data: string }[])
        .filter((a) => a.type !== 'create_group')
        .map((a) => a.data)
    const before = await texts()
    await rpc(gina, 'account.delete', null)
    return { before, after: await texts() }
  }
  const named = (texts: string[]) => texts.filter((t) => t.includes('Name ') || t.includes('Gina'))

  it('shows "Deleted person" in both invitation texts and the join', async () => {
    const { before, after } = await joinAfterRevoke({ group: 'rev', legacy: false })
    expect(before).toEqual(expect.arrayContaining(['Invitation revoked for Name rev-pg', 'Gina Gale joined']))
    expect(named(after)).toEqual([])
    expect(after).toEqual(expect.arrayContaining([`Invitation revoked for ${DELETED_PERSON}`, `Invitation created for ${DELETED_PERSON}`, `${DELETED_PERSON} joined`]))
  })

  it('drops the name of a revoke that an earlier writer stored without its participant', async () => {
    const { before, after } = await joinAfterRevoke({ group: 'leg', legacy: true })
    expect(before).toContain('Invitation revoked for Name leg-pg')
    expect(named(after)).toEqual([])
    expect(after).toContain('Invitation revoked')
  })
})

describe('refusals', () => {
  it('refuses the only admin of a group with other members, and changes nothing', async () => {
    const { exit } = await webRpc(h, { tag: 'account.delete', cookie: cookies['solo-dave'] ?? '', payload: null })
    expect(JSON.stringify(exit)).toContain('You are the only admin of “Trip”. Make another member an admin first.')
    expect(await rpc('solo-dave', 'session.me', null)).toMatchObject({ userId: 'solo-dave', name: 'Dave' })
    expect(await rpc('solo-erin', 'groups.get', { groupId: 'solo' })).toMatchObject({ participants: expect.arrayContaining([{ id: 'solo-pd', name: 'Dave', deletedAt: null }]) })
  })

  it('deletes an account whose only group is a private context', async () => {
    expect(await rpc('priv-frank', 'account.delete', null)).toEqual({ deleted: true, groupsLeft: 1, appleSignIn: 'none' })
  })

  it('refuses an agent or an API key', async () => {
    for (const caller of [principal('solo-erin', { source: 'agent' }), principal('solo-erin', { agentKeyId: 'key-1' })])
      await expect(h.tx((db) => deleteOwnAccount(db, { principal: caller }))).rejects.toBeInstanceOf(Forbidden)
    expect(await rpc('solo-erin', 'session.me', null)).toMatchObject({ userId: 'solo-erin' })
  })

  it('refuses an account that does not exist', async () => {
    await expect(h.tx((db) => deleteAccount(db, { userId: 'nobody' }))).rejects.toBeInstanceOf(NotFound)
  })
})
