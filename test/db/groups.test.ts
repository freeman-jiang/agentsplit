// Groups and access against a real database: settings, people, slugs,
// invitations and membership changes. Item IDs refer to docs/history/v2/PARITY.md.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { activities, groups, invitations, memberships } from '../../db/schema/app'
import { user } from '../../db/schema/auth'
import { eq, sql } from 'drizzle-orm'
import { accountBalances, listBalances } from '~/server/balances'
import { makeDb } from '~/server/core/db'
import { sha256Hex } from '~/server/core/ids'
import {
  changeAccess,
  createGroup,
  deletePerson,
  getGroupDetails,
  listDirectory,
  previewInvitation,
  updateGroup,
} from '~/server/groups'
import { exportJson } from '~/server/export'
import { listFeed } from '~/server/feed'
import { listActivities } from '~/server/history'
import { createExpense, getGroup, updateExpense } from '~/server/ledger'
import { ID_IS_GROUP_URL, requireMember, type Principal } from '~/server/core/access'
import { statsOverview } from '~/server/stats'
import { GROUP_DENIED } from '~/shared/errors'
import { LIMITS } from '~/shared/limits'
import { testDatabase, type TestDatabase } from '../kit/database'
import { draft } from '../kit/drafts'
import { counter, id21 } from '../kit/ids'
import { principal, userRows } from '../kit/people'
import { createPrivateContext } from '../kit/seed'
import { scheduledRun } from '../kit/recurring'
import { waitFor } from '../kit/wait'

let database: TestDatabase
// Invitation links name this origin; the join checks refuse links of any other.
const BASE = 'https://agentsplit.test'

// Each test has its own Alice, so the groups it creates stay under the fair-use cap (test/db/limits.test.ts tests the cap).
const nextAlice = counter('alice')
let alice: Principal
const bob = principal('bob', { name: 'Bob' })
const cara = principal('cara', { name: 'Cara' })
const mallory = principal('mallory', { name: 'Mallory' })

const key = counter('key')

const create = (principal: Principal, group: Partial<Parameters<typeof createGroup>[1]['group']> = {}, groupId: string | null = null) =>
  database.tx((db) =>
    createGroup(db, {
      principal,
      baseUrl: BASE,
      groupId,
      idempotencyKey: key(),
      group: { name: 'Home', slug: null, information: '', defaultCurrency: 'USD', participants: [], ...group },
    }),
  )
const details = (principal: Principal, groupId: string) => database.tx((db) => getGroupDetails(db, { principal, groupId }))
const update = (principal: Principal, groupId: string, expectedRevision: number, changes: Parameters<typeof updateGroup>[1]['changes']) =>
  database.tx((db) => updateGroup(db, { principal, groupId, expectedRevision, idempotencyKey: key(), changes }))
const access = (principal: Principal, request: Parameters<typeof changeAccess>[1]['request']) =>
  database.tx((db) => changeAccess(db, { principal, baseUrl: BASE, idempotencyKey: key(), request }))
const remove = (principal: Principal, groupId: string, expectedRevision: number, participantId: string) =>
  database.tx((db) => deletePerson(db, { principal, groupId, expectedRevision, idempotencyKey: key(), participantId }))
const privateContext = (owner: Principal, expenseId: string) => database.tx((tx) => createPrivateContext(tx, { owner, expenseId, baseUrl: BASE }))

/** Creates a group with Bob as a named participant and invites and joins Bob. */
async function groupWithBob(slug: string | null = null) {
  const g = await create(alice, { name: 'Shared', slug, participants: [{ name: 'Bob placeholder' }, { name: 'Dana' }] })
  const d = await details(alice, g.id)
  const bobPerson = d.people.find((p) => p.name === 'Bob placeholder')!
  const invite = await access(alice, { action: 'invite', groupId: g.id, email: ' BOB@example.com ', participantId: bobPerson.id })
  await access(bob, { action: 'join', shareUrl: invite.invitation!.url! })
  return { group: g, bobPerson, invite }
}

beforeAll(async () => {
  database = await testDatabase()
  await database.tx((db) => db.insert(user).values(userRows([bob, cara, mallory], { verified: true })))
})
beforeEach(async () => {
  alice = principal(nextAlice(), { name: 'Alice Admin' })
  await database.tx((db) => db.insert(user).values(userRows([alice], { verified: true })))
})
afterAll(async () => {
  await database.close()
})

describe('creating groups', () => {
  it('adds the creator as the bound admin, starts at revision 1 and logs the creation (P-GROUP-27, -28, -29, -39, -40)', async () => {
    const g = await create(alice, { name: 'Flat' })
    expect(g.revision).toBe(1)
    const d = await details(alice, g.id)
    expect(d.role).toBe('admin')
    expect(d.people).toHaveLength(1)
    expect(d.people[0]).toMatchObject({ name: 'Alice Admin', status: 'joined', role: 'admin', email: alice.email, reserved: true })
    expect(d.participantId).toBe(d.people[0]!.id)
    const log = await database.tx((db) => db.select().from(activities).where(eq(activities.groupId, g.id)).orderBy(activities.sequence))
    expect(log).toEqual([expect.objectContaining({ type: 'create_group', data: 'Flat', groupRevision: 1, actorUserId: alice.userId })])
    expect(log[0]!.snapshot).toMatchObject({ schemaVersion: 2, kind: 'group', group: { name: 'Flat', revision: 1 } })
  })

  it('names the creator "Member" when the account name is empty, and cuts long names to LIMITS.nameMax characters (P-GROUP-27, -30)', async () => {
    const blank = await create({ ...cara, name: '   ' })
    expect((await details(cara, blank.id)).people[0]?.name).toBe('Cara') // the verified account name is the display name
    const [row] = await database.tx((db) => db.execute<{ name: string }>(sql`SELECT name FROM participants WHERE group_id = ${blank.id}`).then((r) => r.rows))
    expect(row?.name).toBe('Member')
    const long = await create({ ...cara, name: 'x'.repeat(80) })
    const [p] = await database.tx((db) => db.execute<{ name: string }>(sql`SELECT name FROM participants WHERE group_id = ${long.id}`).then((r) => r.rows))
    expect(p?.name).toHaveLength(LIMITS.nameMax)
  })

  it('refuses duplicate participant names, including the creator name (P-GROUP-31)', async () => {
    await expect(create(alice, { participants: [{ name: 'Alice Admin' }] })).rejects.toMatchObject({ _tag: 'Invalid', message: expect.stringContaining('distinct name') })
    await expect(create(alice, { participants: [{ name: 'Kim' }, { name: 'Kim' }] })).rejects.toMatchObject({ _tag: 'Invalid' })
  })

  it('accepts a caller-chosen ID once (P-GROUP-38)', async () => {
    const chosen = id21('chosen', 1)
    await create(alice, {}, chosen)
    await expect(create(alice, {}, chosen)).rejects.toMatchObject({ _tag: 'Invalid', field: 'groupId' })
  })

  it('returns the stored result when a create is retried with the same key', async () => {
    const k = key()
    const input = { name: 'Retry', slug: null, information: '', defaultCurrency: 'USD' as const, participants: [] }
    const first = await database.tx((db) => createGroup(db, { principal: alice, baseUrl: BASE, groupId: null, idempotencyKey: k, group: input }))
    const again = await database.tx((db) => createGroup(db, { principal: alice, baseUrl: BASE, groupId: null, idempotencyKey: k, group: input }))
    expect(again).toEqual(first)
  })
})

