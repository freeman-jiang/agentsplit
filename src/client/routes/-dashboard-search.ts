import { searchParams, text as textOf, textParam } from '~/client/search'

// Every filter stays as the URL has it, so a value the feed cannot use shows a message (toFilter in -dashboard-filter.ts).
// Kept separate from toFilter so the `/` route validator does not pull currencies or limits into the entry bundle.
export const parseSearch = searchParams({
  q: textParam,
  group: textParam,
  view: textParam,
  person: textParam,
  payer: textParam,
  type: textParam,
  currency: textParam,
  category: textParam,
  from: textParam,
  to: textParam,
})

export type SearchParams = ReturnType<typeof parseSearch>
export type FilterKey = keyof SearchParams

export const text = (value: string | number | undefined) => textOf(value) ?? ''
