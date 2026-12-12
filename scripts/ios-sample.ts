// Debug only. Recompute the in-memory ledger after every change, like a server read.
import './ios-sample-encoding'
import { computeBalances, suggestSettlements } from '../src/shared/balances'
import type { CurrencyCode } from '../src/shared/currencies'
import { formatMinor, minorOf } from '../src/shared/minor'

type Item = { currencyCode: CurrencyCode; payers: { participant: string; amount: string }[]; portions: Record<string, string> }

function balances(items: Item[]) {
  const entries = items.map(({ currencyCode: currency, payers, portions }) => ({
    currency,
    payers: new Map(payers.map((p) => [p.participant, minorOf(p.amount, currency)])),
    shares: new Map(Object.entries(portions).map(([id, amount]) => [id, minorOf(amount, currency)])),
  }))
  return [...computeBalances(entries)].map(([currency, rows]) => ({
    currencyCode: currency,
    balances: Object.fromEntries([...rows].map(([id, row]) => [id, { total: formatMinor({ amount: row.net, currency }) }])),
    reimbursements: suggestSettlements(rows).map((t) => ({ ...t, amount: formatMinor({ amount: t.amount, currency }) })),
  }))
}

Object.assign(globalThis, { balances: (input: string) => JSON.stringify(balances(JSON.parse(input) as Item[])) })
