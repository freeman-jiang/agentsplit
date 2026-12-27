import type { CurrencyCode } from './currencies'
import { LIMITS } from './limits'
import { formatMinor, minor, minorOf } from './minor'

/** The debt is the full settlement. amountText is the checked field value, or null before entry or on error. */
export function suggestedPayment({ debt, currency, amountText }: { debt: string; currency: CurrencyCode; amountText: string | null }) {
  const total = minorOf(debt, currency)
  const limit = minorOf(String(LIMITS.amountMax), currency)
  if (total <= limit) return { amount: debt, limited: false, remaining: null }

  const paid = amountText === null ? null : minorOf(amountText, currency)
  return {
    amount: formatMinor({ amount: limit, currency }),
    limited: true,
    remaining: paid !== null && paid > 0n && paid <= limit ? formatMinor({ amount: minor(total - paid), currency }) : null,
  }
}
