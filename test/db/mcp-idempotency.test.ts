// Idempotency for every creating MCP tool (create_expense grouped/payment/ungrouped,
// create_group, and manage_group_access invite/renew_invitation). Retries with the
// same credential and idempotencyKey replay the result while the caller has access.
// Stored results never include secret URLs.
// A recent equal create without a key or ID replays with a notice if still unchanged.
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { activities, expenses, groups, invitations, receiptUploads, writeRateLimits } from '../../db/schema/app'
import { mcpExpense } from '../kit/drafts'
import { id21Counter } from '../kit/ids'
import { deleteAccount } from '~/server/account'
import { DELETED_PERSON } from '~/shared/account'
import { LIMITS } from '~/shared/limits'
import { SDK_INPUT_REFUSED } from '../kit/mcp'
import { checked as checkedCall, startHarness, type Harness } from './harness'

let h: Harness
let alice: Record<string, string>
let bob: Record<string, string>
const newId = id21Counter('i')

beforeAll(async () => {
  h = await startHarness()
  await h.account('alice', { name: 'Alice' })
  await h.account('bob', { name: 'Bob' })
  await h.group({ id: 'g1', name: 'Home', slug: 'home', people: ['pa', 'pb', 'pc', 'pd'], members: [['alice', 'pa', 'admin'], ['bob', 'pb', 'member']] })
  alice = { 'x-api-key': await h.apiKey('alice') }
  bob = { 'x-api-key': await h.apiKey('bob') }
})
afterAll(() => h.close())
// The tests share two accounts, and together they send more writes than the limit of one account allows.
beforeEach(() => h.withDb((db) => db.delete(writeRateLimits)))

const checked = (name: string, args: object, headers = alice) => checkedCall(h, { name, args, headers })

const groupedExpense = (title: string, extra = {}) =>
  mcpExpense({ paidBy: 'pa', people: ['pa', 'pb'], title, ...extra })

async function storedIdempotencyResponses() {
  return h.withDb((db) => db.execute<{ r: string }>(sql`SELECT response::text AS r FROM idempotency_keys`).then((res) => res.rows.map((row) => row.r)))
}

/** Moves every stored request into the past, as if the time had passed. */
const age = (minutes: number) => h.withDb((db) => db.execute(sql`UPDATE idempotency_keys SET created_at = created_at - make_interval(mins => ${minutes})`))

const expensesTitled = (title: string) => h.withDb((db) => db.select().from(expenses).where(eq(expenses.title, title)))
const groupsNamed = (name: string) => h.withDb((db) => db.select().from(groups).where(eq(groups.name, name)))

