import { dinnerTitle } from './dinner'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '~/client/cn'
import { BalancesCard } from '~/client/components/balance/balances-card'
import { SuggestedPayments } from '~/client/components/balance/settlements'
import { attributionLine, type RowExpense } from '~/client/components/expense-row/figures'
import { ExpenseRow } from '~/client/components/expense-row/row'
import { labelsOf } from '~/client/components/people'
import { editorLink } from '~/client/editor-link'
import { groupByDate } from '~/client/routes/$group/-date-groups'
import type { CurrencyBalances, Participant } from '~/shared/api'
import type { CurrencyCode } from '~/shared/currencies'
import { computeBalances, suggestSettlements } from '~/shared/balances'
import { formatMinor, minorOf, type Minor } from '~/shared/minor'
import { preferredPayer, resolveShares } from '~/shared/split'
import type { ExpenseKind, SplitMode } from '~/shared/vocabulary'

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
  readonly kind?: ExpenseKind
  readonly title: string
  readonly vendor?: string | null
  readonly categoryId: number
  readonly expenseDate: string
  readonly amount: string
  readonly payerId: string
  readonly splitMode: SplitMode
  readonly weights?: ReadonlyArray<{ readonly participantId: string; readonly weight: string }>
  readonly addedBy: string
}

function buildExpense(spec: ExpenseSpec): DemoExpense {
  const currency = GROUP.currency
  const total = minorOf(spec.amount, currency)
  const payers = [{ participantId: spec.payerId, amount: total }]
  const participants = spec.weights ?? PARTICIPANTS.map((p) => ({ participantId: p.id, weight: '1' }))
  const resolved = resolveShares({
    amount: total,
    mode: spec.splitMode,
    preferredParticipantId: preferredPayer(payers),
    participants,
  })
  return {
    id: spec.id,
    kind: spec.kind ?? 'expense',
    title: spec.title,
    vendor: spec.vendor ?? null,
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
  splitMode: 'evenly',
  addedBy: 'You',
})

// Earlier expenses net to zero for every person:
// You: +66 - 22 - 24 - 20 = 0, Sam: +72 - 28 - 24 - 20 = 0, Alex: +60 - 16 - 24 - 20 = 0.
const EARLIER_EXPENSES: readonly DemoExpense[] = [
  buildExpense({
    id: 'exp-costco',
    title: 'Costco run',
    categoryId: 9,
    expenseDate: '2026-11-12',
    amount: '66.00',
    payerId: 'you',
    splitMode: 'amount',
    weights: [
      { participantId: 'you', weight: minorOf('22.00', GROUP.currency).toString() },
      { participantId: 'sam', weight: minorOf('28.00', GROUP.currency).toString() },
      { participantId: 'alex', weight: minorOf('16.00', GROUP.currency).toString() },
    ],
    addedBy: 'You',
  }),
  buildExpense({
    id: 'exp-groceries',
    title: 'Trader Joe’s',
    categoryId: 9,
    expenseDate: '2026-11-10',
    amount: '72.00',
    payerId: 'sam',
    splitMode: 'evenly',
    addedBy: 'Sam',
  }),
  buildExpense({
    id: 'exp-internet',
    title: 'Internet',
    categoryId: 41,
    expenseDate: '2026-11-08',
    amount: '60.00',
    payerId: 'alex',
    splitMode: 'evenly',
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

const CURRENCIES: ReadonlyArray<typeof CurrencyBalances.Type> = [computeCurrencyBalances(ALL_EXPENSES)]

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