describe('slugs', () => {
  it('normalizes, validates and reserves slugs (P-GROUP-92, -93, -94)', async () => {
    const g = await create(alice, { slug: '  My-Flat ' })
    expect(g.slug).toBe('my-flat')
    await expect(create(alice, { slug: 'ab' })).rejects.toMatchObject({ _tag: 'Invalid', field: 'slug' })
    await expect(create(alice, { slug: '-flat' })).rejects.toMatchObject({ _tag: 'Invalid', field: 'slug' })
    await expect(create(alice, { slug: 'Settings' })).rejects.toMatchObject({ _tag: 'Invalid', message: 'This URL is reserved.' })
    await expect(create(alice, { slug: 'mcp' })).rejects.toMatchObject({ _tag: 'Invalid', field: 'slug', message: 'This URL is reserved.' })
    await expect(create(alice, { slug: 'MCP' })).rejects.toMatchObject({ _tag: 'Invalid', field: 'slug', message: 'This URL is reserved.' })
    await expect(update(alice, g.id, 1, { slug: 'mcp' })).rejects.toMatchObject({ _tag: 'Invalid', field: 'slug', message: 'This URL is reserved.' })
  })

  it('refuses a slug in use by another group (P-GROUP-95)', async () => {
    await create(alice, { slug: 'taken-slug' })
    await expect(create(bob, { slug: 'taken-slug' })).rejects.toMatchObject({ _tag: 'Invalid', message: 'This group URL is already in use.' })
  })

  it('lets exactly one of two concurrent creates claim a slug (P-GROUP-96)', async () => {
    const claim = (principal: Principal) =>
      database.tx((db) =>
        createGroup(db, { principal, baseUrl: BASE, groupId: null, idempotencyKey: key(), group: { name: 'Race', slug: 'race-slug', information: '', defaultCurrency: 'USD', participants: [] } }),
      )
    const results = await Promise.allSettled([claim(alice), claim(bob)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { _tag: 'Invalid', field: 'slug' } })
  })

  it('resolves slugs case-insensitively, frees a changed slug and removes slugs (P-GROUP-97)', async () => {
    const g = await create(alice, { slug: 'our-flat-test' })
    expect((await getGroupBy(alice, 'Our-Flat-Test')).id).toBe(g.id)
    const renamed = await update(alice, g.id, 1, { slug: 'new-home' })
    expect(renamed).toEqual({ id: g.id, slug: 'new-home', revision: 2 })
    // The old slug names no group, as an unknown one does.
    await expect(getGroupBy(alice, 'our-flat-test')).rejects.toMatchObject({ _tag: 'Forbidden' })
    const removed = await update(alice, 'new-home', 2, { slug: '' })
    expect(removed.slug).toBeNull()
    await expect(getGroupBy(alice, 'new-home')).rejects.toMatchObject({ _tag: 'Forbidden' })
    // Anyone can claim a freed slug, and it then names their group.
    const other = await create(bob, { slug: 'our-flat-test' })
    expect((await getGroupBy(bob, 'our-flat-test')).id).toBe(other.id)
    await expect(getGroupBy(alice, 'our-flat-test')).rejects.toMatchObject({ _tag: 'Forbidden' })
  })

  it('reads nothing of a group through a slug it gave up, in any case', async () => {
    const g = await create(alice, { slug: 'old-flat', participants: [{ name: 'Kim' }] })
    const [me, kim] = (await details(alice, g.id)).people
    const expense = draft({ payer: me!.id, people: [me!.id, kim!.id], title: 'Dinner', amount: '10.00' })
    await database.tx((db) => createExpense(db, { principal: alice, groupId: g.id, expenseId: `exp-${g.id}`, idempotencyKey: key(), expense }))
    await update(alice, g.id, 1, { slug: 'new-flat' })
    const ref = 'OLD-Flat'
    const denied = { _tag: 'Forbidden' }
    await expect(database.tx((db) => listActivities(db, { principal: alice, groupId: ref, limit: 10 }))).rejects.toMatchObject(denied)
    await expect(database.tx((db) => statsOverview(db, { principal: alice, groupId: ref }))).rejects.toMatchObject(denied)
    await expect(database.tx((db) => exportJson(db, { principal: alice, groupId: ref }))).rejects.toMatchObject(denied)
    await expect(database.tx((db) => listBalances(db, { principal: alice, groupId: ref }))).rejects.toMatchObject(denied)
    await expect(database.tx((db) => accountBalances(db, { principal: alice, scope: [{ groupId: ref }] }))).rejects.toMatchObject(denied)
    // The feed filters by the groups a reference names: none here.
    expect((await database.tx((db) => listFeed(db, { principal: alice, filter: { groupId: ref }, cursor: null, limit: 10 }))).expenses).toEqual([])
    // The current slug, in any case, still reads it.
    expect((await database.tx((db) => statsOverview(db, { principal: alice, groupId: 'New-Flat' }))).total).toBe('10.00')
  })

  it('does not grant access through a slug (P-GROUP-103, P-ACCESS-09)', async () => {
    await create(alice, { slug: 'private-flat' })
    await expect(getGroupBy(mallory, 'private-flat')).rejects.toMatchObject({ _tag: 'Forbidden' })
    await expect(details(mallory, 'private-flat')).rejects.toMatchObject({ _tag: 'Forbidden' })
  })

  // A reference names one group: a new ID must not be a reference that already resolves.
  it('refuses a new group ID that is a current slug, in any case, keeps the slug on its group, and accepts a freed slug', async () => {
    const g = await create(alice, { slug: 'old-shared-flat-house' })
    await update(alice, g.id, 1, { slug: 'our-shared-flat-house' })
    for (const id of ['our-shared-flat-house', 'Our-Shared-Flat-House']) {
      await expect(create(mallory, {}, id), id).rejects.toMatchObject({ _tag: 'Invalid', field: 'groupId', message: ID_IS_GROUP_URL })
      expect((await getGroupBy(alice, id)).id, id).toBe(g.id)
    }
    expect(await create(mallory, {}, 'old-shared-flat-house')).toMatchObject({ id: 'old-shared-flat-house' })
  })

  it('refuses a slug create that overlaps an uncommitted create with that text as its ID', async () => {
    const text = 'race-target-slug-xyz1'
    const written = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    // The ID create checks and writes, then stays open until the slug create waits for the same text.
    const byId = database.tx(async (db) => {
      const created = await createGroup(db, { principal: alice, baseUrl: BASE, groupId: text, idempotencyKey: key(), group: { name: 'By ID', slug: null, information: '', defaultCurrency: 'USD', participants: [] } })
      written.resolve()
      await release.promise
      return created
    })
    await written.promise
    const bySlug = create(bob, { slug: text })
    const waiting = sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
    await waitFor(async () => (await database.tx((db) => db.execute<{ n: number }>(waiting))).rows[0]?.n === 1, { what: 'the slug create to wait for the ID create' })
    release.resolve()
    const [id, slug] = await Promise.allSettled([byId, bySlug])
    expect(id).toMatchObject({ status: 'fulfilled', value: { id: text } })
    expect(slug).toMatchObject({ status: 'rejected', reason: { _tag: 'Invalid', field: 'slug' } })
    expect((await getGroupBy(alice, text)).id).toBe(text)
  })

  it('refuses a slug that is another group’s ID, named or private', async () => {
    const named = id21('flat', 7)
    await create(alice, {}, named)
    const mixedCase = 'Our-Shared-Flat-Hous1'
    await create(alice, {}, mixedCase)
    const privateId = await privateContext(cara, id21('ctx', 7))
    const mine = await create(bob)
    for (const taken of [named, mixedCase.toLowerCase(), privateId]) {
      await expect(create(bob, { slug: taken }), taken).rejects.toMatchObject({ _tag: 'Invalid', field: 'slug' })
      await expect(update(bob, mine.id, 1, { slug: taken }), taken).rejects.toMatchObject({ _tag: 'Invalid', field: 'slug' })
    }
    expect((await getGroupBy(alice, named)).id).toBe(named)
  })
})