describe('MCP creates without an idempotencyKey', () => {
  it('answers an equal create_expense with the saved expense and a notice', async () => {
    const args = { groupId: 'g1', expense: groupedExpense('Keyless dinner') }
    const first = await checked('create_expense', args)
    expect(first).not.toHaveProperty('notice')
    // Defaults that the caller spells out, in another order, are the same expense.
    const { title, ...rest } = args.expense
    const second = await checked('create_expense', { expense: { ...rest, isReimbursement: false, recurrenceRule: 'NONE', documents: [], title }, groupId: 'g1' })
    expect(second).toEqual({ ...first, notice: expect.stringContaining('idempotencyKey') as string })
    expect(await expensesTitled('Keyless dinner')).toHaveLength(1)
  })

  it('saves once when equal calls run at the same time', async () => {
    const args = { groupId: 'g1', expense: groupedExpense('Keyless race') }
    const results = await Promise.all([1, 2, 3].map(() => checked('create_expense', args)))
    expect(new Set(results.map((r) => r['expenseId'])).size).toBe(1)
    expect(await expensesTitled('Keyless race')).toHaveLength(1)
  })

  it('saves a second equal expense with a fresh key, after the window, and for another person', async () => {
    const args = { groupId: 'g1', expense: groupedExpense('Keyless ticket') }
    const first = await checked('create_expense', args)
    const keyed = await checked('create_expense', { ...args, idempotencyKey: 'mcp-second-ticket' })
    const other = await checked('create_expense', args, bob)
    await age(LIMITS.repeatMinutes - 1)
    expect((await checked('create_expense', args))['expenseId']).toBe(first['expenseId'])
    await age(2)
    const later = await checked('create_expense', args)
    expect(later).not.toHaveProperty('notice')
    expect(new Set([first, keyed, other, later].map((r) => r['expenseId'])).size).toBe(4)
    // The later one is now the expense that an equal call repeats.
    expect((await checked('create_expense', args))['expenseId']).toBe(later['expenseId'])
  })

  it('saves again when the first expense was edited or deleted since', async () => {
    const args = { groupId: 'g1', expense: groupedExpense('Keyless redo') }
    const first = await checked('create_expense', args)
    await checked('update_expense', { groupId: 'g1', expenseId: first['expenseId'], expectedRevision: 1, changes: { amount: '31' } })
    const second = await checked('create_expense', args)
    await checked('delete_expense', { groupId: 'g1', expenseId: second['expenseId'], expectedRevision: 1 })
    const third = await checked('create_expense', args)
    expect(new Set([first, second, third].map((r) => r['expenseId'])).size).toBe(3)
  })

  it('says where to get upload targets when a repeated create asks for them', async () => {
    const args = { groupId: 'g1', expense: groupedExpense('Keyless receipt') }
    const uploads = [{ filename: 'receipt.png', contentType: 'image/png', bytes: 1024 }]
    const first = await checked('create_expense', { ...args, uploads })
    expect(first['uploads']).toHaveLength(1)
    const second = await checked('create_expense', { ...args, uploads })
    expect(second).toEqual({ ...first, uploads: [], notice: expect.stringContaining('update_expense') as string })
    expect((await checked('create_expense', args))['notice']).not.toContain('update_expense')
  })

  it('makes keys that no caller can send as an idempotencyKey', async () => {
    await checked('create_expense', { groupId: 'g1', expense: groupedExpense('Keyless own key') })
    const made = await h.withDb((db) => db.execute<{ key: string }>(sql`SELECT key FROM idempotency_keys WHERE key LIKE 'request:%' LIMIT 1`))
    const args = { groupId: 'g1', idempotencyKey: made.rows[0]?.key, expense: groupedExpense('Another one') }
    expect((await h.mcp.failure({ name: 'create_expense', args, headers: alice })).code).toBe(SDK_INPUT_REFUSED)
  })

  it('returns the original for a repeated expenseId at any time, and refuses that ID for anything else', async () => {
    const args = { groupId: 'g1', expenseId: newId(), expense: groupedExpense('Keyless with an ID') }
    const first = await checked('create_expense', args)
    await age(24 * 60)
    expect(await checked('create_expense', args)).toEqual(first)
    const refused = await h.mcp.failure({ name: 'create_expense', args: { ...args, expense: groupedExpense('Something else') }, headers: alice })
    expect(refused).toMatchObject({ code: 'CONFLICT', recovery: 'read_current_revision' })
    await checked('update_expense', { groupId: 'g1', expenseId: args.expenseId, expectedRevision: 1, changes: { amount: '32' } })
    const edited = await h.mcp.failure({ name: 'create_expense', args, headers: alice })
    expect(edited.code).toBe('CONFLICT')
  })

  it('creates one private context and one invitation for an equal ungrouped expense', async () => {
    const args = {
      people: [
        { kind: 'account', id: 'me', userId: 'alice' },
        { kind: 'email', id: 'guest', name: 'Ines', email: 'ines-keyless@example.com' },
      ],
      expense: mcpExpense({ paidBy: 'me', people: ['me', 'guest'], title: 'Keyless tickets' }),
    }
    const first = await checked('create_expense', args)
    const second = await checked('create_expense', args)
    expect(second).toEqual({ ...first, invitations: [], notice: expect.any(String) as string })
    expect(await expensesTitled('Keyless tickets')).toHaveLength(1)
    const links = await h.withDb((db) => db.select().from(invitations).where(eq(invitations.groupId, first['groupId'] as string)))
    expect(links).toHaveLength(1)
  })

  it('answers an equal create_group with the first group, and creates again after an edit', async () => {
    const args = { group: { name: 'Keyless trip', currency: '$', currencyCode: 'USD', participants: [{ name: 'Sam' }] } }
    const first = await checked('create_group', args)
    expect(await checked('create_group', args)).toEqual({ ...first, notice: expect.stringContaining('idempotencyKey') as string })
    expect(await groupsNamed('Keyless trip')).toHaveLength(1)
    await checked('update_group', { groupId: first['groupId'], expectedRevision: 1, changes: { information: 'Booked' } })
    const second = await checked('create_group', args)
    expect(second['groupId']).not.toBe(first['groupId'])
  })

  it('describes when a create can replay and how to save a second expense', async () => {
    const args = { groupId: newId(), group: { name: 'Named trip', currency: 'USD', participants: [] } }
    const first = await checked('create_group', args)
    expect(await checked('create_group', args)).toEqual(first)
    await checked('update_group', { groupId: args.groupId, expectedRevision: 1, changes: { information: 'Booked' } })
    const edited = await h.mcp.failure({ name: 'create_group', args, headers: alice })
    expect(edited.code).toBe('CONFLICT')

    const r = await h.mcp.rpc({ method: 'tools/list', headers: alice })
    const tools = (r.body as { result: { tools: { name: string; description: string }[] } }).result.tools
    for (const name of ['create_group', 'create_expense']) {
      const description = tools.find((t) => t.name === name)?.description
      expect(description, name).toContain(edited.code)
      expect.soft(description, name).toMatch(/same credential.*access/)
      if (name === 'create_expense') expect(description).toMatch(/new idempotencyKey.*omit or change expenseId/)
    }
  })
})

