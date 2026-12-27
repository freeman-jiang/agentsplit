import { expect, it } from 'vitest'
import { suggestedPayment } from '../src/shared/suggested-payment'

for (const { currency, below, limit, above, unit } of [
  { currency: 'IDR', below: '9999999', limit: '10000000', above: '10000001', unit: '1' },
  { currency: 'INR', below: '9999999.99', limit: '10000000.00', above: '10000000.01', unit: '0.01' },
] as const) {
  it(`keeps an ordinary ${currency} suggestion verbatim even when paying less`, () => {
    for (const debt of [below, limit, '1']) {
      expect(suggestedPayment({ currency, debt, amountText: unit })).toEqual({ amount: debt, limited: false, remaining: null })
    }
  })

  it(`limits one ${currency} payment and subtracts only a valid amount`, () => {
    const suggest = (amountText: string | null) => suggestedPayment({ currency, debt: above, amountText })
    expect(suggest(limit)).toEqual({ amount: limit, limited: true, remaining: unit })
    expect(suggest(above)).toEqual({ amount: limit, limited: true, remaining: null })
    expect(suggest(null)).toEqual({ amount: limit, limited: true, remaining: null })
    const debt = '9007199254740993'
    expect(suggestedPayment({ currency, debt, amountText: unit })).toEqual({
      amount: limit, limited: true, remaining: currency === 'IDR' ? '9007199254740992' : '9007199254740992.99',
    })
  })
}
