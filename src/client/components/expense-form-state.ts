// The expense form's state and the pure rules behind it: building the draft
// that validateExpense checks, the live share preview, and the auto-filled
// amounts of an amount split. Ported from the current app's expense-form.tsx.
import type { CurrencyCode } from '~/shared/currencies'
import { checkMoney, validateExpense, type ExpenseDraft, type ExpenseIssue, type ResolvedExpense } from '~/shared/expense-rules'
import { formatMinor, minor, sumMinor, type Minor } from '~/shared/minor'
import { compareIds } from '~/shared/ids'
import { apportion, parseWeight, preferredPayer, weightText } from '~/shared/split'
import { CATEGORY, SPLIT_MODE_NAMES, SPLIT_MODES, type ExpenseKind, type Recurrence, type SplitMode } from '~/shared/vocabulary'
import { localDate } from '~/client/dates'
import type { FormDocument } from './expense-documents'
import { money } from './money'
import { checkEntry, entryMinor, keypad, ledgerText, toggleSign, type EntryKind, type Keypad } from './number-entry'

export type FormState = {
  readonly kind: ExpenseKind
  readonly title: string
  readonly vendor: string
  readonly notes: string
  readonly categoryId: number
  readonly expenseDate: string
  readonly savedExpenseDate: string | null
  readonly currency: CurrencyCode
  readonly amount: string
  /** One payer, or several with an amount each. */
  readonly payerMode: 'one' | 'several'
  readonly payer: string
  readonly payerAmounts: Readonly<Record<string, string>>
  readonly splitMode: SplitMode
  readonly selected: Readonly<Record<string, boolean>>
  /** Typed weights: share counts, percentages, or (in amount mode) decimal amounts. */
  readonly weights: Readonly<Record<string, string>>
  /** In amount mode: who typed their amount, and who emptied the input (P-EXP-84, P-EXP-85). */
  readonly edits: Readonly<Record<string, 'edited' | 'cleared'>>
  readonly recurrence: Recurrence
  readonly documents: readonly FormDocument[]
  readonly saveDefault: boolean
}

export const isIncome = (amount: string) => amount.trim().startsWith('-')

/** The payers the draft names, in group order, with each part as the ledger text of what was typed. */
function payersOf(state: FormState, order: readonly string[]) {
  const { currency } = state
  if (state.payerMode === 'one') return state.payer ? [{ participantId: state.payer, amount: ledgerText({ text: state.amount, kind: 'total', currency }) }] : []
  return order
    .filter((id) => (state.payerAmounts[id] ?? '').trim() !== '')
    .map((id) => ({ participantId: id, amount: ledgerText({ text: state.payerAmounts[id] ?? '', kind: 'payer', currency }) }))
}

/** The payer who gets the first leftover unit, when the payers parse. */
function preferredOf(state: FormState, order: readonly string[]): string | null {
  const payers = payersOf(state, order).flatMap((p) => {
    const parsed = entryMinor({ text: p.amount, currency: state.currency })
    return parsed === null ? [] : [{ participantId: p.participantId, amount: parsed }]
  })
  return payers.length ? preferredPayer(payers) : null
}

/**
 * In amount mode, every selected person who has not typed an amount shares
 * what is left evenly, in minor units, with the payer first (P-MONEY-83).
 * The map is empty when the total or a typed amount does not parse.
 */
export function autoAmounts(state: FormState, order: readonly string[]): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  const total = entryMinor({ text: state.amount, currency: state.currency })
  if (total === null) return result
  const selected = order.filter((id) => state.selected[id])
  const typed = selected.filter((id) => state.edits[id] === 'edited')
  let typedSum = 0n
  for (const id of typed) {
    const parsed = entryMinor({ text: state.weights[id] ?? '', currency: state.currency, total })
    if (parsed === null) return result
    typedSum += parsed
  }
  const rest = selected.filter((id) => state.edits[id] !== 'edited').sort(compareIds)
  if (rest.length === 0) return result
  const preferred = preferredOf(state, order)
  const parts = apportion({ amount: minor(total - typedSum), weights: rest.map(() => parseWeight('1')), preferred: rest.findIndex((id) => id === preferred) })
  rest.forEach((id, index) => result.set(id, formatMinor({ amount: parts[index] ?? minor(0n), currency: state.currency })))
  return result
}

