import { money } from '~/client/components/money'
import { bill, dinnerAmount } from './dinner'
import { ease, plane } from './motion'

function Photo() {
  return <div className="receipt-paper font-mono">
    <b>{bill.restaurant}</b>
    {bill.items.map(item => <div key={item.id}><span>{item.dish}</span>{money(item.price, bill.currency)}</div>)}
    <div><span>Total</span>{money(dinnerAmount, bill.currency)}</div>
  </div>
}

export function Receipt({ time, reveal }: { time: number; reveal: number }) {
  const exit = ease({ time, start: 3.32, end: 4.12 })
  return <div className="receipt-photo" style={plane({
    x: 960 - 614 * reveal - 740 * exit, y: 540, scale: 2.3 - 0.61 * reveal,
    yaw: 7 * reveal, pitch: 2, roll: -4 + 6 * reveal - 9 * exit,
  })}><Photo /></div>
}

export const photoSend = -0.67

export function Attachment({ time }: { time: number }) {
  const attach = ease({ time, start: -1.84, end: -1.12 })
  const send = ease({ time, start: photoSend, end: -0.04 })
  const x = -249 * (1 - attach) - 462 * (1 - send)
  const y = 177 * (1 - send) - 90 * (1 - attach) - 52 * Math.sin(Math.PI * send)
  return <div className="attachment" style={{
    opacity: ease({ time, start: -1.84, end: -1.61 }),
    transform: `translate3d(${x}px, ${y}px, 0) rotate(${-7 * (1 - attach)}deg) scale(${1 + (1 - attach) * 2.5 - 0.26 * send})`,
  }}><Photo /></div>
}
