import { dinnerTitle } from './dinner'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '~/client/cn'
import { BalancesCard } from '~/client/components/balance/balances-card'
import { SuggestedPayments } from '~/client/components/balance/settlements'
import { attributionLine, type RowExpense } from '~/client/components/expense-row/figures'
import { ExpenseRow } from '~/client/components/expense-row/row'
import { money } from '~/client/components/money'
import { paymentDraft } from '~/client/components/payment-draft'
import { labelsOf } from '~/client/components/people'
import { editorLink } from '~/client/editor-link'
import { groupByDate } from '~/client/routes/$group/-date-groups'
import type { CurrencyBalances, Participant } from '~/shared/api'
import type { CurrencyCode } from '~/shared/currencies'
import { computeBalances, suggestSettlements } from '~/shared/balances'
import { formatMinor, minorOf, type Minor } from '~/shared/minor'
import { preferredPayer, resolveShares } from '~/shared/split'

const GROUP = {
  slug: 'roommates',
  name: 'Roommates',
  currency: 'USD' satisfies CurrencyCode,
} as const

const VIEWER_ID = 'you'
const TODAY = '2026-11-14'

const PARTICIPANTS: ReadonlyArray<typeof Participant.Type> = [
  { id: 'you', name: 'You', deletedAt: null },
  { id: 'sam', name: 'Sam', deletedAt: null },
  { id: 'alex', name: 'Alex', deletedAt: null },
]

const NAMES = labelsOf(PARTICIPANTS)

type DemoExpense = RowExpense & {
  readonly id: string
  readonly title: string
  readonly vendor: string | null
  readonly categoryId: number
  readonly expenseDate: string
  readonly documentCount: number
  readonly addedBy: string | null
  readonly editedBy: string | null
}

type ExpenseSpec = {
  readonly id: string
  readonly title: string
  readonly categoryId: number
  readonly expenseDate: string
  readonly amount: string
  readonly payerId: string
  readonly addedBy: string
}

function buildExpense(spec: ExpenseSpec): DemoExpense {
  const currency = GROUP.currency
  const total = minorOf(spec.amount, currency)
  const payers = [{ participantId: spec.payerId, amount: total }]
  const participants = PARTICIPANTS.map((p) => ({ participantId: p.id, weight: '1' }))
  const resolved = resolveShares({
    amount: total,
    mode: 'evenly',
    preferredParticipantId: preferredPayer(payers),
    participants,
  })
  return {
    id: spec.id,
    kind: 'expense',
    title: spec.title,
    vendor: null,
    categoryId: spec.categoryId,
    expenseDate: spec.expenseDate,
    currency,
    amount: formatMinor({ amount: total, currency }),
    payers: payers.map((p) => ({ participantId: p.participantId, amount: formatMinor({ amount: p.amount, currency }) })),
    shares: PARTICIPANTS.flatMap((p) => {
      const share = resolved.get(p.id)
      return share === undefined ? [] : [{ participantId: p.id, amount: formatMinor({ amount: share, currency }) }]
    }),
    documentCount: 0,
    addedBy: spec.addedBy,
    editedBy: null,
  }
}

const NEW_EXPENSE = buildExpense({
  id: 'exp-dinner',
  title: dinnerTitle,
  categoryId: 7,
  expenseDate: '2026-11-14',
  amount: '84.00',
  payerId: 'you',
  addedBy: 'You',
})

// Each roommate paid one bill and owes one third of all three.
const earlierAmount = '66.00'
const EARLIER_EXPENSES: readonly DemoExpense[] = [
  buildExpense({
    id: 'exp-costco',
    title: 'Costco run',
    categoryId: 9,
    expenseDate: '2026-11-12',
    amount: earlierAmount,
    payerId: 'you',
    addedBy: 'You',
  }),
  buildExpense({
    id: 'exp-groceries',
    title: 'Trader Joe’s',
    categoryId: 9,
    expenseDate: '2026-11-10',
    amount: earlierAmount,
    payerId: 'sam',
    addedBy: 'Sam',
  }),
  buildExpense({
    id: 'exp-internet',
    title: 'Internet',
    categoryId: 41,
    expenseDate: '2026-11-08',
    amount: earlierAmount,
    payerId: 'alex',
    addedBy: 'Alex',
  }),
]

