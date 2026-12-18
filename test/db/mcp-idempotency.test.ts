// Idempotency for every creating MCP tool (create_expense grouped/payment/ungrouped,
// create_group, and manage_group_access invite/renew_invitation). Retries with the
// same idempotencyKey never duplicate records and never store secret URLs in
// idempotency_keys, while omitting the key or using a fresh key preserves existing behavior.
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { activities, expenses, groups, invitations, receiptUploads } from '../../db/schema/app'
import { mcpExpense } from '../kit/drafts'
import { id21Counter } from '../kit/ids'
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

const checked = (name: string, args: object, headers = alice) => checkedCall(h, { name, args, headers })

const groupedExpense = (title: string, extra = {}) =>
  mcpExpense({ paidBy: 'pa', people: ['pa', 'pb'], title, ...extra })

async function storedIdempotencyResponses() {
  return h.withDb((db) => db.execute<{ r: string }>(sql`SELECT response::text AS r FROM idempotency_keys`).then((res) => res.rows.map((row) => row.r)))
}

describe('MCP create_expense idempotency', () => {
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

  it('still allows omitting idempotencyKey or using a fresh key for distinct expenses', async () => {
    const a = await checked('create_expense', { groupId: 'g1', expense: groupedExpense('Distinct coffee') })
    const b = await checked('create_expense', { groupId: 'g1', expense: groupedExpense('Distinct coffee') })
    const c = await checked('create_expense', { groupId: 'g1', idempotencyKey: 'mcp-exp-fresh-01', expense: groupedExpense('Distinct coffee') })
    const d = await checked('create_expense', { groupId: 'g1', idempotencyKey: 'mcp-exp-fresh-02', expense: groupedExpense('Distinct coffee') })
    expect(new Set([a['expenseId'], b['expenseId'], c['expenseId'], d['expenseId']]).size).toBe(4)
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

  it('still creates distinct groups when idempotencyKey is omitted or fresh', async () => {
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
