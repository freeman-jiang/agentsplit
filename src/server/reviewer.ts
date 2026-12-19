// Idempotent seeder for the single synthetic directory review account and its
// Demo Trip group. Refuses any real, OAuth-linked, or previously deleted account.
import { eq, sql } from 'drizzle-orm'
import { deletedAccounts, deletedGroups, expenses, groups } from '../../db/schema/app'
import * as authSchema from '../../db/schema/auth'
import { Invalid } from '../shared/api'
import { EMAIL, normalizeEmail } from '../shared/groups'
import type { ExpenseDraft } from '../shared/expense-rules'
import type { Principal } from './core/access'
import { serializable, type Db } from './core/db'
import { REVIEWER_DEMO_GROUP_ID, REVIEWER_DISPLAY_NAME, REVIEWER_USER_ID } from './core/reviewer'
import { writeNewGroup } from './groups'
import { createExpense } from './ledger'

const PARTICIPANTS = {
  reviewer: { id: 'reviewer-demo-p-reviewer', name: REVIEWER_DISPLAY_NAME },
  alex: { id: 'reviewer-demo-p-alex', name: 'Alex' },
  sam: { id: 'reviewer-demo-p-sam', name: 'Sam' },
  priya: { id: 'reviewer-demo-p-priya', name: 'Priya' },
} as const

const ALL_PARTICIPANT_IDS = [PARTICIPANTS.reviewer.id, PARTICIPANTS.alex.id, PARTICIPANTS.sam.id, PARTICIPANTS.priya.id] as const

const evenExpense = (data: {
  id: string
  title: string
  vendor: string
  amount: string
  expenseDate: string
  payer: string
  people: readonly string[]
}): { readonly id: string; readonly draft: ExpenseDraft } => ({
  id: data.id,
  draft: {
    kind: 'expense',
    title: data.title,
    vendor: data.vendor,
    notes: '',
    categoryId: 0,
    expenseDate: data.expenseDate,
    currency: 'USD',
    amount: data.amount,
    payers: [{ participantId: data.payer, amount: data.amount }],
    splitMode: 'evenly',
    shares: data.people.map((participantId) => ({ participantId, weight: '1' })),
    recurrence: 'none',
  },
})

const DEMO_EXPENSES = [
  evenExpense({
    id: 'reviewer-demo-exp-1',
    title: 'Harbor Grill',
    vendor: 'Harbor Grill',
    amount: '120.00',
    expenseDate: '2026-12-10',
    payer: PARTICIPANTS.reviewer.id,
    people: ALL_PARTICIPANT_IDS,
  }),
  evenExpense({
    id: 'reviewer-demo-exp-2',
    title: 'Grocery run',
    vendor: 'Fresh Market',
    amount: '84.00',
    expenseDate: '2026-12-11',
    payer: PARTICIPANTS.alex.id,
    people: ALL_PARTICIPANT_IDS,
  }),
  evenExpense({
    id: 'reviewer-demo-exp-3',
    title: 'Museum tickets',
    vendor: 'City Museum',
    amount: '64.00',
    expenseDate: '2026-12-12',
    payer: PARTICIPANTS.sam.id,
    people: ALL_PARTICIPANT_IDS,
  }),
  evenExpense({
    id: 'reviewer-demo-exp-4',
    title: 'Airport taxi',
    vendor: 'Metro Cab',
    amount: '48.00',
    expenseDate: '2026-12-13',
    payer: PARTICIPANTS.priya.id,
    people: [PARTICIPANTS.reviewer.id, PARTICIPANTS.alex.id, PARTICIPANTS.priya.id],
  }),
] as const

export type SeedReviewerResult = {
  readonly userId: string
  readonly email: string
  readonly groupId: string
  readonly userCreated: boolean
  readonly groupCreated: boolean
  readonly expensesCreated: number
}

/**
 * Creates or updates the single synthetic reviewer user (`reviewer-demo-account`)
 * and seeds its `Demo Trip` group and sample expenses idempotently.
 *
 * Fails closed if:
 * - `email` already belongs to a user whose ID is not `reviewer-demo-account`;
 * - `reviewer-demo-account` was previously deleted (`deleted_accounts`);
 * - `reviewer-demo-account` has any OAuth provider link (`account`).
 */