/** The value an amount-mode input shows, and its placeholder when it was emptied. */
export function amountInput(state: FormState, auto: ReadonlyMap<string, string>, id: string) {
  const edit = state.edits[id]
  if (edit === 'edited') return { value: state.weights[id] ?? '', placeholder: '' }
  if (edit === 'cleared') return { value: '', placeholder: auto.get(id) ?? '' }
  return { value: auto.get(id) ?? '', placeholder: '' }
}

export function toDraft(state: FormState, order: readonly string[]): ExpenseDraft {
  const auto = state.splitMode === 'amount' ? autoAmounts(state, order) : new Map<string, string>()
  return {
    kind: state.kind,
    title: state.title,
    vendor: state.vendor.trim() || null,
    notes: state.notes,
    categoryId: state.categoryId,
    expenseDate: state.expenseDate,
    currency: state.currency,
    amount: ledgerText({ text: state.amount, kind: 'total', currency: state.currency }),
    payers: payersOf(state, order),
    splitMode: state.splitMode,
    shares: order
      .filter((id) => state.selected[id])
      .map((id) => ({
        participantId: id,
        weight:
          state.splitMode === 'evenly'
            ? '1'
            : state.splitMode === 'amount'
              ? state.edits[id] === 'edited'
                ? ledgerText({ text: state.weights[id] ?? '', kind: 'exact', currency: state.currency })
                : (auto.get(id) ?? '')
              : ledgerText({ text: state.weights[id] ?? '', kind: state.splitMode, currency: state.currency }),
      })),
    recurrence: state.recurrence,
  }
}

/** The RPC payload of a draft and what validateExpense resolved from it: the amounts as exact decimals. */
export function toInput(data: { draft: ExpenseDraft; resolved: ResolvedExpense; documents: readonly FormDocument[] }) {
  const { draft, resolved } = data
  const text = (amount: Minor) => formatMinor({ amount, currency: draft.currency })
  return {
    ...draft,
    amount: text(resolved.amount),
    payers: resolved.payers.map((p) => ({ participantId: p.participantId, amount: text(p.amount) })),
    documents: data.documents.map((d) => ({ id: d.id, url: d.url, width: d.width, height: d.height })),
  }
}

/** One change the editor makes. Both clients apply it with editForm, so they change the form the same way. */
export type FormEdit =
  | { readonly type: 'amount'; readonly amount: string }
  | { readonly type: 'splitMode'; readonly splitMode: SplitMode }
  | { readonly type: 'currency'; readonly currency: CurrencyCode }
  | { readonly type: 'payerMode'; readonly payerMode: FormState['payerMode'] }
  | { readonly type: 'selectAll'; readonly selected: boolean }
  | { readonly type: 'select'; readonly participantId: string; readonly selected: boolean }
  | { readonly type: 'weight'; readonly participantId: string; readonly weight: string }
  | { readonly type: 'payerAmount'; readonly participantId: string; readonly amount: string }
  /** The sign control of a field: the amount, a payer's part or an exact amount. The keypads have no minus key. */
  | { readonly type: 'negate'; readonly field: 'amount' | 'payers' | 'shares'; readonly participantId?: string }
  | { readonly type: 'fields'; readonly fields: Partial<Pick<FormState, 'kind' | 'title' | 'vendor' | 'notes' | 'categoryId' | 'expenseDate' | 'payer' | 'recurrence' | 'documents' | 'saveDefault'>> }

