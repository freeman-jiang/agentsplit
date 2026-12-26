// The rules of the payment form, apart from its controls, so the web form and
// the iPhone app (scripts/ios-ledger.ts) check a payment with the same code.
import type { CurrencyCode } from '~/shared/currencies'
import { validateExpense, type ExpenseDraft, type ResolvedExpense } from '~/shared/expense-rules'
import { CATEGORY, type ExpenseKind, type Recurrence } from '~/shared/vocabulary'
import { checkEntry } from './number-entry'

/** What the payment form asks for. */
export type PaymentFields = { readonly from: string; readonly to: string; readonly amount: string; readonly currency: CurrencyCode; readonly date: string; readonly note: string }

/** The fields that an edit keeps, and the original amount and date for validation. */
export type SavedPayment = { readonly title: string; readonly vendor: string | null; readonly categoryId: number; readonly recurrence: Recurrence; readonly expenseDate: string; readonly amount: string }

/** The ledger can contain negative payments. Only those edits accept a signed total. */
export const paymentAmount = (data: { fields: PaymentFields; saved: SavedPayment | null; separator: string }) =>
  checkEntry({ text: data.fields.amount, kind: data.saved?.amount.startsWith('-') ? 'total' : 'payment', currency: data.fields.currency, separator: data.separator })

/** A payment the form can edit: one sender and one recipient (P-BAL-89). Any other entry opens in the expense form. */
export const isSimplePayment = (expense: { readonly kind: ExpenseKind; readonly payers: readonly object[]; readonly shares: readonly object[] }) =>
  expense.kind === 'payment' && expense.payers.length === 1 && expense.shares.length === 1

/** The problem of the amount field as typed. `live`: the field shows it at once, not only after a save. */
export type AmountIssue = { readonly message: string; readonly live: boolean }

/**
 * The checked draft of a payment: the sender pays, the recipient is the only share. `amount` is the
 * state text of the field (a period as the separator); `separator` is the device's, which the messages name.
 */
export function paymentDraft(data: {
  fields: PaymentFields
  saved: SavedPayment | null
  participantIds: ReadonlySet<string>
  separator: string
}):
  | { readonly ok: true; readonly draft: ExpenseDraft; readonly resolved: ResolvedExpense }
  | { readonly ok: false; readonly message: string; readonly amount: AmountIssue | null } {
  const { from, to, currency, date, note } = data.fields
  const entry = paymentAmount(data)
  const amountIssue = entry.ok ? null : { message: entry.message, live: entry.live }
  if (!from || !to) return { ok: false, message: 'Choose a sender and recipient.', amount: amountIssue }
  if (from === to) return { ok: false, message: 'Sender and recipient must be different people.', amount: amountIssue }
  if (!entry.ok) return { ok: false, message: entry.message, amount: amountIssue }
  const amount = entry.text
  const draft: ExpenseDraft = {
    kind: 'payment',
    title: data.saved?.title ?? 'Payment',
    vendor: data.saved?.vendor ?? null,
    notes: note,
    categoryId: data.saved?.categoryId ?? CATEGORY.payment,
    expenseDate: date,
    currency,
    amount,
    payers: [{ participantId: from, amount }],
    splitMode: 'evenly',
    shares: [{ participantId: to, weight: '1' }],
    recurrence: data.saved?.recurrence ?? 'none',
  }
  const checked = validateExpense({ draft, participantIds: data.participantIds, savedExpenseDate: data.saved?.expenseDate ?? null })
  if (!checked.ok) return { ok: false, message: checked.issues.map((i) => i.message).join(' '), amount: null }
  return { ok: true, draft, resolved: checked.value }
}
