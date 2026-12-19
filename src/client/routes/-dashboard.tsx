import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Plus, Search, X } from 'lucide-react'
import { attributionLine } from '~/client/components/expense-row/figures'
import { ExpenseRow } from '~/client/components/expense-row/row'
import { NameForm } from '~/client/components/name-form'
import { labelsOf } from '~/client/components/people'
import { describeError } from '~/client/errors'
import { useDebounced } from '~/client/hooks'
import { feedOptionsQuery, feedQuery } from '~/client/queries/feed'
import { currencyParam } from '~/client/search'
import { Button } from '~/client/ui/button'
import { CurrencySelect } from '~/client/ui/currency-select'
import { DisclosureSummary } from '~/client/ui/disclosure'
import { Input } from '~/client/ui/input'
import { NativeSelect } from '~/client/ui/native-select'
import type { FeedItem } from '~/shared/api'
import { LIMITS } from '~/shared/limits'
import { DashboardBalance } from './-dashboard-balance'
import { toFilter } from './-dashboard-filter'
import type { DashboardProps } from './-dashboard-loader'
import { text, type FilterKey } from './-dashboard-search'
import { FirstRun } from './-first-run'

const ADVANCED: FilterKey[] = ['person', 'payer', 'currency', 'category', 'type', 'from', 'to']

/** Asks for a display name when the sign-in gave none: Apple may share no name, and the others in a group would see a blank one. */
function NamePrompt() {
  return (
    <section aria-labelledby="name-prompt-title" className="space-y-3 rounded-2xl border p-4 sm:p-6">
      <h2 id="name-prompt-title" className="text-xl font-semibold tracking-tight">
        Add your name
      </h2>
      <p className="text-sm text-muted-foreground">Your sign-in did not share a name. The people in your groups see the name that you save here.</p>
      <NameForm name="" inputId="prompt-display-name" />
    </section>
  )
}