/** The form after one edit. Changing the mode, the amount, the currency or who shares forgets which amounts were typed (P-MONEY-85).
 * Picking the mode or the currency that is already set changes nothing. */
export function editForm(state: FormState, order: readonly string[], edit: FormEdit): FormState {
  switch (edit.type) {
    case 'amount':
      return { ...state, amount: edit.amount, edits: {}, ...(isIncome(edit.amount) ? { kind: 'expense' as const } : {}) }
    case 'splitMode':
      if (edit.splitMode === state.splitMode) return state
      return { ...state, splitMode: edit.splitMode, edits: {} }
    case 'currency':
      if (edit.currency === state.currency) return state
      return { ...state, currency: edit.currency, edits: {} }
    case 'payerMode':
      if (edit.payerMode === state.payerMode) return state
      return edit.payerMode === 'several'
        ? { ...state, payerMode: 'several', payerAmounts: state.payer ? { [state.payer]: state.amount } : {} }
        : // The first person in the group's order who paid, so the result does not depend on the order of the object's keys.
          { ...state, payerMode: 'one', payer: order.find((id) => state.payerAmounts[id]?.trim()) ?? state.payer }
    case 'selectAll':
      return { ...state, selected: Object.fromEntries(order.map((id) => [id, edit.selected])), edits: {} }
    case 'select':
      return { ...state, selected: { ...state.selected, [edit.participantId]: edit.selected }, edits: {} }
    case 'weight':
      return {
        ...state,
        weights: { ...state.weights, [edit.participantId]: edit.weight },
        ...(state.splitMode === 'amount' ? { edits: { ...state.edits, [edit.participantId]: edit.weight.trim() === '' ? ('cleared' as const) : ('edited' as const) } } : {}),
      }
    case 'payerAmount':
      return { ...state, payerAmounts: { ...state.payerAmounts, [edit.participantId]: edit.amount } }
    case 'negate': {
      // Each sign change is the typed edit of the same field, so it forgets typed amounts as that edit does.
      const id = edit.participantId ?? ''
      if (edit.field === 'amount') return editForm(state, order, { type: 'amount', amount: toggleSign(state.amount) })
      if (edit.field === 'payers') return editForm(state, order, { type: 'payerAmount', participantId: id, amount: toggleSign(state.payerAmounts[id] ?? '') })
      const shown = state.splitMode === 'amount' ? amountInput(state, autoAmounts(state, order), id).value : (state.weights[id] ?? '')
      return editForm(state, order, { type: 'weight', participantId: id, weight: toggleSign(shown) })
    }
    case 'fields':
      return { ...state, ...edit.fields }
  }
}

/** A problem of the form. `live`: a field's text is wrong as typed, so the field shows it at once, not only after a blur or a save. */
export type FormIssue = ExpenseIssue & { readonly live?: boolean }

export type Check = { readonly draft: ExpenseDraft; readonly resolved: ResolvedExpense | null; readonly issues: readonly FormIssue[]; readonly preview: ReadonlyMap<string, string> | null }

/**
 * The problems of each numeric field as typed (number-entry.ts), with the fields and rows that
 * validateExpense uses: the amount, each payer's part, and each typed weight or exact amount.
 * `separator` is the device's decimal separator, which the messages name.
 */