const getGroupBy = (principal: Principal, ref: string) => database.tx((db) => getGroup(db, { principal, groupId: ref }))

describe('settings', () => {
  it('lets only admins change settings (P-GROUP-64)', async () => {
    const { group } = await groupWithBob()
    await expect(update(bob, group.id, 1, { name: 'Mine now' })).rejects.toMatchObject({ _tag: 'Forbidden', message: 'Only group admins can edit group settings' })
  })

  it('applies partial changes, bumps the revision and logs each change (P-GROUP-63, -67, -68, -75)', async () => {
    const g = await create(alice, { name: 'Before', information: 'Keep me' })
    const result = await update(alice, g.id, 1, { name: 'After', defaultCurrency: 'JPY' })
    expect(result.revision).toBe(2)
    const d = await details(alice, g.id)
    expect(d).toMatchObject({ name: 'After', information: 'Keep me', defaultCurrency: 'JPY', revision: 2 })
    const log = await database.tx((db) => db.select().from(activities).where(eq(activities.groupId, g.id)).orderBy(activities.sequence))
    expect(log.map((a) => [a.type, a.groupRevision])).toEqual([
      ['create_group', 1],
      ['update_group', 2],
    ])
  })

  it('leaves the revision alone for an empty change (P-GROUP-69)', async () => {
    const g = await create(alice)
    expect(await update(alice, g.id, 1, {})).toMatchObject({ revision: 1 })
  })

  it('refuses a stale revision (P-GROUP-66)', async () => {
    const g = await create(alice)
    await update(alice, g.id, 1, { name: 'One' })
    await expect(update(alice, g.id, 1, { name: 'Two' })).rejects.toMatchObject({ _tag: 'Conflict', currentRevision: 2 })
  })

  it('keeps existing expenses unchanged when the default currency changes (P-GROUP-63)', async () => {
    const g = await create(alice, { participants: [{ name: 'Kim' }] })
    const d = await details(alice, g.id)
    const [me, kim] = d.people
    const expense = draft({ payer: me!.id, people: [me!.id, kim!.id], title: 'Dinner', amount: '10.00' })
    await database.tx((db) => createExpense(db, { principal: alice, groupId: g.id, expenseId: `exp-${g.id}`, idempotencyKey: key(), expense }))
    await update(alice, g.id, 1, { defaultCurrency: 'EUR' })
    const after = await getGroupBy(alice, g.id)
    expect(after.defaultCurrency).toBe('EUR')
    const { currencies } = await database.tx((db) => listBalances(db, { principal: alice, groupId: g.id }))
    expect(currencies.find((c) => c.currency === 'USD')?.balances.map((b) => b.net).sort()).toEqual(['-5.00', '5.00'])
  })

})

describe('people', () => {
  it('adds and renames people, and refuses a list that leaves one out (P-GROUP-82, -83)', async () => {
    const g = await create(alice, { participants: [{ name: 'Kim' }] })
    const [me, kim] = (await details(alice, g.id)).people
    await update(alice, g.id, 1, { participants: [{ id: me!.id, name: me!.name }, { id: kim!.id, name: 'Kimberly' }, { name: 'Lee' }] })
    const after = await details(alice, g.id)
    expect(after.people.map((p) => p.name)).toEqual(['Alice Admin', 'Kimberly', 'Lee'])
    // Leaving a person out never deletes them; deletePerson does.
    await expect(update(alice, g.id, 2, { participants: [{ id: me!.id, name: me!.name }, { id: kim!.id, name: 'Kimberly' }] })).rejects.toMatchObject({
      _tag: 'Invalid',
      reason: 'state',
      message: 'Lee is missing from the list. To remove a person, delete them instead.',
    })
    expect((await details(alice, g.id)).people.map((p) => p.name)).toEqual(['Alice Admin', 'Kimberly', 'Lee'])
  })

  it('refuses renaming bound or invited people (P-GROUP-71)', async () => {
    const { group, bobPerson } = await groupWithBob()
    const people = (await details(alice, group.id)).people
    const renamed = people.map((p) => ({ id: p.id, name: p.id === bobPerson.id ? 'Robert' : p.name }))
    await expect(update(alice, group.id, 1, { participants: renamed })).rejects.toMatchObject({ message: expect.stringContaining('cannot be renamed') })
  })

  it('renames a person whose invitation was revoked or expired', async () => {
    const g = await create(alice, { participants: [{ name: 'Sam' }, { name: 'Tess' }] })
    const [me, sam, tess] = (await details(alice, g.id)).people
    const invited = await access(alice, { action: 'invite', groupId: g.id, email: 'sam@example.com', participantId: sam!.id })
    await access(alice, { action: 'revoke_invitation', groupId: g.id, invitationId: invited.invitation!.id })
    await access(alice, { action: 'invite', groupId: g.id, email: 'tess@example.com', participantId: tess!.id })
    expect((await details(alice, g.id)).people.map((p) => [p.name, p.reserved])).toEqual([['Alice Admin', true], ['Sam', false], ['Tess', true]])
    await database.tx((db) => db.update(invitations).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invitations.participantId, tess!.id)))
    const list = [{ id: me!.id, name: me!.name }, { id: sam!.id, name: 'Samantha' }, { id: tess!.id, name: 'Tessa' }]
    await update(alice, g.id, 1, { participants: list })
    expect((await details(alice, g.id)).people.map((p) => p.name)).toEqual(['Alice Admin', 'Samantha', 'Tessa'])
  })

  it('refuses IDs from another group and new names that repeat (P-GROUP-70, -72)', async () => {
    const a = await create(alice, { participants: [{ name: 'Kim' }] })
    const b = await create(alice, { participants: [{ name: 'Lee' }] })
    const lee = (await details(alice, b.id)).people[1]!
    const people = (await details(alice, a.id)).people.map((p) => ({ id: p.id, name: p.name }))
    await expect(update(alice, a.id, 1, { participants: [...people, { id: lee.id, name: 'Lee' }] })).rejects.toMatchObject({
      message: expect.stringContaining('must belong to this group'),
    })
    await expect(update(alice, a.id, 1, { participants: [...people, { name: 'Kim' }] })).rejects.toMatchObject({ message: expect.stringContaining('already called Kim') })
  })

  it('refuses settings edits of a private expense context (P-GROUP-74)', async () => {
    const context = await privateContext(alice, 'private-settings')
    const [row] = await database.tx((db) => db.select({ revision: groups.revision }).from(groups).where(eq(groups.id, context)))
    await expect(update(alice, context, row?.revision ?? 0, { name: 'Renamed' })).rejects.toMatchObject({ message: expect.stringContaining('A private expense is not a named group') })
  })
})

