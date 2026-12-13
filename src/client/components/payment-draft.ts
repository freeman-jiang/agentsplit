// The rules of the payment form, apart from its controls, so the web form and
// the iPhone app (scripts/ios-ledger.ts) check a payment with the same code.
import type { CurrencyCode } from '~/shared/currencies'
import { validateExpense, type ExpenseDraft, type ResolvedExpense } from '~/shared/expense-rules'
import { DECIMAL } from '~/shared/minor'
import { CATEGORY, type ExpenseKind, type Recurrence } from '~/shared/vocabulary'

/** What the payment form asks for. */
export type PaymentFields = { readonly from: string; readonly to: string; readonly amount: string; readonly currency: CurrencyCode; readonly date: string; readonly note: string }

/** The saved fields that the form does not show, which an edit keeps. */
export type SavedPayment = { readonly title: string; readonly vendor: string | null; readonly categoryId: number; readonly recurrence: Recurrence }

/** A payment the form can edit: one sender and one recipient (P-BAL-89). Any other entry opens in the expense form. */
export const isSimplePayment = (expense: { readonly kind: ExpenseKind; readonly payers: readonly object[]; readonly shares: readonly object[] }) =>
  expense.kind === 'payment' && expense.payers.length === 1 && expense.shares.length === 1

/** A decimal amount without a sign. */
export const unsigned = (text: string) => DECIMAL.test(text) && !text.startsWith('-')

/** The checked draft of a payment: the sender pays, the recipient is the only share. */
export function paymentDraft(data: {
  fields: PaymentFields
  saved: SavedPayment | null
  participantIds: ReadonlySet<string>
}): { readonly ok: true; readonly draft: ExpenseDraft; readonly resolved: ResolvedExpense } | { readonly ok: false; readonly message: string } {
  const { from, to, currency, date, note } = data.fields
  const amount = data.fields.amount.trim()
  if (!from || !to) return { ok: false, message: 'Choose a sender and recipient.' }
  if (from === to) return { ok: false, message: 'Sender and recipient must be different people.' }
  if (!unsigned(amount) || /^0(?:\.0*)?$/.test(amount)) return { ok: false, message: 'Enter an amount greater than zero.' }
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
  const checked = validateExpense({ draft, participantIds: data.participantIds })
  if (!checked.ok) return { ok: false, message: checked.issues.map((i) => i.message).join(' ') }
  return { ok: true, draft, resolved: checked.value }
}