export function entryIssues(state: FormState, order: readonly string[], separator: string): FormIssue[] {
  const { currency } = state
  const issues: FormIssue[] = []
  const amount = checkEntry({ text: state.amount, kind: 'total', currency, separator })
  if (!amount.ok) issues.push({ field: 'amount', message: amount.message, live: amount.live })
  const total = entryMinor({ text: state.amount, currency })
  const row = (data: { list: 'payers' | 'shares'; index: number; participantId: string; text: string; kind: EntryKind }) => {
    const entry = checkEntry({ text: data.text, kind: data.kind, currency, separator, total })
    if (!entry.ok) issues.push({ field: `${data.list}.${data.index}`, message: entry.message, live: entry.live, row: { list: data.list, participantId: data.participantId } })
  }
  if (state.payerMode === 'several') {
    order
      .filter((id) => (state.payerAmounts[id] ?? '').trim() !== '')
      .forEach((participantId, index) => row({ list: 'payers', index, participantId, text: state.payerAmounts[participantId] ?? '', kind: 'payer' }))
  }
  const { splitMode } = state
  if (splitMode !== 'evenly') {
    order
      .filter((id) => state.selected[id])
      .forEach((participantId, index) => {
        // An exact amount that nobody typed is filled in by autoAmounts, which always gives a valid one.
        if (splitMode === 'amount' && state.edits[participantId] !== 'edited') return
        row({ list: 'shares', index, participantId, text: state.weights[participantId] ?? '', kind: splitMode === 'amount' ? 'exact' : splitMode })
      })
  }
  return issues
}

/** Whether a validateExpense issue is about a field that already has a field issue, or a sum of one. */
function covered(issue: ExpenseIssue, fields: readonly FormIssue[]): boolean {
  if (fields.some((f) => f.field === issue.field || (f.row && issue.row && f.row.list === issue.row.list && f.row.participantId === issue.row.participantId))) return true
  // A sum is wrong as long as one of its parts or the amount is.
  const sum = issue.field === 'payers' || issue.field === 'shares'
  return sum && fields.some((f) => f.row?.list === issue.field)
}

/**
 * Validates the draft, and resolves the split for the preview, which shows before the title is typed.
 * A field issue blocks the save and the preview, and replaces validateExpense's issue of the same field.
 */
export function check(state: FormState, order: readonly string[], separator: string): Check {
  const fields = entryIssues(state, order, separator)
  const draft = toDraft(state, order)
  const participantIds = new Set(order)
  const result = validateExpense({ draft, participantIds, savedExpenseDate: state.savedExpenseDate })
  const issues = [...fields, ...(result.ok ? [] : result.issues.filter((i) => !covered(i, fields)))]
  if (fields.length) return { draft, resolved: null, issues, preview: null }
  const resolved = result.ok ? result.value : null
  // While several payers do not add up yet, preview with the payer who would get the leftover unit.
  const preferred = preferredOf(state, order)
  const payers = payerRemainder(state, order) === 0n || !preferred ? draft.payers : [{ participantId: preferred, amount: draft.amount }]
  const money = checkMoney({ money: { ...draft, payers }, participantIds })
  const preview = money.ok
    ? new Map(money.value.shares.map((s) => [s.participantId, formatMinor({ amount: s.amount, currency: state.currency })]))
    : null
  return { draft, resolved, issues, preview }
}

/** The keypad of each numeric field of the form. */
export function keypads(state: FormState): { readonly amount: Keypad; readonly payers: Keypad; readonly shares: Keypad } {
  const money = keypad({ kind: 'total', currency: state.currency })
  return { amount: money, payers: money, shares: state.splitMode === 'amount' ? money : keypad({ kind: 'shares', currency: state.currency }) }
}

/**
 * The rows that offer a sign control, beside the amount, which always has one: a payer's part and
 * an exact amount of a negative total, and any of them that is negative, so it can be corrected.
 */
export function signControls(state: FormState, order: readonly string[]): { readonly payers: Readonly<Record<string, boolean>>; readonly shares: Readonly<Record<string, boolean>> } {
  const income = isIncome(state.amount)
  const auto = state.splitMode === 'amount' ? autoAmounts(state, order) : new Map<string, string>()
  return {
    payers: Object.fromEntries(order.map((id) => [id, income || isIncome(state.payerAmounts[id] ?? '')])),
    shares: Object.fromEntries(order.map((id) => [id, state.splitMode === 'amount' && (income || isIncome(amountInput(state, auto, id).value))])),
  }
}