describe('deleting people', () => {
  const expenseId = counter('del-expense')
  const addExpense = (principal: Principal, groupId: string, expense: Parameters<typeof createExpense>[1]['expense']) =>
    database.tx((db) => createExpense(db, { principal, groupId, expenseId: expenseId(), idempotencyKey: key(), expense }))
  const usd = async (groupId: string) =>
    (await database.tx((db) => listBalances(db, { principal: alice, groupId }))).currencies.find((c) => c.currency === 'USD')

  it('deletes a joined member with expenses: access ends, and expenses, balances and the log keep them', async () => {
    const { group, bobPerson } = await groupWithBob()
    const me = (await details(alice, group.id)).participantId!
    const dinner = await addExpense(alice, group.id, draft({ payer: me, people: [me, bobPerson.id], title: 'Dinner', amount: '30.00' }))
    const before = await details(alice, group.id)

    const written = await remove(alice, group.id, before.revision, bobPerson.id)
    expect(written).toEqual({ id: group.id, slug: null, revision: before.revision + 1 })

    // Access ends at once.
    await expect(database.tx((db) => requireMember(db, { principal: bob, groupId: group.id }))).rejects.toMatchObject({ message: GROUP_DENIED })
    const after = await details(alice, group.id)
    expect(after.people.find((p) => p.id === bobPerson.id)).toMatchObject({ name: 'Bob', status: 'none', inExpenses: true, deletedAt: expect.any(String) })
    expect(after.members.map((m) => m.userId)).toEqual([alice.userId])
    // Every current view still names them, marked as deleted.
    const people = (await database.tx((db) => getGroup(db, { principal: alice, groupId: group.id }))).participants
    expect(people.find((p) => p.id === bobPerson.id)).toEqual({ id: bobPerson.id, name: 'Bob', deletedAt: expect.any(String) })

    // The balance stays open, and a payment settles it.
    const open = await usd(group.id)
    expect(open?.balances.find((b) => b.participantId === bobPerson.id)?.net).toBe('-15.00')
    expect(open?.settlements).toEqual([{ from: bobPerson.id, to: me, amount: '15.00' }])
    await expect(addExpense(alice, group.id, draft({ payer: me, people: [me, bobPerson.id], title: 'Lunch' }))).rejects.toMatchObject({
      _tag: 'Invalid',
      message: 'Bob was deleted from this group, so an expense cannot add them.',
    })
    // An expense that already names them can still be edited.
    const edited = await database.tx((db) =>
      updateExpense(db, { principal: alice, groupId: group.id, expenseId: dinner.id, expectedRevision: dinner.revision, idempotencyKey: key(), expense: draft({ payer: me, people: [me, bobPerson.id], title: 'Dinner out', amount: '30.00' }) }),
    )
    expect(edited.title).toBe('Dinner out')
    await addExpense(alice, group.id, draft({ kind: 'payment', title: 'Payment', payer: bobPerson.id, people: [me], amount: '15.00' }))
    const settled = await usd(group.id)
    expect(settled?.balances.map((b) => b.participantId)).toEqual([me, before.people.find((p) => p.name === 'Dana')!.id])
    expect(settled?.settlements).toEqual([])

    // The log names the deletion, and the saved group settings leave them out.
    const page = await database.tx((db) => listActivities(db, { principal: alice, groupId: group.id, limit: 20 }))
    const event = page.activities.find((a) => a.data === 'Bob deleted from the group')
    expect(event).toMatchObject({ type: 'update_group', participantId: bobPerson.id, actorName: 'Alice Admin' })
    expect(event?.snapshot).toMatchObject({ _tag: 'group', group: { participants: [{ name: 'Alice Admin' }, { name: 'Dana' }] } })
  })

  it('deletes placeholders whose invitation was revoked or is still open, and revokes the open one', async () => {
    const g = await create(alice, { participants: [{ name: 'Sam' }, { name: 'Tess' }] })
    const [, sam, tess] = (await details(alice, g.id)).people
    const revoked = await access(alice, { action: 'invite', groupId: g.id, email: 'sam@example.com', participantId: sam!.id })
    await access(alice, { action: 'revoke_invitation', groupId: g.id, invitationId: revoked.invitation!.id })
    const pending = await access(alice, { action: 'invite', groupId: g.id, email: 'tess@example.com', participantId: tess!.id })

    await remove(alice, g.id, 1, sam!.id)
    await remove(alice, g.id, 2, tess!.id)
    const after = await details(alice, g.id)
    expect(after.people.filter((p) => p.deletedAt === null).map((p) => p.name)).toEqual(['Alice Admin'])
    expect(after.invitations).toEqual([])
    const [row] = await database.tx((db) => db.select({ revokedAt: invitations.revokedAt }).from(invitations).where(eq(invitations.id, pending.invitation!.id)))
    expect(row?.revokedAt).toBeInstanceOf(Date)
    const directory = await database.tx((db) => listDirectory(db, { principal: alice, offset: 0 }))
    expect(directory.groups.find((d) => d.id === g.id)?.participantCount).toBe(1)
  })

  it('lets any admin delete any other person, and refuses members, yourself, stale revisions and private expenses', async () => {
    const { group, bobPerson } = await groupWithBob()
    const d = await details(alice, group.id)
    const dana = d.people.find((p) => p.name === 'Dana')!
    await expect(remove(bob, group.id, d.revision, dana.id)).rejects.toMatchObject({ _tag: 'Forbidden', message: 'Only group admins can delete people' })
    await expect(remove(alice, group.id, d.revision, d.participantId!)).rejects.toMatchObject({ _tag: 'Invalid', message: 'You cannot delete yourself. Leave the group instead.' })
    await expect(remove(alice, group.id, d.revision + 1, dana.id)).rejects.toMatchObject({ _tag: 'Conflict', currentRevision: d.revision })
    await remove(alice, group.id, d.revision, dana.id)
    await expect(remove(alice, group.id, d.revision + 1, dana.id)).rejects.toMatchObject({ _tag: 'Invalid', message: 'Dana is already deleted.' })
    // A second admin may delete the first one.
    await access(alice, { action: 'set_role', groupId: group.id, userId: bob.userId, role: 'admin' })
    await remove(bob, group.id, d.revision + 1, d.participantId!)
    expect((await details(bob, group.id)).members.map((m) => [m.userId, m.role])).toEqual([[bob.userId, 'admin']])
    expect((await details(bob, group.id)).people.find((p) => p.id === bobPerson.id)?.deletedAt).toBeNull()

    const context = await privateContext(alice, 'private-delete')
    const contextDetails = await details(alice, context)
    const friend = contextDetails.people.find((p) => p.id !== contextDetails.participantId)!
    const [row] = await database.tx((db) => db.select({ revision: groups.revision }).from(groups).where(eq(groups.id, context)))
    await expect(remove(alice, context, row?.revision ?? 0, friend.id)).rejects.toMatchObject({ message: 'The people of a private expense cannot be deleted.' })
  })

  it('adds a new person with a deleted person’s name, and keeps deleted people out of lists and invitations', async () => {
    const g = await create(alice, { participants: [{ name: 'Sam' }] })
    const [me, sam] = (await details(alice, g.id)).people
    await remove(alice, g.id, 1, sam!.id)
    await update(alice, g.id, 2, { participants: [{ id: me!.id, name: me!.name }, { name: 'Sam' }] })
    const after = await details(alice, g.id)
    expect(after.people.map((p) => [p.name, p.deletedAt === null])).toEqual([['Alice Admin', true], ['Sam', false], ['Sam', true]])
    const active = after.people.filter((p) => p.deletedAt === null).map((p) => ({ id: p.id, name: p.name }))
    await expect(update(alice, g.id, 3, { participants: [...active, { id: sam!.id, name: 'Sam' }] })).rejects.toMatchObject({
      message: 'Sam was deleted from this group. Leave deleted people out of the list.',
    })
    await expect(access(alice, { action: 'invite', groupId: g.id, email: 'sam@example.com', participantId: sam!.id })).rejects.toMatchObject({
      message: 'Sam was deleted from this group.',
    })
  })

  it('keeps a deleted member’s account tied to their deleted person, so it cannot join as someone else', async () => {
    const { group, bobPerson } = await groupWithBob()
    const d = await details(alice, group.id)
    await remove(alice, group.id, d.revision, bobPerson.id)
    const active = (await details(alice, group.id)).people.filter((p) => p.deletedAt === null).map((p) => ({ id: p.id, name: p.name }))
    await update(alice, group.id, d.revision + 1, { participants: [...active, { name: 'Bob again' }] })
    const again = (await details(alice, group.id)).people.find((p) => p.name === 'Bob again')!
    await expect(access(alice, { action: 'invite', groupId: group.id, email: 'bob@example.com', participantId: again.id })).rejects.toMatchObject({
      message: 'That account is already tied to a different participant.',
    })
  })

  it('keeps copying a recurring expense that names a deleted person, as the series was saved', async () => {
    const { group, bobPerson } = await groupWithBob()
    const me = (await details(alice, group.id)).participantId!
    await addExpense(alice, group.id, draft({ payer: me, people: [me, bobPerson.id], title: 'Rent', expenseDate: '2026-01-01', recurrence: 'monthly' }))
    await remove(alice, group.id, (await details(alice, group.id)).revision, bobPerson.id)
    const [copy] = await scheduledRun(makeDb(database.pool), { today: '2026-02-01', groupId: group.id })
    const shares = await database.tx((db) => db.execute<{ participant_id: string }>(sql`SELECT participant_id FROM expense_shares WHERE expense_id = ${copy ?? ''} ORDER BY participant_id`))
    expect(shares.rows.map((r) => r.participant_id).sort()).toEqual([me, bobPerson.id].sort())
    expect((await usd(group.id))?.balances.find((b) => b.participantId === bobPerson.id)?.net).toBe('-30.00')
  })
})

