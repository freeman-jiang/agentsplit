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
  total: '52.45',
  items: [
    { id: 'you', name: 'You', dish: 'polpette', price: '14.00' },
    { id: 'sam', name: 'Sam', dish: 'Margherita', price: '22.00' },
    { id: 'alex', name: 'Alex', dish: 'tiramisu', price: '12.00' },
  ],
} as const
export const dinnerTitle = `Lunch at ${bill.restaurant}`
const { currency, items } = bill
const total = minorOf(bill.total, currency)
const subtotal = sumMinor(items.map(item => minorOf(item.price, currency)))
if (subtotal + minorOf(bill.tax, currency) !== total) throw new Error('The receipt does not add up.')

// Weight the full bill by the dish prices. Record the resulting exact cents with BY_AMOUNT.
export const dinnerShares = resolveShares({
  amount: total, mode: 'shares', preferredParticipantId: 'you',
  participants: items.map(item => ({ participantId: item.id, weight: item.price })),
})
if (sumMinor(dinnerShares.values()) !== total) throw new Error('The shares do not cover the receipt.')
const [you, sam, alex] = items
export const order = `${bill.restaurant}. I paid. ${sam.name} had ${sam.dish}, ${alex.name} had ${alex.dish}, I had ${you.dish}.`
export const breakdown = items.map(item =>
  `${item.name} ${money(formatMinor({ amount: dinnerShares.get(item.id)!, currency }), currency)}`
).join(' · ')
