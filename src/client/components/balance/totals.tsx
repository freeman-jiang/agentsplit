import { cn } from '~/client/cn'
import { money } from '~/client/components/money'
import type { CurrencyCode } from '~/shared/currencies'
import { magnitude, netLabel, netTone } from './net'

/**
 * The caller's total per currency, a large amount over its label: the Dashboard
 * balance and the Groups balance. The amount leads at the left edge, so it never
 * moves with the length of the label. A zero total reads "Net balance", in ink.
 */
export function TotalAmounts(props: { totals: ReadonlyArray<{ readonly currency: CurrencyCode; readonly net: string }> }) {
  return (
    <ul className="mt-3 flex flex-wrap gap-x-12 gap-y-5 sm:mt-2">
      {props.totals.map(({ currency, net }) => {
        const tone = netTone(net)
        return (
          <li key={currency} className="space-y-1" data-currency={currency}>
            <p className={cn('text-3xl font-semibold num sm:text-4xl', tone === 'owe' && 'text-owe', tone === 'owed' && 'text-owed')}>
              {money(magnitude(net), currency)}
            </p>
            <p className="text-sm text-muted-foreground sm:text-xs">
              {tone === 'zero' ? 'Net balance' : netLabel(net, 'you')} · {currency}
            </p>
          </li>
        )
      })}
    </ul>
  )
}