describe('group history', () => {
  // The groups area writes group snapshots and the history area reads them; this
  // crosses both, because each area's own tests cannot see a shape mismatch.
  it('lists a group edit in the Log with the snapshot the history reader accepts', async () => {
    const group = await create(alice, { name: 'Logged' })
    await update(alice, group.id, 1, { name: 'Logged renamed' })
    const page = await database.tx((db) => listActivities(db, { principal: alice, groupId: group.id, limit: 10 }))
    const edit = page.activities.find((a) => a.type === 'update_group')
    expect(edit?.snapshot).toMatchObject({ _tag: 'group', group: { schemaVersion: 2, name: 'Logged renamed', currency: 'USD' } })
  })
})

describe('directory', () => {
  it('lists named groups newest first, with counts and the caller net per currency (P-GROUP-04, -05, -06, -11, P-BAL-102)', async () => {
    const owner = principal('dir-owner', { name: 'Dir Owner' })
    const other = principal('dir-other', { name: 'Dir Other' })
    await database.tx((db) => db.insert(user).values(userRows([owner, other], { verified: true })))
    const first = await create(owner, { name: 'First', participants: [{ name: 'Kim' }] })
    await create(owner, { name: 'Second' })
    await create(other, { name: 'Not mine' })
    // A private expense context: hidden from the directory, but part of the account total.
    await privateContext(owner, 'dir-private')
    const [me, kim] = (await details(owner, first.id)).people
    const expense = draft({ payer: me!.id, people: [me!.id, kim!.id], title: 'Rent', amount: '100.00' })
    await database.tx((db) => createExpense(db, { principal: owner, groupId: first.id, expenseId: 'exp-dir', idempotencyKey: key(), expense }))
    const dir = await database.tx((db) => listDirectory(db, { principal: owner, offset: 0 }))
    expect(dir.groups.map((g) => g.name)).toEqual(['Second', 'First'])
    expect(dir.groups[1]).toMatchObject({ id: first.id, participantCount: 2 })
    // 50.00 from the named group and 5.00 from the private expense.
    expect(dir.totals).toEqual([{ currency: 'USD', net: '55.00' }])
    expect(dir.unboundGroupCount).toBe(0)
    // The directory card and the dashboard card show the same total (P-BAL-106).
    const account = await database.tx((db) => accountBalances(db, { principal: owner }))
    expect(account.totals).toEqual(dir.totals)
    expect(account.unboundGroupIds).toHaveLength(dir.unboundGroupCount)
    expect(dir.nextOffset).toBeNull()
  })
})

