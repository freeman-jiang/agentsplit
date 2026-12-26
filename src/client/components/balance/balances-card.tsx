// The Balances tab's chart, ported from the current app's balances-list.tsx.
import { cn } from '~/client/cn'
import { magnitude, NET_CLASS, netTone } from '~/client/components/balance/net'
import { money } from '~/client/components/money'
import type { CurrencyBalances } from '~/shared/api'

type Currencies = ReadonlyArray<typeof CurrencyBalances.Type>
type Names = ReadonlyMap<string, string>

/** Minor-unit magnitude of a decimal string, for bar widths only. */
const size = (amount: string) => Math.abs(Number(amount.replace('.', '')))

/** The name column and the chart column of the balance chart; the header, the zero line and the rows share it. */
const columns = 'grid grid-cols-[minmax(0,6rem)_minmax(0,1fr)] gap-3 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4'

export function BalancesCard(props: { currencies: Currencies; names: Names }) {
  return (
    <section className="rounded-2xl border bg-card p-6" aria-labelledby="balances-title">
      <h2 id="balances-title" className="text-base font-semibold leading-tight">
        Balances
      </h2>
      <p className="mt-1.5 mb-4 text-sm text-muted-foreground">Net balance per person, across all group expenses.</p>
      {props.currencies.length === 0 ? (
        <p className="text-sm text-muted-foreground">No expenses yet. Your balances will appear here.</p>
      ) : (
        props.currencies.map((c) => {
          const largest = Math.max(1, ...c.balances.map((b) => size(b.net)))
          return (
            <div key={c.currency} className="mb-4 last:mb-0">
              <h3 className={cn('eyebrow', props.currencies.length === 1 && 'sr-only')}>{c.currency}</h3>
              {/* Names sit in one fixed column; the chart beside it keeps debts left of zero and credits right of it. */}
              <div aria-hidden="true" className={cn(columns, 'text-xs text-muted-foreground')}>
                <span />
                <span className="grid grid-cols-2">
                  <span className="px-2 text-right">Owes</span>
                  <span className="px-2">Gets back</span>
                </span>
              </div>
              <div className="relative">
                {/* The center line of the chart column marks zero. */}
                <div aria-hidden="true" className={cn(columns, 'pointer-events-none absolute inset-0')}>
                  <span />
                  <span className="relative">
                    <span className="absolute inset-y-0 left-1/2 w-px bg-border" />
                  </span>
                </div>
                <ul className="space-y-1.5">
                  {c.balances.map((b) => {
                    const tone = netTone(b.net)
                    const width = `${(size(b.net) / largest) * 100}%`
                    return (
                      <li key={b.participantId} className={cn(columns, 'items-center text-sm')} data-testid="balance-row">
                        <span className="truncate">{props.names.get(b.participantId) ?? 'Unknown'}</span>
                        <span className="grid grid-cols-2">
                          {tone === 'zero' ? (
                            <span className="col-span-2 flex h-8 items-center justify-center">
                              <span className={cn('relative bg-card px-2 num', NET_CLASS[tone])}>{money(magnitude(b.net), c.currency)}</span>
                            </span>
                          ) : (
                            <>
                              {/* Auto margins keep short amounts beside zero and let wide ones use the empty half of the chart. */}
                              <span className="relative flex h-8 items-center pr-2">
                                {tone === 'owe' && (
                                  <>
                                    <span aria-hidden="true" className="absolute inset-y-1 right-0 rounded-s-md bg-owe/15 dark:bg-owe/20" style={{ width }} />
                                    <span className={cn('relative ml-auto num', NET_CLASS[tone])}>{money(b.net, c.currency)}</span>
                                  </>
                                )}
                              </span>
                              <span className="relative flex h-8 flex-row-reverse items-center pl-2">
                                {tone === 'owed' && (
                                  <>
                                    <span aria-hidden="true" className="absolute inset-y-1 left-0 rounded-e-md bg-owed/15 dark:bg-owed/20" style={{ width }} />
                                    <span className={cn('relative mr-auto num', NET_CLASS[tone])}>{money(b.net, c.currency)}</span>
                                  </>
                                )}
                              </span>
                            </>
                          )}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </div>
            </div>
          )
        })
      )}
    </section>
  )
}
