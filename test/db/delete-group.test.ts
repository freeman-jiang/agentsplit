// Permanent group deletion (Option A: tombstone + receipt purge) across RPC,
// domain services, account deletion, operator admin command, and hourly jobs.
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { activities, deletedGroups, deletedReceipts, expenses, groups, invitations, memberships, receipts } from '../../db/schema/app'
import { appleRevoker } from '~/server/auth/apple'
import { makeDb } from '~/server/core/db'
import { deleteGroup, groupsCreated } from '~/server/groups'
import { deleteAccountCommand } from '~/server/main/admin-commands'
import { MCP_TOOLS } from '~/server/mcp/tools'
import { receiptKey } from '~/server/receipts'
import { storageUsage } from '~/server/storage'
import { Forbidden } from '~/shared/api'
import { GROUP_DENIED } from '~/shared/errors'
import { draft } from '../kit/drafts'
import { counter } from '../kit/ids'
import { png } from '../kit/images'
import { principal } from '../kit/people'
import { scheduledRun } from '../kit/recurring'
import { receiptUpload } from '../kit/upload'
import { BASE, startHarness, webRpc, type Harness } from './harness'

let h: Harness
const cookies = new Map<string, string>()
const nextKey = counter('delg-key')
const nextExp = counter('delg-exp')

async function ensureAccount(id: string, name: string) {
  if (!cookies.has(id)) cookies.set(id, (await h.account(id, { name })).cookie)
  return cookies.get(id)!
}

async function rpcOk<T = Record<string, unknown>>(userId: string, tag: string, payload: object | null): Promise<T> {
  const { exit } = await webRpc(h, { tag, cookie: cookies.get(userId) ?? '', payload })
  if (exit._tag !== 'Success') throw new Error(`${tag}: ${JSON.stringify(exit)}`)
  return exit.value as T
}

async function uploadReceipt(userId: string, groupId: string) {
  const res = await h.fetch(
    await receiptUpload({ baseUrl: BASE, groupId, file: png({ width: 32, height: 32, bytes: 96 }), cookie: cookies.get(userId) ?? '' }),
  )
  expect(res.status).toBe(200)
  return (await res.json()) as { id: string; url: string; width: number; height: number }
}

beforeAll(async () => {
  h = await startHarness()
})
afterAll(() => h.close())