describe('invitations', () => {
  it('creates an email-bound invitation with a hashed 43-character token that expires in 7 days (P-ACCESS-11..15)', async () => {
    const { invite, group } = await groupWithBob()
    const inv = invite.invitation!
    expect(inv.email).toBe('bob@example.com')
    const token = inv.url!.split('/invite/')[1]!
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(inv.url).toBe(`${BASE}/invite/${token}`)
    const [row] = await database.tx((db) => db.select().from(invitations).where(eq(invitations.id, inv.id)))
    // Hex SHA-256, as v1 stored it, so imported invitations keep working.
    expect(row?.tokenHash).toBe(sha256Hex(token))
    expect(JSON.stringify(row)).not.toContain(token)
    const days = (row!.expiresAt.getTime() - row!.createdAt.getTime()) / 86_400_000
    expect(days).toBeCloseTo(LIMITS.invitationDays, 2)
    // The invite's idempotency record keeps the invitation, but not the secret.
    const stored = await database.tx((db) => db.execute<{ r: string }>(sql`SELECT response::text AS r FROM idempotency_keys`).then((r) => r.rows.map((x) => x.r)))
    const record = stored.filter((r) => r.includes(inv.id))
    expect(record).toHaveLength(1)
    expect(record[0]).not.toContain(token)
    // The log says an invitation was created, without the email (P-ACCESS-30).
    const log = await database.tx((db) => db.select().from(activities).where(eq(activities.groupId, group.id)).orderBy(activities.sequence))
    expect(log.map((a) => a.data ?? '').join('\n')).not.toContain('bob@example.com')
    expect(log.map((a) => a.type)).toEqual(['create_group', 'update_group', 'join_group'])
  })

  it('binds the joiner to the invited participant as a member (P-ACCESS-41, -49, -51)', async () => {
    const { group, bobPerson } = await groupWithBob('bob-flat')
    const m = await database.tx((db) => requireMember(db, { principal: bob, groupId: 'bob-flat' }))
    expect(m).toEqual({ groupId: group.id, role: 'member', participantId: bobPerson.id })
    const d = await details(bob, group.id)
    expect(d.people.find((p) => p.id === bobPerson.id)).toMatchObject({ name: 'Bob', status: 'joined', email: 'bob@example.com' })
    expect(d.invitations).toEqual([]) // members get no invitation list (P-ACCESS-29)
  })

  it('lets only admins invite (P-ACCESS-10)', async () => {
    const { group } = await groupWithBob()
    const dana = (await details(alice, group.id)).people.find((p) => p.name === 'Dana')!
    await expect(access(bob, { action: 'invite', groupId: group.id, email: 'dana@example.com', participantId: dana.id })).rejects.toMatchObject({
      _tag: 'Forbidden',
      message: 'Only group admins can manage access',
    })
  })

  it('refuses a second pending invitation, an existing member and a foreign participant (P-ACCESS-11, -16, -18)', async () => {
    const { group, bobPerson } = await groupWithBob()
    const dana = (await details(alice, group.id)).people.find((p) => p.name === 'Dana')!
    await access(alice, { action: 'invite', groupId: group.id, email: 'dana@example.com', participantId: dana.id })
    await expect(access(alice, { action: 'invite', groupId: group.id, email: 'other@example.com', participantId: dana.id })).rejects.toMatchObject({
      message: expect.stringContaining('already reserves'),
    })
    await expect(access(alice, { action: 'invite', groupId: group.id, email: 'bob@example.com', participantId: bobPerson.id })).rejects.toMatchObject({
      message: expect.stringContaining('already a member'),
    })
    const elsewhere = await create(alice, { participants: [{ name: 'Zed' }] })
    const zed = (await details(alice, elsewhere.id)).people[1]!
    await expect(access(alice, { action: 'invite', groupId: group.id, email: 'zed@example.com', participantId: zed.id })).rejects.toMatchObject({
      message: 'Choose a participant in this group.',
    })
  })

  it('lets one of two simultaneous invitations for a participant succeed (P-ACCESS-17)', async () => {
    const g = await create(alice, { participants: [{ name: 'Kim' }] })
    const kim = (await details(alice, g.id)).people[1]!
    const results = await Promise.allSettled([
      access(alice, { action: 'invite', groupId: g.id, email: 'kim1@example.com', participantId: kim.id }),
      access(alice, { action: 'invite', groupId: g.id, email: 'kim2@example.com', participantId: kim.id }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  })

  it('lists pending invitations for admins and hides revoked and expired ones (P-ACCESS-25, -26, -28)', async () => {
    const g = await create(alice, { participants: [{ name: 'Kim' }, { name: 'Lee' }] })
    const [, kim, lee] = (await details(alice, g.id)).people
    const k = await access(alice, { action: 'invite', groupId: g.id, email: 'kim@example.com', participantId: kim!.id })
    const l = await access(alice, { action: 'invite', groupId: g.id, email: 'lee@example.com', participantId: lee!.id })
    let d = await details(alice, g.id)
    expect(d.invitations.map((i) => i.email).sort()).toEqual(['kim@example.com', 'lee@example.com'])
    expect(d.people.find((p) => p.id === kim!.id)).toMatchObject({ status: 'invited', email: 'kim@example.com' })
    await access(alice, { action: 'revoke_invitation', groupId: g.id, invitationId: k.invitation!.id })
    await expect(access(alice, { action: 'revoke_invitation', groupId: g.id, invitationId: k.invitation!.id })).rejects.toMatchObject({ _tag: 'NotFound' })
    await database.tx((db) => db.update(invitations).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invitations.id, l.invitation!.id)))
    d = await details(alice, g.id)
    expect(d.invitations).toEqual([])
    expect(d.people.find((p) => p.id === kim!.id)?.status).toBe('none')
  })

  it('refuses links that are not invitations from this app, and unknown tokens (P-ACCESS-42, -43)', async () => {
    const g = await create(alice, { slug: 'join-me' })
    for (const shareUrl of [`${BASE}/join-me`, `https://evil.test/invite/${'a'.repeat(43)}`, `https://u:p@agentsplit.test/invite/${'a'.repeat(43)}`, 'not a url'])
      await expect(access(bob, { action: 'join', shareUrl })).rejects.toMatchObject({ _tag: 'Invalid', field: 'shareUrl' })
    await expect(access(bob, { action: 'join', shareUrl: `${BASE}/invite/${'a'.repeat(43)}` })).rejects.toMatchObject({ _tag: 'NotFound' })
    await expect(database.tx((db) => requireMember(db, { principal: bob, groupId: g.id }))).rejects.toMatchObject({ _tag: 'Forbidden' })
  })

  it('refuses the wrong email, revoked and expired invitations (P-ACCESS-38, -44)', async () => {
    const g = await create(alice, { participants: [{ name: 'Kim' }] })
    const kim = (await details(alice, g.id)).people[1]!
    const inv = await access(alice, { action: 'invite', groupId: g.id, email: 'cara@example.com', participantId: kim.id })
    const url = inv.invitation!.url!
    const token = url.split('/invite/')[1]!
    // The wrong account learns nothing about the invitation, not even the invited address (OPEN_INVITATION_FOR_ANOTHER_EMAIL).
    expect(await database.tx((db) => previewInvitation(db, { principal: mallory, token }))).toEqual({ status: 'unavailable' })
    await expect(access(mallory, { action: 'join', shareUrl: url })).rejects.toMatchObject({ _tag: 'Forbidden' })
    expect(await database.tx((db) => previewInvitation(db, { principal: cara, token }))).toEqual({ status: 'valid', kind: 'named', groupName: 'Home', participantName: 'Kim' })
    await database.tx((db) => db.update(invitations).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invitations.id, inv.invitation!.id)))
    expect(await database.tx((db) => previewInvitation(db, { principal: cara, token }))).toEqual({ status: 'unavailable' })
    // A closed invitation names nobody.
    expect(await database.tx((db) => previewInvitation(db, { principal: mallory, token }))).toEqual({ status: 'unavailable' })
    await expect(access(cara, { action: 'join', shareUrl: url })).rejects.toMatchObject({ _tag: 'Forbidden' })
  })

  it('accepts a retry while still a member, but a used invitation cannot undo a removal (P-ACCESS-47, -48)', async () => {
    const { group, invite } = await groupWithBob()
    expect(await access(bob, { action: 'join', shareUrl: invite.invitation!.url! })).toMatchObject({ joined: true })
    await access(alice, { action: 'remove_member', groupId: group.id, userId: bob.userId })
    await expect(access(bob, { action: 'join', shareUrl: invite.invitation!.url! })).rejects.toMatchObject({ message: 'Invitation already used' })
  })

  it.each(['still a member', 'removed', 'left'] as const)('shows a used invitation only to a current member: %s', async (now) => {
    const { group, invite } = await groupWithBob()
    if (now === 'removed') await access(alice, { action: 'remove_member', groupId: group.id, userId: bob.userId })
    if (now === 'left') await access(bob, { action: 'leave', groupId: group.id })
    const preview = await database.tx((db) => previewInvitation(db, { principal: bob, token: invite.invitation!.url!.split('/invite/')[1]! }))
    expect(preview).toEqual(now === 'still a member' ? { status: 'valid', kind: 'named', groupName: 'Shared', participantName: 'Bob placeholder' } : { status: 'unavailable' })
  })

  it('returns the invitation without its URL to a retried request', async () => {
    const g = await create(alice, { participants: [{ name: 'Kim' }] })
    const kim = (await details(alice, g.id)).people[1]!
    const k = key()
    const request = { action: 'invite' as const, groupId: g.id, email: 'kim@example.com', participantId: kim.id }
    const first = await database.tx((db) => changeAccess(db, { principal: alice, baseUrl: BASE, idempotencyKey: k, request }))
    const again = await database.tx((db) => changeAccess(db, { principal: alice, baseUrl: BASE, idempotencyKey: k, request }))
    expect(first.invitation?.url).toMatch(/\/invite\//)
    expect(again.invitation).toEqual({ ...first.invitation, url: null })
  })
})