describe('MCP create_expense idempotency', () => {
  it('keeps create keys separate for two credentials of one account', async () => {
    const otherKey = { 'x-api-key': await h.apiKey('alice') }
    const group = { group: { name: 'Separate trips', currency: 'USD', participants: [] }, idempotencyKey: newId() }
    const trip = await checked('create_group', group)
    expect((await checked('create_group', group, otherKey))['groupId']).not.toBe(trip['groupId'])
    const expense = { groupId: 'g1', expense: groupedExpense('Second ticket'), idempotencyKey: newId() }
    const ticket = await checked('create_expense', expense)
    expect((await checked('create_expense', expense, otherKey))['expenseId']).not.toBe(ticket['expenseId'])
  })

  it('replays a grouped expense without expenseId and creates only one row', async () => {
    const args = { groupId: 'g1', idempotencyKey: 'mcp-exp-grouped-01', expense: groupedExpense('Idempotent dinner') }
    const first = await checked('create_expense', args)
    const second = await checked('create_expense', args)
    expect(second).toEqual(first)
    const rows = await h.withDb((db) => db.select().from(expenses).where(eq(expenses.title, 'Idempotent dinner')))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(first['expenseId'])
  })

  it('replays a grouped payment with explicit expenseId instead of failing with CONFLICT', async () => {
    const expenseId = newId()
    const args = {
      groupId: 'g1',
      expenseId,
      idempotencyKey: 'mcp-pay-grouped-01',
      expense: groupedExpense('Idempotent payback', { isReimbursement: true, paidBy: 'pb', paidFor: [{ participant: 'pa', shares: '1' }] }),
    }
    const first = await checked('create_expense', args)
    const second = await checked('create_expense', args)
    expect(second).toEqual(first)
    expect(first['expenseId']).toBe(expenseId)
    const rows = await h.withDb((db) => db.select().from(expenses).where(eq(expenses.id, expenseId)))
    expect(rows).toHaveLength(1)
    const another = { groupId: args.groupId, expense: args.expense, idempotencyKey: newId() }
    const reused = await h.mcp.failure({ name: 'create_expense', args: { ...another, expenseId }, headers: alice })
    expect(reused.code).toBe('CONFLICT')
    expect((await checked('create_expense', another))['expenseId']).not.toBe(expenseId)
  })

  it('refuses a reused idempotencyKey with a different create_expense payload', async () => {
    const key = 'mcp-exp-mismatch-01'
    await checked('create_expense', { groupId: 'g1', idempotencyKey: key, expense: groupedExpense('Original lunch') })
    const failed = await h.mcp.failure({
      name: 'create_expense',
      args: { groupId: 'g1', idempotencyKey: key, expense: groupedExpense('Different lunch') },
      headers: alice,
    })
    expect(failed).toMatchObject({ code: 'BAD_REQUEST', message: 'This idempotency key was used for a different request' })
    const rows = await h.withDb((db) => db.select().from(expenses).where(eq(expenses.title, 'Different lunch')))
    expect(rows).toHaveLength(0)
  })

  it('does not duplicate upload targets or store upload secrets on create_expense replay', async () => {
    const args = {
      groupId: 'g1',
      idempotencyKey: 'mcp-exp-uploads-01',
      expense: groupedExpense('Receipt dinner'),
      uploads: [{ filename: 'receipt.png', contentType: 'image/png', bytes: 1024 }],
    }
    const first = await checked('create_expense', args)
    const uploads = first['uploads'] as { url: string; uploadId: string }[]
    expect(uploads).toHaveLength(1)
    const secret = uploads[0]?.url.split('/').at(-1) ?? ''
    expect(secret.length).toBeGreaterThan(10)

    const second = await checked('create_expense', args)
    expect(second).toEqual({ ...first, uploads: [], uploadError: null })

    const uploadRows = await h.withDb((db) => db.select().from(receiptUploads).where(eq(receiptUploads.expenseId, first['expenseId'] as string)))
    expect(uploadRows).toHaveLength(1)
    expect((await storedIdempotencyResponses()).join('\n')).not.toContain(secret)
  })

  it.each(['idempotencyKey', 'expenseId'] as const)('refuses different upload requests with the same %s', async (field) => {
    const file = { filename: 'lunch-scan.png', contentType: 'image/png', bytes: 1024 }
    const args = { groupId: 'g1', [field]: newId(), expense: groupedExpense('Receipt lunch') }
    const first = await checked('create_expense', { ...args, uploads: [file] })
    for (const uploads of [[], [{ ...file, bytes: 2048 }], [{ ...file, contentType: 'image/jpeg' }], [{ ...file, filename: 'other.png' }]]) {
      const failed = await h.mcp.failure({ name: 'create_expense', headers: alice, args: { ...args, uploads } })
      expect(failed).toMatchObject({ code: field === 'idempotencyKey' ? 'BAD_REQUEST' : 'CONFLICT', outcomeUnknown: false, message: expect.stringContaining('update_expense') })
    }
    const replay = await checked('create_expense', { ...args, uploads: [{ bytes: file.bytes, filename: file.filename, contentType: file.contentType }] })
    expect(replay).toEqual({ ...first, uploads: [] })
    expect((await storedIdempotencyResponses()).join('\n')).not.toContain(file.filename)
  })

  it('distinguishes adding an upload from retrying a create with no files', async () => {
    const args = { groupId: 'g1', idempotencyKey: newId(), expense: groupedExpense('No file') }
    const first = await checked('create_expense', args)
    expect(await checked('create_expense', { ...args, uploads: [] })).toEqual(first)
    const uploads = [{ filename: 'later.png', contentType: 'image/png', bytes: 32 }]
    const failed = await h.mcp.failure({ name: 'create_expense', headers: alice, args: { ...args, uploads } })
    expect(failed).toMatchObject({ code: 'BAD_REQUEST', recovery: 'correct_arguments', outcomeUnknown: false })
  })

  it('replays an older result that predates upload request hashes', async () => {
    const args = { groupId: 'g1', idempotencyKey: newId(), expense: groupedExpense('Older receipt'), uploads: [{ filename: 'receipt.jpg', contentType: 'image/jpeg', bytes: 64 }] }
    const first = await checked('create_expense', args)
    await h.withDb((db) => db.execute(sql`UPDATE idempotency_keys SET response = response - 'uploadRequestHash' WHERE key = ${args.idempotencyKey}`))
    expect(await checked('create_expense', args)).toEqual({ ...first, uploads: [] })
  })

  it('saves equal expenses as distinct ones when each has a fresh key', async () => {
    const a = await checked('create_expense', { groupId: 'g1', expense: groupedExpense('Distinct coffee') })
    const b = await checked('create_expense', { groupId: 'g1', idempotencyKey: 'mcp-exp-fresh-01', expense: groupedExpense('Distinct coffee') })
    const c = await checked('create_expense', { groupId: 'g1', idempotencyKey: 'mcp-exp-fresh-02', expense: groupedExpense('Distinct coffee') })
    expect(new Set([a['expenseId'], b['expenseId'], c['expenseId']]).size).toBe(3)
  })

  it('replays an ungrouped expense with account contacts and creates only one context', async () => {
    const args = {
      idempotencyKey: 'mcp-ungrouped-acct-01',
      people: [
        { kind: 'account', id: 'me', userId: 'alice' },
        { kind: 'account', id: 'friend', userId: 'bob' },
      ],
      expense: mcpExpense({ paidBy: 'me', people: ['me', 'friend'], title: 'Private sushi' }),
    }
    const first = await checked('create_expense', args)
    const second = await checked('create_expense', args)
    expect(second).toEqual(first)
    const rows = await h.withDb((db) => db.select().from(expenses).where(eq(expenses.title, 'Private sushi')))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(first['expenseId'])
  })

  it('replays an ungrouped expense without the old name of a person who deleted their account', async () => {
    await h.account('dora', { name: 'Dora Gone' })
    await h.group({ id: 'g-dora', name: 'Trip', slug: 'trip-dora', people: ['ta', 'td'], members: [['alice', 'ta', 'admin'], ['dora', 'td', 'member']] })
    const args = {
      idempotencyKey: 'mcp-ungrouped-gone-01',
      people: [
        { kind: 'account', id: 'me', userId: 'alice' },
        { kind: 'account', id: 'friend', userId: 'dora' },
      ],
      expense: mcpExpense({ paidBy: 'me', people: ['me', 'friend'], title: 'Private boat' }),
    }
    const names = (result: Record<string, unknown>) => (result['participants'] as { name: string }[]).map((p) => p.name)
    expect(names(await checked('create_expense', args))).toEqual(['Alice', 'Dora Gone'])
    await h.tx((tx) => deleteAccount(tx, { userId: 'dora' }))
    expect(names(await checked('create_expense', args))).toEqual(['Alice', DELETED_PERSON])
    expect((await storedIdempotencyResponses()).join('\n')).not.toContain('Dora Gone')
  })

  it('replays an ungrouped expense with an email invitee without duplicating or storing the secret URL', async () => {
    const args = {
      idempotencyKey: 'mcp-ungrouped-mail-01',
      people: [
        { kind: 'account', id: 'me', userId: 'alice' },
        { kind: 'email', id: 'guest', name: 'Gina', email: 'gina-idem@example.com' },
      ],
      expense: mcpExpense({ paidBy: 'me', people: ['me', 'guest'], title: 'Private tickets' }),
    }
    const first = await checked('create_expense', args)
    const links = first['invitations'] as { email: string; url: string }[]
    expect(links).toHaveLength(1)
    const token = links[0]?.url.split('/').at(-1) ?? ''
    expect(token.length).toBeGreaterThan(10)

    const second = await checked('create_expense', args)
    expect(second).toEqual({ ...first, invitations: [] })

    const expenseRows = await h.withDb((db) => db.select().from(expenses).where(eq(expenses.title, 'Private tickets')))
    expect(expenseRows).toHaveLength(1)
    const inviteRows = await h.withDb((db) => db.select().from(invitations).where(eq(invitations.groupId, first['groupId'] as string)))
    expect(inviteRows).toHaveLength(1)
    expect((await storedIdempotencyResponses()).join('\n')).not.toContain(token)
  })
})

