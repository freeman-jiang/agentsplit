import type { ComponentProps } from 'react'
import { AgentCard } from '~/client/components/agent-demo'
import { money } from '~/client/components/money'
import { formatMinor, minorOf, sumMinor } from '~/shared/minor'
import { resolveShares } from '~/shared/split'
import { ease, phase, plane } from './motion'

type Chat = ComponentProps<typeof AgentCard>['chat']
const currency = 'USD'
const items = [
  { id: 'you', name: 'You', dish: 'Udon', price: '16.00' },
  { id: 'sam', name: 'Sam', dish: 'Ramen', price: '18.00' },
]
const total = sumMinor(items.map(item => minorOf(item.price, currency)))
const shares = resolveShares({
  mode: 'amount', amount: total, preferredParticipantId: 'you',
  participants: items.map(item => ({ participantId: item.id, weight: String(minorOf(item.price, currency)) })),
})
const amount = money(formatMinor({ amount: total, currency }), currency)
const breakdown = items.map(item =>
  `${item.name} · ${item.dish} · ${money(formatMinor({ amount: shares.get(item.id)!, currency }), currency)}`
).join('     /     ')

function Photo() {
  return <div className="receipt-paper font-mono">
    <b>Lunch</b>
    {items.map(item => <div key={item.id}><span>{item.dish}</span>{money(item.price, currency)}</div>)}
    <div><span>Total</span>{amount}</div>
  </div>
}

function order(time: number): Chat {
  const message = 'I paid. Sam had ramen, I had udon. Split lunch.'
  const sent = time - 2.22
  const typed = phase({ time, start: 0.54, end: 1.94 })
  if (sent < 0) return { input: message.slice(0, Math.ceil(message.length * typed)), items: [] }
  const items: Chat['items'][number][] = [{ kind: 'ask', id: 0, text: message }]
  if (sent < 0.32) items.push({ kind: 'thinking', id: 1 })
  else items.push({ kind: 'answer', id: 2, text: breakdown, words: Infinity })
  if (sent >= 0.96) items.push({
    kind: 'tool', id: 3, name: 'create_expense', args: `Lunch · ${amount} · BY_AMOUNT`,
    result: 'Saved', done: sent >= 1.69,
  })
  return { input: '', items }
}

export function Receipt({ time }: { time: number }) {
  const reveal = ease({ time, start: 0, end: 0.92 })
  const send = ease({ time, start: 2.06, end: 2.44 })
  const exit = ease({ time, start: 4.78, end: 5.5 })
  const fade = ease({ time, start: 2.52, end: 2.84 })
  const style = {
    ...plane({ x: 1250 + 1340 * (1 - reveal), y: 540, scale: 2.03, yaw: -6, pitch: 2, roll: -1 }),
    '--angle': `${time * 460}deg`, '--press': 1 - 0.16 * Math.sin(send * Math.PI),
    '--ask': send, '--lookup': 1, '--save': ease({ time, start: 3.18, end: 3.45 }),
    '--breakdown': fade,
  }
  return <div className="receipt-scene" style={{ opacity: 1 - exit, transform: `translateY(${-940 * exit}px)` }}>
    <div className="receipt-photo" style={plane({
      x: 960 - 614 * reveal, y: 540, scale: 2.3 - 0.61 * reveal, yaw: 7 * reveal, pitch: 2, roll: -4 + 6 * reveal,
    })}><Photo /></div>
    <div className="plane agent receipt-chat" style={style}>
      <AgentCard chat={order(time)} />
      <div className="attachment" style={{ transform: `translate3d(0,${118 * (1 - send)}px,0) scale(${1 - send * 0.24})` }}>
        <Photo />
      </div>
    </div>
  </div>
}