describe('invitations at group creation', () => {
  const groupNamed = (name: string) => database.tx((db) => db.select({ id: groups.id }).from(groups).where(eq(groups.name, name)))

  it('invites each participant with an email, as an invite does, and the link joins (P-ACCESS-11..15)', async () => {
    const k = key()
    const input = {
      name: 'Invited at start',
      slug: null,
      information: '',
      defaultCurrency: 'USD' as const,
      participants: [{ name: 'Cara placeholder', email: ' CARA@example.com ' }, { name: 'Lee' }],
    }
    const g = await database.tx((db) => createGroup(db, { principal: alice, baseUrl: BASE, groupId: null, idempotencyKey: k, group: input }))
    const [inv] = g.invitations
    expect(g.invitations).toHaveLength(1)
    expect(inv).toMatchObject({ email: 'cara@example.com', participantName: 'Cara placeholder' })
    const token = inv!.url!.split('/invite/')[1]!
    expect(inv!.url).toBe(`${BASE}/invite/${token}`)
    const [row] = await database.tx((db) => db.select().from(invitations).where(eq(invitations.id, inv!.id)))
    expect(row?.tokenHash).toBe(sha256Hex(token))
    expect((row!.expiresAt.getTime() - row!.createdAt.getTime()) / 86_400_000).toBeCloseTo(LIMITS.invitationDays, 2)
    const d = await details(alice, g.id)
    expect(d.people.map((p) => [p.name, p.status])).toEqual([
      ['Alice Admin', 'joined'],
      ['Cara placeholder', 'invited'],
      ['Lee', 'none'],
    ])

    // A retry returns the stored result: the same invitation, without its secret, and no second invitation.
    const again = await database.tx((db) => createGroup(db, { principal: alice, baseUrl: BASE, groupId: null, idempotencyKey: k, group: input }))
    expect(again).toEqual({ ...g, invitations: [{ ...inv, url: null }] })
    const rows = await database.tx((db) => db.select().from(invitations).where(eq(invitations.groupId, g.id)))
    expect(rows).toHaveLength(1)
    const stored = await database.tx((db) => db.execute<{ r: string }>(sql`SELECT response::text AS r FROM idempotency_keys`).then((r) => r.rows.map((x) => x.r)))
    expect(stored.filter((r) => r.includes(inv!.id))).toHaveLength(1)
    expect(stored.join('\n')).not.toContain(token)

    // The log says the group was created, then the invitation, without the email (P-ACCESS-30).
    await access(cara, { action: 'join', shareUrl: inv!.url! })
    const log = await database.tx((db) => db.select().from(activities).where(eq(activities.groupId, g.id)).orderBy(activities.sequence))
    expect(log.map((a) => a.type)).toEqual(['create_group', 'update_group', 'join_group'])
    expect(log.map((a) => a.data ?? '').join('\n')).not.toContain('cara@example.com')
    const m = await database.tx((db) => requireMember(db, { principal: cara, groupId: g.id }))
    expect(m).toEqual({ groupId: g.id, role: 'member', participantId: d.people[1]!.id })
  })

  it('refuses the same email twice and the creator’s own email, and creates nothing (P-ACCESS-11, -16)', async () => {
    await expect(
      create(alice, { name: 'Twice', participants: [{ name: 'Kim', email: 'kim@example.com' }, { name: 'Lee', email: 'KIM@example.com' }] }),
    ).rejects.toMatchObject({ _tag: 'Invalid', message: expect.stringContaining('already reserves') })
    expect(await groupNamed('Twice')).toEqual([])
    await expect(create(alice, { name: 'Self', participants: [{ name: 'Kim', email: alice.email }] })).rejects.toMatchObject({
      _tag: 'Invalid',
      message: expect.stringContaining('already tied to a different participant'),
    })
    expect(await groupNamed('Self')).toEqual([])
  })
})