/** What is left to assign among several payers, when every amount parses. */
export function payerRemainder(state: FormState, order: readonly string[]): Minor | null {
  const total = entryMinor({ text: state.amount, currency: state.currency })
  if (total === null) return null
  const amounts = payersOf(state, order).map((p) => entryMinor({ text: p.amount, currency: state.currency, total }))
  if (amounts.some((a) => a === null)) return null
  return minor(total - sumMinor(amounts.flatMap((a) => (a === null ? [] : [a]))))
}

/**
 * The note under several payers, in parts so the amount can be set as a figure:
 * what is left to assign, or how much too much is assigned; null when it adds up or does not parse.
 */
export function payerRemainderParts(state: FormState, order: readonly string[]): { before: string; amount: string; after: string } | null {
  const signed = payerRemainder(state, order)
  if (signed === null || signed === 0n) return null
  // For a refund, a negative remainder means there is still money to assign.
  const remainder = isIncome(state.amount) ? minor(-signed) : signed
  const amount = (units: Minor) => money(formatMinor({ amount: units, currency: state.currency }), state.currency)
  return remainder < 0n ? { before: 'Assigned ', amount: amount(minor(-remainder)), after: ' more than the amount' } : { before: 'Left to assign: ', amount: amount(remainder), after: '' }
}

/** The same note as one line of text. */
export function payerRemainderText(state: FormState, order: readonly string[]): string | null {
  const parts = payerRemainderParts(state, order)
  return parts && `${parts.before}${parts.amount}${parts.after}`
}

// ---------- saved splitting defaults ----------

// The current app's localStorage format, so defaults saved there keep working (P-EXP-93).
type Stored = { splitMode: (typeof SPLIT_MODE_NAMES)[SplitMode]; paidFor: { participant: string; shares: string }[] | null }
const storageKey = (groupId: string) => `${groupId}-defaultSplittingOptions-v2`

type SplitDefaults = { splitMode: SplitMode; weights: Record<string, string>; selected: Record<string, boolean> }

const everyoneEvenly = (participants: readonly string[]): SplitDefaults => ({
  splitMode: 'evenly',
  weights: Object.fromEntries(participants.map((id) => [id, '1'])),
  selected: Object.fromEntries(participants.map((id) => [id, true])),
})

/** The saved default split for a group, or every participant evenly (P-EXP-94, P-EXP-95). */
export function loadSplitDefaults(data: { groupId: string; participants: readonly string[] }): SplitDefaults {
  const evenly = everyoneEvenly(data.participants)
  let stored: Stored | null = null
  try {
    stored = JSON.parse(localStorage.getItem(storageKey(data.groupId)) ?? 'null') as Stored | null
  } catch {
    return evenly
  }
  if (!stored) return evenly
  const mode = SPLIT_MODES.find((m) => SPLIT_MODE_NAMES[m] === stored.splitMode)
  if (!mode) return evenly
  if (stored.paidFor === null) return { ...evenly, splitMode: mode }
  if (!Array.isArray(stored.paidFor)) return evenly
  if (stored.paidFor.some((p) => !data.participants.includes(p.participant))) {
    localStorage.removeItem(storageKey(data.groupId))
    return evenly
  }
  const picked = new Map(stored.paidFor.map((p) => [p.participant, String(p.shares)]))
  return {
    splitMode: mode,
    weights: Object.fromEntries(data.participants.map((id) => [id, picked.get(id) ?? '1'])),
    selected: Object.fromEntries(data.participants.map((id) => [id, picked.has(id)])),
  }
}

export function saveSplitDefaults(data: { groupId: string; state: FormState; participants: readonly string[] }) {
  const { state } = data
  const picked = data.participants.filter((id) => state.selected[id])
  const value: Stored = {
    splitMode: SPLIT_MODE_NAMES[state.splitMode],
    paidFor:
      state.splitMode === 'amount'
        ? null
        : picked.map((id) => ({ participant: id, shares: state.splitMode === 'evenly' ? '1' : (state.weights[id] ?? '1') })),
  }
  localStorage.setItem(storageKey(data.groupId), JSON.stringify(value))
}

