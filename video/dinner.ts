import { money } from '~/client/components/money'
import { formatMinor, minorOf, sumMinor } from '~/shared/minor'
import { resolveShares } from '~/shared/split'
import photo from './receipt.jpg'

export const bill = {
  restaurant: "L'Oro Di Napoli",
  date: '2025-01-04',
  photo,
  currency: 'USD',
  tax: '4.45',
  receiptTotal: '52.45',
  tip: { amount: '10.00', printed: false },
  items: [
    { id: 'you', name: 'You', dish: 'meatballs', price: '14.00' },
    { id: 'bob', name: 'Bob', dish: 'pizza', price: '22.00' },
    { id: 'alice', name: 'Alice', dish: 'tiramisu', price: '12.00' },
  ],
} as const
export const dinnerTitle = `Lunch at ${bill.restaurant}`
const { currency, items } = bill
const receipt = minorOf(bill.receiptTotal, currency)
const tip = minorOf(bill.tip.amount, currency)
const total = bill.tip.printed ? receipt : sumMinor([receipt, tip])
export const amountPaid = formatMinor({ amount: total, currency })
const tipText = money(bill.tip.amount, currency).replace(/\.00$/, '')
export const photoCaption = `${bill.restaurant}. I paid${bill.tip.printed ? '' : ` and tipped ${tipText}`}.`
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
  `I got the ${you.dish}.`,
  `${bob.name} got the ${bob.dish}.`,
  `${alice.name} got the ${alice.dish}.`,
] as const
export const breakdown = items.map(item =>
  `${item.name} ${money(formatMinor({ amount: dinnerShares.get(item.id)!, currency }), currency)}`
).join(' · ')