describe('MCP create_group idempotency', () => {
  it('replays create_group without groupId and creates only one group', async () => {
    const args = { idempotencyKey: 'mcp-group-create-01', group: { name: 'Idempotent trip', currency: '$', currencyCode: 'USD', participants: [{ name: 'Sam' }] } }
    const first = await checked('create_group', args)
    const second = await checked('create_group', args)
    expect(second).toEqual(first)
    const rows = await h.withDb((db) => db.select().from(groups).where(eq(groups.name, 'Idempotent trip')))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(first['groupId'])
  })

  it('replays create_group with explicit groupId instead of failing with CONFLICT', async () => {
    const groupId = newId()
    const args = {
      groupId,
      idempotencyKey: 'mcp-group-explicit-01',
      group: { name: 'Explicit idempotent group', currency: '$', currencyCode: 'USD', participants: [] },
    }
    const first = await checked('create_group', args)
    const second = await checked('create_group', args)
    expect(second).toEqual(first)
    expect(first['groupId']).toBe(groupId)
  })

  it('refuses a reused idempotencyKey with a different create_group payload', async () => {
    const key = 'mcp-group-mismatch-01'
    await checked('create_group', { idempotencyKey: key, group: { name: 'Group A', currency: '$', currencyCode: 'USD', participants: [] } })
    const failed = await h.mcp.failure({
      name: 'create_group',
      args: { idempotencyKey: key, group: { name: 'Group B', currency: '$', currencyCode: 'USD', participants: [] } },
      headers: alice,
    })
    expect(failed).toMatchObject({ code: 'BAD_REQUEST', message: 'This idempotency key was used for a different request' })
    const rows = await h.withDb((db) => db.select().from(groups).where(eq(groups.name, 'Group B')))
    expect(rows).toHaveLength(0)
  })

  it('replays the group as it was created, also after a rename', async () => {
    const args = { idempotencyKey: 'mcp-group-renamed-01', group: { name: 'Before the rename', currency: '$', currencyCode: 'USD', participants: [{ name: 'Sam' }] } }
    const first = await checked('create_group', args)
    await checked('update_group', { groupId: first['groupId'], expectedRevision: 1, changes: { name: 'After the rename' } })
    expect(await checked('create_group', args)).toEqual(first)
  })

  it('refuses unknown fields of the group and of its participants instead of dropping them', async () => {
    const group = { name: 'Typo group', currency: '$', currencyCode: 'USD' }
    const refused = [
      { group: { ...group, informtion: 'Door code', participants: [] } },
      { group: { ...group, participants: [{ name: 'Sam', email: 'sam@example.com' }] } },
    ]
    for (const args of refused) expect((await h.mcp.failure({ name: 'create_group', args, headers: alice })).code).toBe(SDK_INPUT_REFUSED)
    expect(await groupsNamed('Typo group')).toHaveLength(0)
  })

  it('creates distinct groups with fresh keys', async () => {
    const a = await checked('create_group', { group: { name: 'Fresh group', currency: '$', currencyCode: 'USD', participants: [] } }, bob)
    const b = await checked('create_group', { idempotencyKey: 'mcp-group-fresh-01', group: { name: 'Fresh group', currency: '$', currencyCode: 'USD', participants: [] } }, bob)
    const c = await checked('create_group', { idempotencyKey: 'mcp-group-fresh-02', group: { name: 'Fresh group', currency: '$', currencyCode: 'USD', participants: [] } }, bob)
    expect(new Set([a['groupId'], b['groupId'], c['groupId']]).size).toBe(3)
  })
})