const ALL_EXPENSES: readonly DemoExpense[] = [NEW_EXPENSE, ...EARLIER_EXPENSES]
const SECTIONS = groupByDate({ expenses: ALL_EXPENSES, today: TODAY })

function computeCurrencyBalances(expenses: readonly DemoExpense[]): typeof CurrencyBalances.Type {
  const currency = GROUP.currency
  const parts = (rows: RowExpense['payers']) =>
    new Map(rows.map(row => [row.participantId, minorOf(row.amount, currency)]))
  const entries = expenses.map(expense => ({ currency, payers: parts(expense.payers), shares: parts(expense.shares) }))
  const totals = computeBalances(entries).get(currency)
  if (!totals) throw new Error('The dinner is missing from the ledger.')
  const fmt = (amount: Minor) => formatMinor({ amount, currency })
  const balances = Array.from(totals, ([participantId, row]) => ({
    participantId, paid: fmt(row.paid), owed: fmt(row.owed), net: fmt(row.net),
  }))
  const settlements = suggestSettlements(totals).map(({ from, to, amount }) => ({ from, to, amount: fmt(amount) }))
  return { currency, balances, settlements }
}

const summary = computeCurrencyBalances(ALL_EXPENSES)
const CURRENCIES = [summary]

// The narration describes two equal repayments. Stop the render if a fixture edit changes that story.
function describeSplit() {
  const { currency, settlements, balances } = summary
  const [first, second] = settlements
  const viewer = balances.find(row => row.participantId === VIEWER_ID)
  if (!viewer || !first || !second || settlements.length !== 2 || first.amount !== second.amount ||
    first.to !== VIEWER_ID || second.to !== VIEWER_ID || computeCurrencyBalances(EARLIER_EXPENSES).settlements.length) {
    throw new Error('The film needs two equal payments to the dinner payer and no previous debt.')
  }
  const names = [NAMES.get(first.from), NAMES.get(second.from)].join(' and ')
  const result = [...balances.filter(row => row !== viewer), viewer].map(({ participantId, net }) =>
    `${NAMES.get(participantId)} ${net.startsWith('-') ? '' : '+'}${money(net, currency)}`
  ).join(' · ')
  return {
    result,
    answer: `${names} each owe you ${money(first.amount, currency)}.`,
    total: money(NEW_EXPENSE.amount, currency),
  }
}

export const split = describeSplit()

function recordPayment() {
  const suggestion = summary.settlements.find(row => row.from === 'sam')
  if (!suggestion) throw new Error('Sam needs a payment to record.')
  const { currency } = summary
  const checked = paymentDraft({
    fields: { ...suggestion, currency, date: TODAY, note: '' },
    saved: null, participantIds: new Set(NAMES.keys()), separator: '.',
  })
  if (!checked.ok) throw new Error(checked.message)
  const { resolved } = checked
  const part = ({ participantId, amount }: { participantId: string; amount: Minor }) =>
    ({ participantId, amount: formatMinor({ amount, currency }) })
  const expense: DemoExpense = {
    ...resolved, id: 'payment-sam', documentCount: 0, addedBy: 'You', editedBy: null,
    amount: formatMinor({ amount: resolved.amount, currency }),
    payers: resolved.payers.map(part), shares: resolved.shares.map(part),
  }
  const remaining = computeCurrencyBalances([...ALL_EXPENSES, expense])
  const [debt] = remaining.settlements
  if (remaining.settlements.length !== 1 || !debt || debt.from !== 'alex' || debt.to !== VIEWER_ID) {
    throw new Error('Only Alex should owe the dinner payer after Sam pays.')
  }
  const amount = money(expense.amount, currency)
  return {
    expense, remaining,
    ask: `Sam paid me ${amount.replace(/\.00$/, '')}. Record it.`,
    args: `Sam → You · ${amount} · isReimbursement=true`,
    answer: `Payment recorded. Alex still owes you ${money(debt.amount, currency)}.`,
  }
}

export const payment = recordPayment()

