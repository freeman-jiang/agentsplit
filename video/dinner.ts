import { money } from '~/client/components/money'
import { formatMinor, minorOf, sumMinor } from '~/shared/minor'
import { resolveShares } from '~/shared/split'
import photo from './receipt.png'

export const bill = {
  restaurant: 'Pippo & Twig',
  date: '2025-01-04',
  photo,
  currency: 'USD',
  tax: '4.45',
  receiptTotal: '62.45',
  tip: '10.00',
  items: [
    { id: 'you', name: 'You', dish: 'meatballs', price: '14.00' },
    { id: 'bob', name: 'Bob', dish: 'pizza', price: '22.00' },
    { id: 'alice', name: 'Alice', dish: 'tiramisu', price: '12.00' },
  ],
} as const
export const dinnerTitle = `Lunch at ${bill.restaurant}`
const { currency, items } = bill
const total = minorOf(bill.receiptTotal, currency)
const tip = minorOf(bill.tip, currency)
export const amountPaid = formatMinor({ amount: total, currency })
const subtotal = sumMinor(items.map(item => minorOf(item.price, currency)))
if (subtotal + minorOf(bill.tax, currency) + tip !== total) throw new Error('The receipt does not add up.')

// Weight the full bill by the dish prices. Record the resulting exact cents with BY_AMOUNT.
export const dinnerShares = resolveShares({
  amount: total, mode: 'shares', preferredParticipantId: 'you',
  participants: items.map(item => ({ participantId: item.id, weight: item.price })),
})
if (sumMinor(dinnerShares.values()) !== total) throw new Error('The shares do not cover the receipt.')
const [you, bob, alice] = items
export const phrases = [
  `I had ${you.dish},`,
  `${bob.name} had ${bob.dish},`,
  `${alice.name} had ${alice.dish}.`,
] as const
export const breakdown = items.map(item =>
  `${item.name} ${money(formatMinor({ amount: dinnerShares.get(item.id)!, currency }), currency)}`
).join(' · ')
