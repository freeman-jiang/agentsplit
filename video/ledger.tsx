import { amountPaid, bill, dinnerShares, dinnerTitle } from './dinner'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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
import { accountBalancesQuery } from '~/client/queries/feed'
import { DashboardBalance } from '~/client/routes/-dashboard-balance'
import { groupByDate } from '~/client/routes/$group/-date-groups'
import type { CurrencyBalances, Participant } from '~/shared/api'
import type { CurrencyCode } from '~/shared/currencies'
import { computeBalances, suggestSettlements } from '~/shared/balances'
import { formatMinor, minor, minorOf, type Minor } from '~/shared/minor'
import { preferredPayer, resolveShares } from '~/shared/split'

const GROUP = {
  slug: 'roommates',
  name: 'Roommates',
  currency: bill.currency,
} as const

const VIEWER_ID = 'you'
const TODAY = bill.date
function daysEarlier(days: number) {
  const date = new Date(TODAY)
  date.setUTCDate(date.getUTCDate() - days)
  return date.toISOString().slice(0, 10)
}

const PARTICIPANTS: ReadonlyArray<typeof Participant.Type> = bill.items.map(({ id, name }) => ({ id, name, deletedAt: null }))
export const groupResult = `${GROUP.name} · ${PARTICIPANTS.map(person => person.name).join(', ')}`
const [, bob, alice] = bill.items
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
  readonly currency?: CurrencyCode
  readonly shares?: ReadonlyMap<string, Minor>
  readonly id: string
  readonly title: string
  readonly categoryId: number
  readonly expenseDate: string
  readonly amount: string
  readonly payerId: string
  readonly addedBy: string
}

function buildExpense(spec: ExpenseSpec): DemoExpense {
  const currency = spec.currency ?? GROUP.currency
  const total = minorOf(spec.amount, currency)
  const payers = [{ participantId: spec.payerId, amount: total }]
  const participants = PARTICIPANTS.map((p) => ({ participantId: p.id, weight: '1' }))
  const resolved = spec.shares ?? resolveShares({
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
  expenseDate: TODAY,
  amount: amountPaid,
  shares: dinnerShares,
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
    expenseDate: daysEarlier(2),
    amount: earlierAmount,
    payerId: 'you',
    addedBy: 'You',
  }),
  buildExpense({
    id: 'exp-groceries',
    title: 'Trader Joe’s',
    categoryId: 9,
    expenseDate: daysEarlier(4),
    amount: earlierAmount,
    payerId: bob.id,
    addedBy: bob.name,
  }),
  buildExpense({
    id: 'exp-internet',
    title: 'Internet',
    categoryId: 41,
    expenseDate: daysEarlier(6),
    amount: earlierAmount,
    payerId: alice.id,
    addedBy: alice.name,
  }),
]

const ALL_EXPENSES: readonly DemoExpense[] = [NEW_EXPENSE, ...EARLIER_EXPENSES]
const SECTIONS = groupByDate({ expenses: ALL_EXPENSES, today: TODAY })

function entry({ currency, payers, shares }: DemoExpense) {
  const parts = (rows: RowExpense['payers']) =>
    new Map(rows.map(row => [row.participantId, minorOf(row.amount, currency)]))
  return { currency, payers: parts(payers), shares: parts(shares) }
}

function computeCurrencyBalances(expenses: readonly DemoExpense[]): typeof CurrencyBalances.Type {
  const currency = GROUP.currency
  const totals = computeBalances(expenses.map(entry)).get(currency)
  if (!totals) throw new Error('The dinner is missing from the ledger.')
  const fmt = (amount: Minor) => formatMinor({ amount, currency })
  const balances = Array.from(totals, ([participantId, row]) => ({
    participantId, paid: fmt(row.paid), owed: fmt(row.owed), net: fmt(row.net),
  }))
  const settlements = suggestSettlements(totals).map(({ from, to, amount }) => ({ from, to, amount: fmt(amount) }))
  return { currency, balances, settlements }
}

const summary = computeCurrencyBalances(ALL_EXPENSES)

const groups = [
  { id: GROUP.slug, name: GROUP.name, expenses: ALL_EXPENSES },
  { id: 'paris', name: 'Paris trip', expenses: [buildExpense({
    id: 'exp-train', title: 'Train tickets', categoryId: 29, expenseDate: daysEarlier(1),
    currency: 'EUR', amount: '108.00', payerId: bob.id, addedBy: bob.name,
  })] },
  { id: 'london', name: 'London weekend', expenses: [buildExpense({
    id: 'exp-music', title: 'Concert tickets', categoryId: 5, expenseDate: daysEarlier(2),
    currency: 'GBP', amount: '72.00', payerId: VIEWER_ID, addedBy: 'You',
  })] },
]

// Feed the real dashboard card from the same rows as the expense history.
const cache = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
function viewerTotals(expenses: readonly DemoExpense[]) {
  return Array.from(computeBalances(expenses.map(entry)), ([currency, people]) => {
    const viewer = people.get(VIEWER_ID)
    if (!viewer) throw new Error('The dashboard needs a linked viewer in each group.')
    return { currency, net: formatMinor({ amount: viewer.net, currency }) }
  })
}
cache.setQueryData(accountBalancesQuery.queryKey, {
  unboundGroupIds: [],
  balances: groups.flatMap(group => viewerTotals(group.expenses).map(({ currency, net }) => ({
    groupId: group.id, groupName: group.name, kind: 'named' as const, currency,
    participantId: VIEWER_ID, participantName: 'You', amount: net,
  }))),
  totals: viewerTotals(groups.flatMap(group => group.expenses)),
})

