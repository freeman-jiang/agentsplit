// Exercise the real group lock. Only the application clock moves. The
// database and the deadline for observing the wait use real time.
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { user } from '../../db/schema/auth'
import { changeAccess } from '~/server/groups'
import * as invitations from '~/server/invitations'
import { testDatabase, type TestDatabase } from '../kit/database'
import { principal, userRows } from '../kit/people'
import { seedHousehold } from '../kit/seed'
import { waitFor } from '../kit/wait'

const baseUrl = 'https://example.test'
let database: TestDatabase
beforeAll(async () => {
  database = await testDatabase()
  database.pool.options.connectionTimeoutMillis = 4_000
  database.pool.options.lock_timeout = 3_000
  database.pool.options.statement_timeout = 5_000
  database.pool.options.query_timeout = 6_000
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})
afterAll(() => database.close())

async function invite(groupId: string) {
  const guest = principal(`${groupId}-guest`)
  const participantId = `${groupId}-p`
  return database.tx(async (db) => {
    const { owner } = await seedHousehold(db, {
      groupId, slug: groupId, name: 'Home',
      people: [{ id: `${groupId}-a`, name: 'Alice', userId: `${groupId}-owner` }, { id: participantId, name: 'Bob' }],
    })
    await db.insert(user).values(userRows([guest], { verified: true }))
    const { invitation } = await changeAccess(db, {
      principal: owner, baseUrl, idempotencyKey: `invite-${groupId}`,
      request: { action: 'invite', groupId, participantId, email: guest.email },
    })
    if (!invitation?.url) throw new Error('Expected a new invitation')
    return { groupId, owner, guest, id: invitation.id, shareUrl: invitation.url, expires: Date.parse(invitation.expiresAt) }
  })
}

type Fixture = Awaited<ReturnType<typeof invite>>
// All offsets are milliseconds from expiry. On a retry, the first decision
// advances the clock but the transaction rolls back before it can commit.
const schedules = [
  { name: 'before', offset: -1, advance: 0, action: 'join', acceptedMs: -1 },
  { name: 'crossing', offset: -1, advance: 2, action: 'join', acceptedMs: -1 },
  { name: 'exact', offset: 0, advance: 0, action: 'join', acceptedMs: null },
  { name: 'after', offset: 1, advance: 0, action: 'join', acceptedMs: null },
  { name: 'cancelled', offset: -1, advance: 0, action: 'cancel', acceptedMs: null },
  { name: 'retry-before', offset: -3, advance: 2, action: 'retry', acceptedMs: -1 },
  { name: 'retry-exact', offset: -2, advance: 2, action: 'retry', acceptedMs: null },
] as const
type Schedule = typeof schedules[number]

async function checkState(data: { fixture: Fixture; acceptedMs: number | null; revoked: boolean }) {
  const { fixture, acceptedMs, revoked } = data
  type State = { accepted_ms: number | null; revoked: boolean; active: boolean | null; events: number; replies: number }
  const state = await database.pool.query<State>(`
    SELECT (extract(epoch FROM i.accepted_at - i.expires_at) * 1000)::float8 AS accepted_ms,
      i.revoked_at IS NOT NULL AS revoked,
      (SELECT m.active FROM memberships m WHERE m.group_id = i.group_id AND m.user_id = $2) AS active,
      (SELECT count(*)::int FROM idempotency_keys WHERE key = $3) AS replies,
      (SELECT count(*)::int FROM activities a WHERE a.group_id = i.group_id AND a.type = 'join_group') AS events
    FROM invitations i WHERE i.id = $1`, [fixture.id, fixture.guest.userId, `join-${fixture.groupId}`])
  const accepted = acceptedMs !== null
  expect(state.rows).toEqual([{
    accepted_ms: acceptedMs, revoked, active: accepted ? true : null, events: accepted ? 1 : 0, replies: accepted ? 1 : 0,
  }])
}

function submit(data: { fixture: Fixture; retry: boolean }) {
  const { fixture: f, retry } = data
  let attempts = 0
  const join = database.tx(async (tx) => {
    attempts++
    if (retry && attempts === 2) await checkState({ fixture: f, acceptedMs: null, revoked: false })
    const result = await changeAccess(tx, {
      principal: f.guest, baseUrl, idempotencyKey: `join-${f.groupId}`,
      request: { action: 'join', shareUrl: f.shareUrl },
    })
    if (retry && attempts === 1) await tx.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`)
    return result
  })
  return Promise.allSettled([join])
}

async function behindLock(data: { fixture: Fixture; schedule: Schedule }) {
  const { fixture: f, schedule } = data
  const decisionAt = f.expires + schedule.offset
  const problem = invitations.invitationProblem
  let decisions = 0
  let pending: ReturnType<typeof submit> | undefined
  const hold = () => database.withDb((db) => db.transaction(async (holder) => {
    const [lock] = (await holder.execute<{ pid: number }>(sql`
      SELECT pg_backend_pid() AS pid FROM groups WHERE id = ${f.groupId} FOR UPDATE`)).rows
    if (!lock) throw new Error('Expected the group lock')
    pending = submit({ fixture: f, retry: schedule.action === 'retry' })
    await waitFor(async () => {
      const waiting = await database.pool.query<{ waiting: boolean }>(`
        SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))) AS waiting`, [lock.pid])
      return waiting.rows[0]?.waiting === true
    }, { timeoutMs: 1_500, what: 'the join to wait for the group lock' })
    if (schedule.action === 'cancel') {
      await changeAccess(holder, {
        principal: f.owner, baseUrl, idempotencyKey: `cancel-${f.groupId}`,
        request: { action: 'revoke_invitation', groupId: f.groupId, invitationId: f.id },
      })
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(decisionAt)
    // Advance between the real decision and its write. A check of the
    // participant's other memberships can span the expiry instant.
    vi.spyOn(invitations, 'invitationProblem').mockImplementation((input) => {
      const result = problem(input)
      decisions++
      vi.setSystemTime(Date.now() + schedule.advance)
      return result
    })
  }))
  try {
    await hold()
  } catch (cause) {
    // The rollback unblocks a waiting join. Finish it before resetting the clock.
    await pending
    throw cause
  }
  if (!pending) throw new Error('Expected a waiting join')
  const [outcome] = await pending
  if (schedule.action === 'retry') expect(decisions).toBe(2)
  else expect(decisions).toBeGreaterThan(0)
  return outcome
}

it.each(schedules)('records the join decision after the group lock ($name)', async (schedule) => {
  const fixture = await invite(`time-${schedule.name}`)
  const outcome = await behindLock({ fixture, schedule })
  const { acceptedMs } = schedule
  const revoked = schedule.action === 'cancel'
  await checkState({ fixture, acceptedMs, revoked })
  if (acceptedMs === null) {
    expect(outcome).toMatchObject({ status: 'rejected', reason: { _tag: 'Forbidden' } })
    return
  }
  expect(outcome).toMatchObject({ status: 'fulfilled', value: { joined: true } })
  vi.setSystemTime(fixture.expires + 1)
  const [replay] = await submit({ fixture, retry: false })
  expect(replay).toEqual(outcome)
  await checkState({ fixture, acceptedMs, revoked })
})