describe('roles, removal and leaving', () => {
  it('removes access at once and keeps the participant and expenses (P-ACCESS-08, -54, -56)', async () => {
    const { group, bobPerson } = await groupWithBob()
    await access(alice, { action: 'remove_member', groupId: group.id, userId: bob.userId })
    await expect(getGroupBy(bob, group.id)).rejects.toMatchObject({ _tag: 'Forbidden' })
    const d = await details(alice, group.id)
    expect(d.people.find((p) => p.id === bobPerson.id)).toMatchObject({ status: 'none', reserved: true })
    await expect(access(alice, { action: 'remove_member', groupId: group.id, userId: bob.userId })).rejects.toMatchObject({ _tag: 'NotFound' })
  })

  it('keeps the last admin (P-ACCESS-55) and lets roles change (P-ACCESS-53)', async () => {
    const { group } = await groupWithBob()
    await expect(access(alice, { action: 'leave', groupId: group.id })).rejects.toMatchObject({ message: expect.stringContaining('last admin') })
    await expect(access(alice, { action: 'set_role', groupId: group.id, userId: alice.userId, role: 'member' })).rejects.toMatchObject({
      message: expect.stringContaining('last admin'),
    })
    await access(alice, { action: 'set_role', groupId: group.id, userId: bob.userId, role: 'admin' })
    expect((await details(bob, group.id)).role).toBe('admin')
    expect(await access(alice, { action: 'leave', groupId: group.id })).toMatchObject({ joined: false })
    const log = await database.tx((db) => db.select().from(activities).where(eq(activities.groupId, group.id)).orderBy(activities.sequence))
    expect(log.at(-1)).toMatchObject({ type: 'leave_group', actorUserId: alice.userId })
  })

  it('lets any member leave and rejoin as the same participant (P-ACCESS-19, -50, -57)', async () => {
    const { group, bobPerson } = await groupWithBob()
    expect(await access(bob, { action: 'leave', groupId: group.id })).toMatchObject({ joined: false })
    // The participant stays tied to Bob's account, so nobody else can take it.
    await expect(access(alice, { action: 'invite', groupId: group.id, email: 'cara@example.com', participantId: bobPerson.id })).rejects.toMatchObject({
      message: 'That participant is already tied to another account.',
    })
    const again = await access(alice, { action: 'invite', groupId: group.id, email: 'bob@example.com', participantId: bobPerson.id })
    await access(bob, { action: 'join', shareUrl: again.invitation!.url! })
    expect(await database.tx((db) => requireMember(db, { principal: bob, groupId: group.id }))).toMatchObject({ participantId: bobPerson.id, role: 'member' })
  })

  it('binds a legacy member without a participant, once (P-ACCESS-60..64)', async () => {
    const g = await create(alice, { participants: [{ name: 'Kim' }, { name: 'Lee' }] })
    await database.tx((db) => db.insert(memberships).values({ userId: cara.userId, groupId: g.id, role: 'member' }))
    let d = await details(alice, g.id)
    expect(d.unboundMembers).toEqual([{ userId: 'cara', name: 'Cara', email: 'cara@example.com', role: 'member' }])
    const kim = d.people.find((p) => p.name === 'Kim')!
    const lee = d.people.find((p) => p.name === 'Lee')!
    await expect(access(cara, { action: 'bind_member', groupId: g.id, userId: cara.userId, email: cara.email, participantId: kim.id })).rejects.toMatchObject({
      _tag: 'Forbidden',
    })
    await expect(access(alice, { action: 'bind_member', groupId: g.id, userId: cara.userId, email: 'x@example.com', participantId: kim.id })).rejects.toMatchObject({
      message: 'The verified email must match the existing member account.',
    })
    await access(alice, { action: 'bind_member', groupId: g.id, userId: cara.userId, email: cara.email, participantId: kim.id })
    const log = await database.tx((db) => listActivities(db, { principal: alice, groupId: g.id, limit: 1 }))
    expect(log.activities[0]?.data).toBe('Member identity of Cara bound to Kim')
    d = await details(alice, g.id)
    expect(d.unboundMembers).toEqual([])
    expect(d.people.find((p) => p.id === kim.id)).toMatchObject({ name: 'Cara', status: 'joined' })
    await expect(access(alice, { action: 'bind_member', groupId: g.id, userId: cara.userId, email: cara.email, participantId: lee.id })).rejects.toMatchObject({
      message: 'That account is already tied to a different participant.',
    })
  })

  it('shows the current app’s access change without its target, and v2’s texts in full (P-ACCESS-30)', async () => {
    const g = await create(alice, { participants: [{ name: 'Mom: Jane' }] })
    const mom = (await details(alice, g.id)).people.find((p) => p.name === 'Mom: Jane')!
    await access(alice, { action: 'invite', groupId: g.id, email: 'mom@example.com', participantId: mom.id })
    // A row as the current app wrote it, with the invited email as the target.
    await database.tx((db) => db.insert(activities).values({ id: `${g.id}-v1`, groupId: g.id, type: 'update_group', data: 'Invitation created: mom@example.com', actorUserId: alice.userId, actorName: 'Alice', source: 'web' }))
    const page = await database.tx((db) => listActivities(db, { principal: alice, groupId: g.id, limit: 10 }))
    expect(page.activities.filter((a) => a.type === 'update_group').map((a) => a.data)).toEqual(['Invitation created', 'Invitation created for Mom: Jane'])
  })

  it('names people in the access changes it records (P-ACCESS-30)', async () => {
    const { group } = await groupWithBob()
    await access(alice, { action: 'set_role', groupId: group.id, userId: bob.userId, role: 'admin' })
    await access(alice, { action: 'set_role', groupId: group.id, userId: bob.userId, role: 'member' })
    await access(alice, { action: 'remove_member', groupId: group.id, userId: bob.userId })
    const page = await database.tx((db) => listActivities(db, { principal: alice, groupId: group.id, limit: 10, order: 'asc' }))
    expect(page.activities.filter((a) => a.type !== 'create_group').map((a) => [a.type, a.data])).toEqual([
      ['update_group', 'Invitation created for Bob placeholder'],
      ['join_group', 'Bob joined'],
      ['update_group', 'Bob made an admin'],
      ['update_group', 'Bob made a member'],
      ['update_group', 'Bob removed'],
    ])
  })

  it('answers a non-member of a private context with the group denial, before its own rules', async () => {
    const context = await privateContext(alice, `private-denied-${alice.userId}`)
    const friend = (await details(alice, context)).people.find((p) => p.name === 'Friend')!
    await expect(access(mallory, { action: 'remove_member', groupId: context, userId: alice.userId })).rejects.toMatchObject({ message: GROUP_DENIED })
    await expect(access(mallory, { action: 'invite', groupId: context, email: 'mallory@example.com', participantId: friend.id })).rejects.toMatchObject({ message: GROUP_DENIED })
  })
})