// Both other diners owe the payer. No other bill contributes to these debts.
function describeSplit() {
  const { currency, settlements, balances } = summary
  const [first, second] = settlements
  const viewer = balances.find(row => row.participantId === VIEWER_ID)
  if (!viewer || !first || !second || settlements.length !== 2 ||
    first.to !== VIEWER_ID || second.to !== VIEWER_ID || computeCurrencyBalances(EARLIER_EXPENSES).settlements.length) {
    throw new Error('The film needs two payments to the dinner payer and no previous debt.')
  }
  const answer = settlements.map(row => `${NAMES.get(row.from)} owes you ${money(row.amount, currency)}`).join(' and ')
  const result = [...balances.filter(row => row !== viewer), viewer].map(({ participantId, net }) =>
    `${NAMES.get(participantId)} ${net.startsWith('-') ? '' : '+'}${money(net, currency)}`
  ).join('\n')
  return {
    result,
    answer: `${answer}.`,
    total: money(NEW_EXPENSE.amount, currency),
  }
}

export const split = describeSplit()

function recordPayment({ from, expenses }: { from: string; expenses: readonly DemoExpense[] }) {
  const suggestion = computeCurrencyBalances(expenses).settlements.find(row => row.from === from)
  const sender = NAMES.get(from)
  if (!suggestion || !sender || suggestion.to !== VIEWER_ID) throw new Error('Missing repayment to the dinner payer.')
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
    ...resolved, id: `payment-${from}`, documentCount: 0, addedBy: 'You', editedBy: null,
    amount: formatMinor({ amount: resolved.amount, currency }),
    payers: resolved.payers.map(part), shares: resolved.shares.map(part),
  }
  const rows = [...expenses, expense]
  const remaining = computeCurrencyBalances(rows)
  const [debt] = remaining.settlements
  const amount = money(expense.amount, currency)
  return {
    expense, remaining, rows,
    ask: `${sender} paid me ${amount.replace(/\.00$/, '')}.`,
    args: `${sender} → You · ${amount} · isReimbursement=true`,
    answer: debt ? `Payment recorded. ${NAMES.get(debt.from)} still owes you ${money(debt.amount, currency)}.`
      : 'Payment recorded. Roommates is settled up.',
  }
}

const firstPayment = recordPayment({ from: bob.id, expenses: ALL_EXPENSES })
const secondPayment = recordPayment({ from: alice.id, expenses: firstPayment.rows })
if (firstPayment.remaining.settlements.length !== 1 || secondPayment.remaining.settlements.length !== 0) {
  throw new Error('Two repayments must settle Roommates.')
}
export const payments = [firstPayment, secondPayment] as const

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

export function Dashboard() {
  return <DemoRouter>
    <div className="space-y-4 rounded-2xl border bg-background p-5">
      <h1 className="font-display text-3xl">Dashboard</h1>
      <QueryClientProvider client={cache}><DashboardBalance /></QueryClientProvider>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-xl font-semibold tracking-tight">Expenses</h2>
        <p className="text-xs text-muted-foreground">Newest expense date first</p>
      </div>
      <div aria-label="Expense history" className="divide-y overflow-hidden rounded-2xl border bg-card">
        {groups.map(group => {
          const expense = group.expenses[0]!
          return <ExpenseRow key={expense.id} expense={expense} viewer={VIEWER_ID} names={NAMES}
            attribution={attributionLine(expense)} place={group}
            link={{ to: '/expenses/$expenseId', params: { expenseId: expense.id } }} />
        })}
      </div>
    </div>
  </DemoRouter>
}

// Animate the displayed net between two computed statements. Both ends use the exact product values.
function countDown({ before, after, progress }: {
  before: typeof CurrencyBalances.Type
  after: typeof CurrencyBalances.Type
  progress: number
}) {
  if (progress === 0) return before
  if (progress === 1) return after
  const { currency } = before
  const balances = before.balances.map(row => {
    const target = after.balances.find(next => next.participantId === row.participantId)
    if (!target) throw new Error('A roommate is missing from the payment result.')
    const start = minorOf(row.net, currency)
    const delta = minorOf(target.net, currency) - start
    const change = BigInt(Math.round(Math.abs(Number(delta)) * progress))
    const amount = minor(start + (delta < 0n ? -change : change))
    return { ...row, net: formatMinor({ amount, currency }) }
  })
  return { ...before, balances }
}

export function Settlement({ first, second }: { first: number; second: number }) {
  const current = second > 0
    ? countDown({ before: firstPayment.remaining, after: secondPayment.remaining, progress: second })
    : countDown({ before: summary, after: firstPayment.remaining, progress: first })
  const suggestions = Math.max(0, 1 - 2 * first)
  const credit = (statement: typeof current) => Number(statement.balances.find(row => row.participantId === VIEWER_ID)!.net)
  const scale = credit(current) / credit(summary)
  return <DemoRouter>
    <div style={{ '--remaining': scale } as React.CSSProperties}>
      <BalancesCard currencies={[current]} names={NAMES} />
    </div>
    {suggestions > 0 && <div className="suggestions" style={{ opacity: suggestions, transform: `translateY(${24 * (1 - suggestions)}px)` }}>
      <SuggestedPayments currencies={[summary]} names={NAMES} group={GROUP.slug} viewer={VIEWER_ID} />
    </div>}
    {payments.map(({ expense }, index) => {
      const reveal = index === 0 ? Math.max(0, 2 * first - 1) : second
      return reveal > 0 && <section key={expense.id} className="rounded-2xl border bg-card"
        style={{ opacity: reveal, transform: `translateY(${24 * (1 - reveal)}px)` }}>
        <ExpenseRow expense={expense} viewer={VIEWER_ID} names={NAMES} attribution={attributionLine(expense)}
          link={editorLink({ group: GROUP.slug, expenseId: expense.id, kind: expense.kind })} />
      </section>
    })}
  </DemoRouter>
}
