import { currencyParam, oneOf } from '~/client/search'
import type { FeedFilter, FeedScope } from '~/shared/api'
import { isCalendarDate } from '~/shared/dates'
import { LIMITS } from '~/shared/limits'
import { EXPENSE_KINDS } from '~/shared/vocabulary'
import { text, type SearchParams } from './-dashboard-search'

/** The Group select's choices that are a scope rather than one group; 'all' filters nothing. */
const scopeParam = oneOf(['grouped', 'ungrouped'] as const satisfies ReadonlyArray<typeof FeedScope.Type>)
const kindParam = oneOf(EXPENSE_KINDS)

/** The URL's filters as a feed filter, or the message to show instead of the list. */
export function toFilter(s: SearchParams, search: string): { filter: typeof FeedFilter.Type } | { error: string } {
  const group = text(s.group) || 'all'
  const currency = text(s.currency)
  const currencyCode = currencyParam(currency)
  const category = text(s.category)
  const kind = kindParam(text(s.type))
  const scope = scopeParam(group)
  const [from, to] = [text(s.from), text(s.to)]
  if (currency && !currencyCode) return { error: 'Choose a supported currency.' }
  if (category && !/^\d+$/.test(category)) return { error: 'Choose a category from the list.' }
  if ((from && !isCalendarDate(from)) || (to && !isCalendarDate(to))) return { error: 'Use a calendar date, YYYY-MM-DD.' }
  if (from && to && from > to) return { error: 'The start date must be on or before the end date.' }
  return {
    filter: {
      involvingMe: text(s.view) !== 'all',
      ...(scope ? { scope } : group !== 'all' ? { groupId: group } : {}),
      ...(search.trim() ? { search: search.trim().slice(0, LIMITS.searchMax) } : {}),
      ...(text(s.person) ? { personUserId: text(s.person) } : {}),
      ...(text(s.payer) ? { payerUserId: text(s.payer) } : {}),
      ...(currencyCode ? { currency: currencyCode } : {}),
      ...(category ? { categoryId: Number(category) } : {}),
      ...(kind ? { kind } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    },
  }
}