export function Dashboard(props: DashboardProps) {
  const { me, params, setSearch } = props
  const options = useQuery(feedOptionsQuery)
  const search = useDebounced(text(params.q), 250)
  const parsed = toFilter(params, search)
  const feed = useInfiniteQuery({ ...feedQuery('filter' in parsed ? parsed.filter : {}), enabled: 'filter' in parsed })
  const update = (key: FilterKey, value: string) =>
    setSearch((prev) => {
      const { [key]: _old, ...rest } = prev
      return value ? { ...rest, [key]: value } : rest
    })
  const expenses = feed.data?.pages.flatMap((page) => page.expenses) ?? []
  // Prefer the selected group, then the most recent named expense on the dashboard.
  const groups = options.data?.groups
  const filterGroup = text(params.group)
  const destination = groups?.find((g) => g.id === filterGroup) ?? expenses.find((e) => e.group)?.group ?? groups?.[0]
  const createSearch = filterGroup === 'ungrouped' ? {} : destination ? { group: destination.id } : { from: 'home' as const }
  const advanced = ADVANCED.some((key) => params[key] !== undefined)
  // The parsed search names every key, so a filter is active only when one has a value.
  const filtered = Object.values(params).some((value) => text(value) !== '')
  // The debounced search lags a cleared box, so it must be empty too, or the card flashes.
  const firstRun = !filtered && !search && options.data?.groups.length === 0 && feed.data !== undefined && expenses.length === 0
  const select = (key: FilterKey) => ({ value: text(params[key]), onChange: (e: { target: { value: string } }) => update(key, e.target.value) })
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-8 sm:py-8">
      <div className="space-y-4 sm:space-y-6">
        {/* On the narrowest phones the button wraps below the title instead of passing the page's edge. */}
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div>
            <h1 className="font-display text-3xl">Dashboard</h1>
            <p className="mt-2 hidden text-sm text-muted-foreground sm:block">Your balance and your expenses.</p>
          </div>
          <Button asChild>
            <Link to="/expenses/create" search={createSearch}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add expense
            </Link>
          </Button>
        </div>
        {me.name.trim() === '' && <NamePrompt />}
        <DashboardBalance />
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-xl font-semibold tracking-tight">Expenses</h2>
          <p className="text-xs text-muted-foreground">Newest expense date first</p>
        </div>
        <section aria-label="Filter expenses" className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
            <label className="relative col-span-2 text-sm sm:col-span-1">
              <span className="sr-only">Search</span>
              <Search aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" className="ps-9" placeholder="Search descriptions and vendors" maxLength={LIMITS.searchMax} {...select('q')} />
            </label>
            <label className="text-sm">
              <span className="sr-only">Group</span>
              <NativeSelect value={text(params.group) || 'all'} onChange={(e) => update('group', e.target.value === 'all' ? '' : e.target.value)}>
                <option value="all">All expenses</option>
                <option value="ungrouped">No group</option>
                <option value="grouped">Any group</option>
                {options.data?.groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label className="text-sm">
              <span className="sr-only">Show</span>
              <NativeSelect value={text(params.view) === 'all' ? 'all' : 'mine'} onChange={(e) => update('view', e.target.value === 'all' ? 'all' : '')}>
                <option value="mine">Involving me</option>
                <option value="all">All expenses I can see</option>
              </NativeSelect>
            </label>
          </div>
          <details open={advanced || undefined}>
            <DisclosureSummary className="min-h-0 justify-start gap-1 font-normal text-muted-foreground">More filters</DisclosureSummary>
            <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <label className="space-y-2 text-sm">
                <span>Person involved</span>
                <NativeSelect {...select('person')}>
                  <option value="">Anyone</option>
                  {options.data?.people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <label className="space-y-2 text-sm">
                <span>Paid by</span>
                <NativeSelect {...select('payer')}>
                  <option value="">Anyone</option>
                  {options.data?.people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <label className="space-y-2 text-sm">
                <span>Type</span>
                <NativeSelect {...select('type')}>
                  <option value="">Expenses and payments</option>
                  <option value="expense">Expenses</option>
                  <option value="payment">Payments</option>
                </NativeSelect>
              </label>
              <label className="space-y-2 text-sm">
                <span>Currency</span>
                <CurrencySelect any="All currencies" compact value={currencyParam(params.currency) ?? ''} onChange={(currency) => update('currency', currency)} />
              </label>
              <label className="space-y-2 text-sm">
                <span>Category</span>
                <NativeSelect {...select('category')}>
                  <option value="">All categories</option>
                  {options.data?.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <label className="space-y-2 text-sm">
                <span>From date</span>
                <Input type="date" {...select('from')} />
              </label>
              <label className="space-y-2 text-sm">
                <span>To date</span>
                <Input type="date" {...select('to')} />
              </label>
            </div>
          </details>
          {filtered && (
            <Button variant="ghost" size="sm" onClick={() => setSearch(() => ({}))}>
              <X className="h-4 w-4" aria-hidden="true" />
              Reset filters
            </Button>
          )}
        </section>
        {'error' in parsed ? (
          <p role="alert">{parsed.error}</p>
        ) : feed.error ? (
          <p role="alert">{describeError(feed.error).message}</p>
        ) : !feed.data ? (
          <p role="status">Loading expenses…</p>
        ) : firstRun ? (
          <FirstRun />
        ) : expenses.length === 0 ? (
          <div className="rounded-2xl border border-dashed px-6 py-12 text-center">
            <h2 className="text-xl font-semibold tracking-tight">No expenses</h2>
            <p className="mt-2 text-sm text-muted-foreground">{filtered ? 'Add an expense or change the filters.' : 'Add an expense.'}</p>
          </div>
        ) : (
          <div aria-label="Expense history" className="divide-y overflow-hidden rounded-2xl border bg-card">
            {expenses.map((expense) => (
              <FeedRow key={expense.id} expense={expense} />
            ))}
          </div>
        )}
        {feed.hasNextPage && (
          <Button variant="outline" disabled={feed.isFetchingNextPage} onClick={() => feed.fetchNextPage()}>
            {feed.isFetchingNextPage ? 'Loading…' : 'Load more expenses'}
          </Button>
        )}
      </div>
    </main>
  )
}

/** A feed item in the shared row: its own people, and its group, or "No group". */
function FeedRow({ expense: e }: { expense: typeof FeedItem.Type }) {
  const { attribution } = e
  return (
    <ExpenseRow
      expense={e}
      link={{ to: '/expenses/$expenseId', params: { expenseId: e.id } }}
      viewer={e.participantId}
      names={labelsOf(e.people)}
      attribution={attributionLine({ addedBy: attribution.createdBy?.name ?? null, editedBy: attribution.updatedBy?.name ?? null })}
      place={e.group}
      context={!e.group && e.kind === 'payment' && e.contextExpenseTitle ? `Payment for ${e.contextExpenseTitle}` : null}
    />
  )
}
