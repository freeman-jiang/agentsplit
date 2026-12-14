import { cn } from '~/client/cn'
import { money } from '~/client/components/money'
import type { CurrencyCode } from '~/shared/currencies'
import { magnitude, netLabel, netTone } from './net'

/**
 * The caller's total per currency, a large amount over its label: the Dashboard
 * balance and the Groups balance. The amount leads at the left edge, so it never
 * moves with the length of the label. A zero total reads "Net balance", in ink.
 * The label comes first in the document, so a screen reader says "You owe" before
 * the amount, which has no sign; the column shows it under the amount.
 */
export function TotalAmounts(props: { totals: ReadonlyArray<{ readonly currency: CurrencyCode; readonly net: string }> }) {
  return (
    <ul className="mt-3 flex flex-wrap gap-x-12 gap-y-5 sm:mt-2">
      {props.totals.map(({ currency, net }) => {
        const tone = netTone(net)
        return (
          <li key={currency} className="flex min-w-0 max-w-full flex-col-reverse gap-1" data-currency={currency}>
            <p className="text-sm text-muted-foreground sm:text-xs">
              {tone === 'zero' ? 'Net balance' : netLabel(net, 'you')} · {currency}
            </p>
            {/* A very large amount in a long currency symbol wraps inside a narrow card instead of overflowing it. */}
            <p className={cn('text-3xl font-semibold num [overflow-wrap:anywhere] [white-space:normal] sm:text-4xl', tone === 'owe' && 'text-owe', tone === 'owed' && 'text-owed')}>
              {money(magnitude(net), currency)}
            </p>
          </li>
        )
      })}
    </ul>
  )
}
