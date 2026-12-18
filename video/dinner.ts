import { money } from '~/client/components/money'
import { formatMinor, minorOf, sumMinor } from '~/shared/minor'
import { resolveShares } from '~/shared/split'

// Timing stand-in until the photograph and its item assignments are available.
export const bill = {
  restaurant: 'Dumpling Time',
  currency: 'USD',
  items: [
    { id: 'you', name: 'You', dish: 'Noodles', price: '24.00' },
    { id: 'sam', name: 'Sam', dish: 'Dumplings', price: '28.00' },
    { id: 'alex', name: 'Alex', dish: 'Short ribs', price: '32.00' },
  ],
} as const
export const dinnerTitle = `Dinner at ${bill.restaurant}`
const { currency, items } = bill
const total = sumMinor(items.map(item => minorOf(item.price, currency)))
export const dinnerAmount = formatMinor({ amount: total, currency })
export const dinnerShares = resolveShares({
  amount: total, mode: 'amount', preferredParticipantId: 'you',
  participants: items.map(item => ({ participantId: item.id, weight: String(minorOf(item.price, currency)) })),
})
const [you, sam, alex] = items
export const order = `I paid. Sam had ${sam.dish.toLowerCase()}, Alex had ${alex.dish.toLowerCase()} and I had ${you.dish.toLowerCase()}. Split it.`
export const breakdown = items.map(item =>
  `${item.name} ${money(formatMinor({ amount: dinnerShares.get(item.id)!, currency }), currency)}`
).join('   ·   ')