export async function seedReviewerAccount(db: Db, data: { email: string }): Promise<SeedReviewerResult> {
  const email = normalizeEmail(data.email)
  if (!EMAIL.test(email)) throw new Invalid({ message: 'Provide a valid email address for the reviewer account.', field: 'email' })

  return serializable(db, async (tx) => {
    const emailOwners = await tx.execute<{ id: string }>(sql`SELECT id FROM "user" WHERE lower(email) = ${email}`)
    if (emailOwners.rows.some((row) => row.id !== REVIEWER_USER_ID))
      throw new Invalid({ message: 'Refusing to seed reviewer account: email belongs to another account.', reason: 'state' })

    const [deleted] = await tx.select({ userId: deletedAccounts.userId }).from(deletedAccounts).where(eq(deletedAccounts.userId, REVIEWER_USER_ID))
    if (deleted) throw new Invalid({ message: 'Refusing to seed reviewer account: account was previously deleted.', reason: 'state' })

    const oauthRows = await tx.select({ id: authSchema.account.id }).from(authSchema.account).where(eq(authSchema.account.userId, REVIEWER_USER_ID))
    if (oauthRows.length > 0) throw new Invalid({ message: 'Refusing to seed reviewer account: account has an OAuth provider link.', reason: 'state' })

    const now = new Date()
    const [existingUser] = await tx.select({ id: authSchema.user.id }).from(authSchema.user).where(eq(authSchema.user.id, REVIEWER_USER_ID))
    let userCreated = false
    if (!existingUser) {
      await tx.insert(authSchema.user).values({
        id: REVIEWER_USER_ID,
        name: REVIEWER_DISPLAY_NAME,
        email,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      userCreated = true
    } else {
      await tx
        .update(authSchema.user)
        .set({ name: REVIEWER_DISPLAY_NAME, email, emailVerified: true, updatedAt: now })
        .where(eq(authSchema.user.id, REVIEWER_USER_ID))
    }

    const reviewerPrincipal: Principal = {
      userId: REVIEWER_USER_ID,
      name: REVIEWER_DISPLAY_NAME,
      email,
      source: 'web',
      agentKeyId: null,
    }

    const [existingGroup] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, REVIEWER_DEMO_GROUP_ID))
    let groupCreated = false
    if (!existingGroup) {
      await writeNewGroup(tx, {
        group: {
          id: REVIEWER_DEMO_GROUP_ID,
          slug: null,
          name: 'Demo Trip',
          information: 'Synthetic sample group for directory review.',
          defaultCurrency: 'USD',
        },
        people: [PARTICIPANTS.reviewer, PARTICIPANTS.alex, PARTICIPANTS.sam, PARTICIPANTS.priya],
        members: [{ userId: REVIEWER_USER_ID, participantId: PARTICIPANTS.reviewer.id, role: 'admin' }],
        creator: reviewerPrincipal,
      })
      groupCreated = true
    }

    const [groupDeleted] = await tx.select({ groupId: deletedGroups.groupId }).from(deletedGroups).where(eq(deletedGroups.groupId, REVIEWER_DEMO_GROUP_ID))
    let expensesCreated = 0
    if (!groupDeleted) {
      for (const sample of DEMO_EXPENSES) {
        const [existingExpense] = await tx.select({ id: expenses.id }).from(expenses).where(eq(expenses.id, sample.id))
        if (existingExpense) continue
        await createExpense(tx, {
          principal: reviewerPrincipal,
          groupId: REVIEWER_DEMO_GROUP_ID,
          expenseId: sample.id,
          idempotencyKey: null,
          expense: sample.draft,
        })
        expensesCreated++
      }
    }

    return {
      userId: REVIEWER_USER_ID,
      email,
      groupId: REVIEWER_DEMO_GROUP_ID,
      userCreated,
      groupCreated,
      expensesCreated,
    }
  })
}