describe('deleting a group', () => {
  it('exposes no MCP tool and refuses agent or API-key callers', async () => {
    expect(MCP_TOOLS.map((t) => t.name)).not.toContain('delete_group')
    await ensureAccount('dg-agent-owner', 'Agent Owner')
    const created = await rpcOk<{ id: string; revision: number }>('dg-agent-owner', 'groups.create', {
      idempotencyKey: nextKey(),
      group: { name: 'Agent Guard', slug: null, information: '', defaultCurrency: 'USD', participants: [] },
    })
    for (const caller of [
      principal('dg-agent-owner', { source: 'agent' }),
      principal('dg-agent-owner', { source: 'web', agentKeyId: 'key-1' }),
    ]) {
      await expect(
        h.tx((db) => deleteGroup(db, { principal: caller, groupId: created.id, expectedRevision: created.revision, idempotencyKey: nextKey() })),
      ).rejects.toBeInstanceOf(Forbidden)
    }
    expect(await rpcOk('dg-agent-owner', 'groups.get', { groupId: created.id })).toMatchObject({ id: created.id })
  })

  it('deletes a sole-member group, releases its slug, revokes invitations, purges all receipts, keeps ledger rows and groupsCreated, and handles idempotent retries', async () => {
    await ensureAccount('dg-alice', 'Alice')
    await ensureAccount('dg-bob', 'Bob')
    await ensureAccount('dg-cara', 'Cara')

    // Create a group with a slug, an unlinked placeholder (Dana), an invitee (Cara), and a joined member (Bob) who later leaves.
    const created = await rpcOk<{ id: string; slug: string | null; revision: number }>('dg-alice', 'groups.create', {
      idempotencyKey: nextKey(),
      group: {
        name: 'Solo Trip',
        slug: 'solo-trip-slug',
        information: 'Old trip',
        defaultCurrency: 'USD',
        participants: [{ name: 'Bob' }, { name: 'Cara' }, { name: 'Dana' }, { name: 'Eli' }],
      },
    })
    const beforeDetails = await rpcOk<{
      revision: number
      canDelete: boolean
      people: { id: string; name: string }[]
    }>('dg-alice', 'groups.details', { groupId: created.id })
    expect(beforeDetails.canDelete).toBe(true)

    const aliceP = beforeDetails.people.find((p) => p.name === 'Alice')!.id
    const bobP = beforeDetails.people.find((p) => p.name === 'Bob')!.id
    const caraP = beforeDetails.people.find((p) => p.name === 'Cara')!.id
    const eliP = beforeDetails.people.find((p) => p.name === 'Eli')!.id

    // Invite and join Bob; invite Cara (remains pending).
    const bobInv = await rpcOk<{ invitation: { url: string; id: string } }>('dg-alice', 'groups.access', {
      idempotencyKey: nextKey(),
      request: { action: 'invite', groupId: created.id, email: 'dg-bob@example.com', participantId: bobP },
    })
    await rpcOk('dg-bob', 'groups.access', {
      idempotencyKey: nextKey(),
      request: { action: 'join', shareUrl: bobInv.invitation.url },
    })
    const caraInv = await rpcOk<{ invitation: { url: string; id: string } }>('dg-alice', 'groups.access', {
      idempotencyKey: nextKey(),
      request: { action: 'invite', groupId: created.id, email: 'dg-cara@example.com', participantId: caraP },
    })

    // With 2 active members, canDelete is false and deletion is refused for both Bob (non-admin) and Alice (2 active members).
    expect((await rpcOk<{ canDelete: boolean }>('dg-alice', 'groups.details', { groupId: created.id })).canDelete).toBe(false)
    const dirWithTwo = await rpcOk<{ groups: { id: string; canDelete: boolean }[] }>('dg-alice', 'groups.directory', { offset: 0 })
    expect(dirWithTwo.groups.find((g) => g.id === created.id)?.canDelete).toBe(false)

    const bobRefused = await webRpc(h, {
      tag: 'groups.delete',
      cookie: cookies.get('dg-bob')!,
      payload: { groupId: created.id, expectedRevision: beforeDetails.revision, idempotencyKey: nextKey() },
    })
    expect(JSON.stringify(bobRefused.exit)).toContain('Only group admins can delete a group.')

    const twoMemberRefused = await webRpc(h, {
      tag: 'groups.delete',
      cookie: cookies.get('dg-alice')!,
      payload: { groupId: created.id, expectedRevision: beforeDetails.revision, idempotencyKey: nextKey() },
    })
    expect(JSON.stringify(twoMemberRefused.exit)).toContain('Only the last remaining member can delete a group.')

    // Both Alice and Bob upload receipts; Alice adds a recurring expense.
    const aliceReceipt = await uploadReceipt('dg-alice', created.id)
    const bobReceipt = await uploadReceipt('dg-bob', created.id)
    const aliceKey = receiptKey(aliceReceipt.url)!
    const bobKey = receiptKey(bobReceipt.url)!
    expect(h.storage.objects.has(aliceKey)).toBe(true)
    expect(h.storage.objects.has(bobKey)).toBe(true)

    await rpcOk('dg-alice', 'expenses.create', {
      groupId: created.id,
      expenseId: nextExp(),
      idempotencyKey: nextKey(),
      expense: {
        ...draft({
          payer: aliceP,
          people: [aliceP, bobP],
          title: 'Hotel',
          amount: '80.00',
          expenseDate: '2026-01-01',
          recurrence: 'monthly',
        }),
        documents: [aliceReceipt, bobReceipt],
      },
    })

    // Bob leaves (former member active=false), Eli is soft-deleted, Dana remains an unlinked placeholder.
    await rpcOk('dg-bob', 'groups.access', {
      idempotencyKey: nextKey(),
      request: { action: 'leave', groupId: created.id },
    })
    // Bob's receipt now counts in Bob's elsewhereBytes.
    const bobBefore = await h.withDb((db) => storageUsage(db, { principal: principal('dg-bob') }))
    expect(bobBefore.receipts.usedBytes).toBe(96)
    expect(bobBefore.receipts.elsewhereBytes).toBe(96)

    const deletedEli = await rpcOk<{ revision: number }>('dg-alice', 'groups.deletePerson', {
      groupId: created.id,
      expectedRevision: beforeDetails.revision,
      idempotencyKey: nextKey(),
      participantId: eliP,
    })

    // Now Alice is the sole active member: former member Bob, soft-deleted Eli, and placeholder Dana do NOT block deletion.
    expect((await rpcOk<{ canDelete: boolean }>('dg-alice', 'groups.details', { groupId: created.id })).canDelete).toBe(true)
    const dirSolo = await rpcOk<{ groups: { id: string; canDelete: boolean; revision: number }[] }>('dg-alice', 'groups.directory', { offset: 0 })
    expect(dirSolo.groups.find((g) => g.id === created.id)).toMatchObject({ canDelete: true, revision: deletedEli.revision })

    // Stale expectedRevision is rejected with Conflict.
    const stale = await webRpc(h, {
      tag: 'groups.delete',
      cookie: cookies.get('dg-alice')!,
      payload: { groupId: created.id, expectedRevision: deletedEli.revision - 1, idempotencyKey: nextKey() },
    })
    expect(JSON.stringify(stale.exit)).toContain('Conflict')

    // Count groupsCreated before delete.
    const createdBefore = await h.withDb((db) => db.execute<{ count: number }>(sql`SELECT ${groupsCreated('dg-alice')} AS count`).then((r) => r.rows[0]!.count))

    // Delete via slug with an idempotency key.
    const delKey = nextKey()
    const deleted = await rpcOk<{ id: string; deleted: true }>('dg-alice', 'groups.delete', {
      groupId: 'solo-trip-slug',
      expectedRevision: deletedEli.revision,
      idempotencyKey: delKey,
    })
    expect(deleted).toEqual({ id: created.id, deleted: true })

    // Idempotent replay with the same key and slug returns the stored answer without erroring or double-writing.
    const replayed = await rpcOk<{ id: string; deleted: true }>('dg-alice', 'groups.delete', {
      groupId: 'solo-trip-slug',
      expectedRevision: deletedEli.revision,
      idempotencyKey: delKey,
    })
    expect(replayed).toEqual({ id: created.id, deleted: true })

    // A second call with a new key is denied.
    const again = await webRpc(h, {
      tag: 'groups.delete',
      cookie: cookies.get('dg-alice')!,
      payload: { groupId: created.id, expectedRevision: deletedEli.revision + 1, idempotencyKey: nextKey() },
    })
    expect(JSON.stringify(again.exit)).toContain(GROUP_DENIED)

    // Verify DB state: tombstone exists, slug is NULL, membership inactive, invitation revoked, ledger rows intact, groupsCreated unchanged.
    const state = await h.withDb(async (db) => ({
      tombstone: await db.select().from(deletedGroups).where(eq(deletedGroups.groupId, created.id)),
      group: await db.select().from(groups).where(eq(groups.id, created.id)),
      members: await db.select().from(memberships).where(eq(memberships.groupId, created.id)),
      caraInv: await db.select().from(invitations).where(eq(invitations.id, caraInv.invitation.id)),
      expenses: await db.select().from(expenses).where(eq(expenses.groupId, created.id)),
      activities: await db.select().from(activities).where(eq(activities.groupId, created.id)),
      receipts: await db.select().from(receipts).where(eq(receipts.groupId, created.id)),
      deletedReceipts: await db.select().from(deletedReceipts),
      createdAfter: (await db.execute<{ count: number }>(sql`SELECT ${groupsCreated('dg-alice')} AS count`)).rows[0]!.count,
    }))
    expect(state.tombstone).toHaveLength(1)
    expect(state.tombstone[0]?.deletedBy).toBe('dg-alice')
    expect(state.group[0]?.slug).toBeNull()
    expect(state.members.every((m) => !m.active)).toBe(true)
    expect(state.caraInv[0]?.revokedAt).toBeInstanceOf(Date)
    expect(state.expenses).toHaveLength(1)
    expect(state.activities.length).toBeGreaterThanOrEqual(3)
    expect(state.receipts).toHaveLength(2)
    expect(state.createdAfter).toBe(createdBefore)

    // Both receipts (Alice's and former member Bob's) are marked in deleted_receipts, purged from storage, and freed from quotas.
    for (const rId of [aliceReceipt.id, bobReceipt.id]) {
      const row = state.deletedReceipts.find((d) => d.receiptId === rId)
      expect(row).toBeDefined()
      expect(row?.purgedAt).toBeInstanceOf(Date)
    }
    expect(h.storage.objects.has(aliceKey)).toBe(false)
    expect(h.storage.objects.has(bobKey)).toBe(false)
    const aliceAfter = await h.withDb((db) => storageUsage(db, { principal: principal('dg-alice') }))
    const bobAfter = await h.withDb((db) => storageUsage(db, { principal: principal('dg-bob') }))
    expect(aliceAfter.receipts.usedBytes).toBe(0)
    expect(bobAfter.receipts.usedBytes).toBe(0)
    expect(bobAfter.receipts.elsewhereBytes).toBe(0)

    // Group is hidden from directory, reads, redirects, invitations, and recurring runs.
    const dirAfter = await rpcOk<{ groups: { id: string }[] }>('dg-alice', 'groups.directory', { offset: 0 })
    expect(dirAfter.groups.find((g) => g.id === created.id)).toBeUndefined()
    for (const ref of [created.id, 'solo-trip-slug']) {
      const readRes = await webRpc(h, { tag: 'groups.get', cookie: cookies.get('dg-alice')!, payload: { groupId: ref } })
      expect(JSON.stringify(readRes.exit)).toContain(GROUP_DENIED)
    }
    const redirectRes = await h.fetch(new Request(`${BASE}/groups/${created.id}`, { headers: { cookie: cookies.get('dg-alice')! } }))
    expect(redirectRes.status).toBe(200) // SPA fallback, no 307 redirect

    const caraToken = caraInv.invitation.url.split('/invite/')[1]!
    expect(await rpcOk('dg-cara', 'invitations.preview', { token: caraToken })).toEqual({ status: 'unavailable' })
    const caraJoin = await webRpc(h, {
      tag: 'groups.access',
      cookie: cookies.get('dg-cara')!,
      payload: { idempotencyKey: nextKey(), request: { action: 'join', shareUrl: caraInv.invitation.url } },
    })
    expect(caraJoin.exit._tag).toBe('Failure')
    // Already-accepted invitation link also cannot resurrect the group.
    const bobRejoin = await webRpc(h, {
      tag: 'groups.access',
      cookie: cookies.get('dg-bob')!,
      payload: { idempotencyKey: nextKey(), request: { action: 'join', shareUrl: bobInv.invitation.url } },
    })
    expect(bobRejoin.exit._tag).toBe('Failure')

    // Hourly recurring job does not materialize occurrences for a deleted group.
    expect(await scheduledRun(makeDb(h.pool), { today: '2026-02-05', groupId: created.id })).toEqual([])

    // Another user can reuse the freed slug immediately.
    const reused = await rpcOk<{ id: string; slug: string | null }>('dg-bob', 'groups.create', {
      idempotencyKey: nextKey(),
      group: { name: 'New Solo Trip', slug: 'solo-trip-slug', information: '', defaultCurrency: 'USD', participants: [] },
    })
    expect(reused.slug).toBe('solo-trip-slug')
  })

  it('refuses deleting a private expense context', async () => {
    await ensureAccount('dg-priv', 'Priv User')
    const contextId = await h.privateContext({ owner: 'dg-priv', expenseId: nextExp() })
    const [row] = await h.withDb((db) => db.select({ revision: groups.revision }).from(groups).where(eq(groups.id, contextId)))
    const res = await webRpc(h, {
      tag: 'groups.delete',
      cookie: cookies.get('dg-priv')!,
      payload: { groupId: contextId, expectedRevision: row!.revision, idempotencyKey: nextKey() },
    })
    expect(JSON.stringify(res.exit)).toContain('A private expense is not a named group')
  })
})

