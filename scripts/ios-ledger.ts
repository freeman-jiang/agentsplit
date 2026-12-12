// JavaScriptCore runs the same pure rules as the browser. Only JSON crosses the boundary.
import { check, type FormState } from '../src/client/components/expense-form-state'
import { expenseRowFigures } from '../src/client/components/expense-row/figures'
import { type CurrencyCode } from '../src/shared/currencies'
import { formatMinor, minorOf, sumMinor } from '../src/shared/minor'
import { LIMITS } from '../src/shared/limits'
import { SPLIT_MODE_NAMES } from '../src/shared/vocabulary'

type Editor = Omit<FormState, 'edits' | 'saveDefault' | 'documents' | 'recurrence' | 'payerMode' | 'selected'> & {
  multiple: boolean
  selected: string[]
}
type Input = { form: Editor; people: { id: string; name: string }[]; viewer?: string }

function preview({ form, people, viewer }: Input) {
  const order = people.map((p) => p.id)
  const selected = new Set(form.selected)
  const state: FormState = {
    ...form,
    selected: Object.fromEntries(order.map((id) => [id, selected.has(id)])),
    edits: Object.fromEntries(order.filter((id) => form.weights[id]?.trim()).map((id) => [id, 'edited' as const])),
    payerMode: form.multiple ? 'several' : 'one',
    recurrence: 'none',
    documents: [],
    saveDefault: false,
  }
  const result = check(state, order)
  const { draft, preview } = result
  const issues = result.issues.map((i) => i.message)
  const splitIssue = result.issues.find((i) => i.row || i.field === 'shares' || i.field === 'payers')?.message
  const decimals = [draft.amount, ...draft.shares.map((s) => s.weight), ...draft.payers.map((p) => p.amount)]
  if (decimals.some((s) => s.length > LIMITS.decimalMax)) issues.unshift(`Enter at most ${LIMITS.decimalMax} characters per number.`)
  if (draft.kind === 'payment') {
    if (draft.payers[0]?.participantId === draft.shares[0]?.participantId) issues.unshift('Choose a different recipient.')
    if (draft.amount.startsWith('-')) issues.unshift('Enter an amount greater than zero.')
  }
  const shares = [...(preview ?? [])].map(([participantId, amount]) => ({ participantId, amount }))
  return {
    issues,
    splitIssue,
    portions: Object.fromEntries(preview ?? []),
    figures: preview && expenseRowFigures({
      expense: { ...draft, shares },
      names: new Map(people.map((p) => [p.id, p.name])),
      viewer: viewer ?? null,
    }),
    expense: {
      title: draft.title, vendor: draft.vendor ?? '', notes: draft.notes,
      category: draft.categoryId, expenseDate: draft.expenseDate,
      currencyCode: draft.currency, amount: draft.amount, isReimbursement: draft.kind === 'payment',
      payers: draft.payers.map((p) => ({ participant: p.participantId, amount: p.amount })),
      paidFor: draft.shares.map((p) => ({ participant: p.participantId, shares: p.weight })),
      splitMode: SPLIT_MODE_NAMES[draft.splitMode],
    },
  }
}

function total({ amounts, currency }: { amounts: string[]; currency: CurrencyCode }) {
  return formatMinor({ amount: sumMinor(amounts.map((a) => minorOf(a, currency))), currency })
}

Object.assign(globalThis, {
  preview: (input: string) => JSON.stringify(preview(JSON.parse(input) as Input)),
  total: (input: string) => JSON.stringify(total(JSON.parse(input) as Parameters<typeof total>[0])),
})