// ---------- initial state ----------

type SavedExpense = {
  readonly kind: ExpenseKind
  readonly title: string
  readonly vendor: string | null
  readonly notes: string
  readonly categoryId: number
  readonly expenseDate: string
  readonly currency: CurrencyCode
  readonly amount: string
  readonly splitMode: SplitMode
  readonly payers: ReadonlyArray<{ readonly participantId: string; readonly amount: string }>
  readonly shares: ReadonlyArray<{ readonly participantId: string; readonly weight: string }>
  readonly recurrence: Recurrence
}

/** The form for a saved expense: every stored value as it was saved (P-EXP-46, P-MONEY-86, P-MONEY-95). */
export function stateFromExpense(data: { expense: SavedExpense; documents: readonly FormDocument[]; participants: readonly string[] }): FormState {
  const { expense } = data
  const shares = new Map(expense.shares.map((s) => [s.participantId, s.weight]))
  const shown = (weight: string) => weightText({ splitMode: expense.splitMode, currency: expense.currency, weight })
  const [onlyPayer] = expense.payers
  return {
    kind: expense.kind,
    title: expense.title,
    vendor: expense.vendor ?? '',
    notes: expense.notes,
    categoryId: expense.categoryId,
    expenseDate: expense.expenseDate,
    savedExpenseDate: expense.expenseDate,
    currency: expense.currency,
    amount: expense.amount,
    payerMode: expense.payers.length === 1 ? 'one' : 'several',
    payer: onlyPayer?.participantId ?? '',
    payerAmounts: Object.fromEntries(expense.payers.map((p) => [p.participantId, p.amount])),
    splitMode: expense.splitMode,
    selected: Object.fromEntries(data.participants.map((id) => [id, shares.has(id)])),
    weights: Object.fromEntries(data.participants.map((id) => [id, shares.has(id) ? shown(shares.get(id) ?? '1') : '1'])),
    edits: expense.splitMode === 'amount' ? Object.fromEntries(expense.shares.map((s) => [s.participantId, 'edited' as const])) : {},
    recurrence: expense.recurrence,
    documents: data.documents,
    saveDefault: false,
  }
}

export type Prefill = {
  readonly title?: string
  readonly vendor?: string
  readonly date?: string
  readonly amount?: string
  readonly categoryId?: number
  readonly currencyCode?: CurrencyCode
}

/**
 * A new expense: the saved split defaults, the viewer as payer, and any URL prefill (P-EXP-66, P-EXP-71, P-EXP-96).
 */
export function newExpenseState(data: { groupId: string | null; participants: readonly string[]; viewer: string | null; defaultCurrency: CurrencyCode; prefill: Prefill }): FormState {
  const defaults = data.groupId === null ? everyoneEvenly(data.participants) : loadSplitDefaults({ groupId: data.groupId, participants: data.participants })
  const { prefill } = data
  return {
    kind: 'expense',
    title: prefill.title ?? '',
    vendor: prefill.vendor ?? '',
    notes: '',
    categoryId: prefill.categoryId ?? CATEGORY.general,
    // Today where the viewer is, as the payment form and the list's headings count it.
    expenseDate: prefill.date ?? localDate(),
    savedExpenseDate: null,
    currency: prefill.currencyCode ?? data.defaultCurrency,
    amount: prefill.amount ?? '',
    payerMode: 'one',
    payer: data.viewer ?? '',
    payerAmounts: {},
    splitMode: defaults.splitMode,
    selected: defaults.selected,
    weights: defaults.weights,
    edits: {},
    recurrence: 'none',
    documents: [],
    saveDefault: false,
  }
}