describe('orphaned groups on account deletion', () => {
  it('automatically deletes sole-member named groups and purges their receipts while keeping multi-member groups intact', async () => {
    await ensureAccount('oa-solo', 'Solo Sam')
    await ensureAccount('oa-shared-admin', 'Shared Admin')
    await ensureAccount('oa-former', 'Former Fran')
    await ensureAccount('oa-invitee', 'Invitee Ivy')

    // 1. Named group where oa-solo is the sole remaining active member (with a former member's receipt and a pending invite).
    const orphan = await rpcOk<{ id: string; slug: string | null }>('oa-solo', 'groups.create', {
      idempotencyKey: nextKey(),
      group: { name: 'Orphaned Group', slug: 'orphan-slug', information: '', defaultCurrency: 'USD', participants: [{ name: 'Fran' }, { name: 'Ivy' }] },
    })
    const orphanDetails = await rpcOk<{ people: { id: string; name: string }[] }>('oa-solo', 'groups.details', { groupId: orphan.id })
    const franP = orphanDetails.people.find((p) => p.name === 'Fran')!.id
    const ivyP = orphanDetails.people.find((p) => p.name === 'Ivy')!.id

    const franInv = await rpcOk<{ invitation: { url: string } }>('oa-solo', 'groups.access', {
      idempotencyKey: nextKey(),
      request: { action: 'invite', groupId: orphan.id, email: 'oa-former@example.com', participantId: franP },
    })
    await rpcOk('oa-former', 'groups.access', { idempotencyKey: nextKey(), request: { action: 'join', shareUrl: franInv.invitation.url } })
    const franReceipt = await uploadReceipt('oa-former', orphan.id)
    const soloReceipt = await uploadReceipt('oa-solo', orphan.id)
    await rpcOk('oa-former', 'groups.access', { idempotencyKey: nextKey(), request: { action: 'leave', groupId: orphan.id } })

    const ivyInv = await rpcOk<{ invitation: { id: string; url: string } }>('oa-solo', 'groups.access', {
      idempotencyKey: nextKey(),
      request: { action: 'invite', groupId: orphan.id, email: 'oa-invitee@example.com', participantId: ivyP },
    })

    // 2. Multi-member named group where oa-solo is a regular member alongside oa-shared-admin.
    const shared = await rpcOk<{ id: string }>('oa-shared-admin', 'groups.create', {
      idempotencyKey: nextKey(),
      group: { name: 'Kept Shared Group', slug: 'kept-shared-slug', information: '', defaultCurrency: 'USD', participants: [{ name: 'Sam' }] },
    })
    const sharedDetails = await rpcOk<{ people: { id: string; name: string }[] }>('oa-shared-admin', 'groups.details', { groupId: shared.id })
    const samP = sharedDetails.people.find((p) => p.name === 'Sam')!.id
    const samInv = await rpcOk<{ invitation: { url: string } }>('oa-shared-admin', 'groups.access', {
      idempotencyKey: nextKey(),
      request: { action: 'invite', groupId: shared.id, email: 'oa-solo@example.com', participantId: samP },
    })
    await rpcOk('oa-solo', 'groups.access', { idempotencyKey: nextKey(), request: { action: 'join', shareUrl: samInv.invitation.url } })
    const sharedReceipt = await uploadReceipt('oa-solo', shared.id)

    // 3. Private context owned by oa-solo (should NOT enter deleted_groups).
    const privId = await h.privateContext({ owner: 'oa-solo', expenseId: nextExp() })

    // Delete oa-solo's account via web RPC.
    const deleted = await rpcOk<{ deleted: true; groupsLeft: number }>('oa-solo', 'account.delete', null)
    expect(deleted).toMatchObject({ deleted: true, groupsLeft: 3 })

    // Orphaned group is tombstoned, slug freed, invitation revoked, both receipts purged from bucket.
    const [orphanTombstone] = await h.withDb((db) => db.select().from(deletedGroups).where(eq(deletedGroups.groupId, orphan.id)))
    expect(orphanTombstone?.deletedBy).toBe('oa-solo')
    const [orphanRow] = await h.withDb((db) => db.select().from(groups).where(eq(groups.id, orphan.id)))
    expect(orphanRow?.slug).toBeNull()
    const [ivyInvRow] = await h.withDb((db) => db.select().from(invitations).where(eq(invitations.id, ivyInv.invitation.id)))
    expect(ivyInvRow?.revokedAt).toBeInstanceOf(Date)
    expect(h.storage.objects.has(receiptKey(soloReceipt.url)!)).toBe(false)
    expect(h.storage.objects.has(receiptKey(franReceipt.url)!)).toBe(false)
    const franUsage = await h.withDb((db) => storageUsage(db, { principal: principal('oa-former') }))
    expect(franUsage.receipts.usedBytes).toBe(0)

    // Freed slug can be reused.
    const claimed = await rpcOk<{ slug: string | null }>('oa-shared-admin', 'groups.create', {
      idempotencyKey: nextKey(),
      group: { name: 'Reclaimed', slug: 'orphan-slug', information: '', defaultCurrency: 'USD', participants: [] },
    })
    expect(claimed.slug).toBe('orphan-slug')

    // Multi-member group and its receipt remain completely intact; private context is not in deleted_groups.
    expect(await h.withDb((db) => db.select().from(deletedGroups).where(eq(deletedGroups.groupId, shared.id)))).toEqual([])
    expect(await h.withDb((db) => db.select().from(deletedGroups).where(eq(deletedGroups.groupId, privId)))).toEqual([])
    expect(await rpcOk('oa-shared-admin', 'groups.get', { groupId: 'kept-shared-slug' })).toMatchObject({ id: shared.id, name: 'Kept Shared Group' })
    expect(h.storage.objects.has(receiptKey(sharedReceipt.url)!)).toBe(true)
  })

  it('purges orphaned group receipts when deleted via the operator deleteAccountCommand', async () => {
    await ensureAccount('op-solo', 'Operator Solo')
    const created = await rpcOk<{ id: string }>('op-solo', 'groups.create', {
      idempotencyKey: nextKey(),
      group: { name: 'Operator Orphan', slug: 'op-orphan-slug', information: '', defaultCurrency: 'USD', participants: [] },
    })
    const uploaded = await uploadReceipt('op-solo', created.id)
    const key = receiptKey(uploaded.url)!
    expect(h.storage.objects.has(key)).toBe(true)

    const result = await deleteAccountCommand({
      db: makeDb(h.pool),
      who: 'op-solo@example.com',
      revokeApple: appleRevoker(undefined),
      bucket: h.storage.bucket,
    })
    expect(result.exitCode).toBe(0)
    expect(await h.withDb((db) => db.select().from(deletedGroups).where(eq(deletedGroups.groupId, created.id)))).toHaveLength(1)
    expect(h.storage.objects.has(key)).toBe(false)
    const [dr] = await h.withDb((db) => db.select().from(deletedReceipts).where(eq(deletedReceipts.receiptId, uploaded.id)))
    expect(dr?.purgedAt).toBeInstanceOf(Date)
  })
})