describe('MCP manage_group_access idempotency', () => {
  it('replays invite without creating a second invitation or storing the secret URL', async () => {
    const args = { action: 'invite', groupId: 'g1', email: 'carol-idem@example.com', participantId: 'pc', idempotencyKey: 'mcp-invite-0001' }
    const first = await checked('manage_group_access', args)
    const invitation = first['invitation'] as { id: string; url: string }
    expect(invitation.url).toContain('/invite/')
    const token = invitation.url.split('/').at(-1) ?? ''

    const second = await checked('manage_group_access', args)
    expect(second).toEqual({ groupId: 'g1', joined: false })

    const rows = await h.withDb((db) => db.select().from(invitations).where(eq(invitations.participantId, 'pc')))
    expect(rows).toHaveLength(1)
    const events = await h.withDb((db) => db.select().from(activities).where(eq(activities.participantId, 'pc')))
    expect(events).toHaveLength(1)
    expect((await storedIdempotencyResponses()).join('\n')).not.toContain(token)
  })

  it('replays renew_invitation without revoking the issued link or storing the secret URL', async () => {
    const created = await checked('create_expense', {
      people: [
        { kind: 'account', id: 'me', userId: 'alice' },
        { kind: 'email', id: 'guest', name: 'Hank', email: 'hank-renew@example.com' },
      ],
      expense: mcpExpense({ paidBy: 'me', people: ['me', 'guest'], title: 'Private renew test' }),
    })
    const groupId = created['groupId'] as string
    const participantId = `${groupId}_guest`
    const args = { action: 'renew_invitation', groupId, participantId, idempotencyKey: 'mcp-renew-0001' }

    const first = await checked('manage_group_access', args)
    const renewed = first['invitation'] as { id: string; url: string }
    expect(renewed.url).toContain('/invite/')
    const token = renewed.url.split('/').at(-1) ?? ''

    const second = await checked('manage_group_access', args)
    expect(second).toEqual({ groupId, joined: false })

    const active = await h.withDb((db) =>
      db.execute<{ id: string }>(sql`SELECT id FROM invitations WHERE group_id = ${groupId} AND revoked_at IS NULL`).then((r) => r.rows),
    )
    expect(active.map((r) => r.id)).toEqual([renewed.id])
    expect((await storedIdempotencyResponses()).join('\n')).not.toContain(token)
  })

  it('still rejects a duplicate invite when idempotencyKey is omitted', async () => {
    const args = { action: 'invite', groupId: 'g1', email: 'dana-no-key@example.com', participantId: 'pd' }
    await checked('manage_group_access', args)
    const again = await h.mcp.failure({ name: 'manage_group_access', args, headers: alice })
    expect(again.code).toBe('CONFLICT')
  })
})