// Static memory router so real <Link> elements in ExpenseRow and SuggestedPayments resolve hrefs without navigation or requests.
const rootRoute = createRootRoute()
const groupRoute = createRoute({ getParentRoute: () => rootRoute, path: '$group' })
const expenseEditRoute = createRoute({ getParentRoute: () => groupRoute, path: 'expenses/$expenseId/edit' })
const paymentEditRoute = createRoute({ getParentRoute: () => groupRoute, path: 'payments/$expenseId/edit' })
const paymentCreateRoute = createRoute({ getParentRoute: () => groupRoute, path: 'payments/create' })
const routeTree = rootRoute.addChildren([groupRoute.addChildren([expenseEditRoute, paymentEditRoute, paymentCreateRoute])])

const demoRouter = createRouter({
  routeTree,
  history: createMemoryHistory({ initialEntries: [`/${GROUP.slug}/expenses`] }),
})

function DemoRouter({ children }: { children: ReactNode }) {
  return <RouterContextProvider router={demoRouter}>{children}</RouterContextProvider>
}

export function Ledger({ progress }: { progress: number }) {
  const p = Math.min(1, Math.max(0, progress))
  const innerRef = useRef<HTMLDivElement>(null)
  const [rowHeight, setRowHeight] = useState(64)

  useLayoutEffect(() => {
    const measured = innerRef.current?.offsetHeight
    if (measured && measured !== rowHeight) setRowHeight(measured)
  }, [rowHeight])

  return (
    <DemoRouter>
      <section aria-labelledby="ledger-title" className="w-full overflow-hidden rounded-2xl border bg-card text-left">
        <header className="px-4 pt-4 pb-1">
          <h1 id="ledger-title" className="min-w-0 truncate font-display text-2xl sm:text-3xl">
            {GROUP.name}
          </h1>
        </header>
        <div data-testid="expense-list">
          {SECTIONS.map((section) => (
            <div key={section.key}>
              {section.label && <h3 className="eyebrow mb-0 border-b px-4 pt-2 pb-2.5">{section.label}</h3>}
              <ul>
                {section.expenses.map((expense, index) => {
                  const row = (
                    <ExpenseRow
                      expense={expense}
                      link={editorLink({ group: GROUP.slug, expenseId: expense.id, kind: expense.kind })}
                      viewer={VIEWER_ID}
                      names={NAMES}
                      attribution={attributionLine(expense)}
                    />
                  )
                  if (expense.id === NEW_EXPENSE.id) {
                    return (
                      <li
                        key={expense.id}
                        aria-hidden={p === 0 || undefined}
                        className="overflow-hidden"
                        style={{
                          height: p >= 1 ? 'auto' : `${rowHeight * p}px`,
                          borderBottomStyle: 'solid',
                          borderBottomWidth: p > 0 ? 1 : 0,
                          borderBottomColor: `hsl(var(--border) / ${p})`,
                        }}
                      >
                        <div
                          ref={innerRef}
                          style={{
                            opacity: p,
                            transform: `translateY(${(p - 1) * 100}%)`,
                          }}
                        >
                          {row}
                        </div>
                      </li>
                    )
                  }
                  const isFirstEarlier = index === 1 && section.expenses[0]?.id === NEW_EXPENSE.id
                  return (
                    <li key={expense.id} className={cn(!isFirstEarlier && index > 0 && 'border-t')}>
                      {row}
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </div>
      </section>
    </DemoRouter>
  )
}

export function Balances() {
  return <BalancesCard currencies={CURRENCIES} names={NAMES} />
}

export function Payments() {
  return (
    <DemoRouter>
      <SuggestedPayments currencies={CURRENCIES} names={NAMES} group={GROUP.slug} viewer={VIEWER_ID} />
    </DemoRouter>
  )
}

export function RecordedPayment() {
  const { expense, remaining } = payment
  return <DemoRouter>
    <section className="rounded-2xl border bg-card">
      <ExpenseRow expense={expense} viewer={VIEWER_ID} names={NAMES} attribution={attributionLine(expense)}
        link={editorLink({ group: GROUP.slug, expenseId: expense.id, kind: expense.kind })} />
    </section>
    <BalancesCard currencies={[remaining]} names={NAMES} />
  </DemoRouter>
}
