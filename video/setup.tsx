import { Brand } from '~/client/components/brand'
import { ease, rise } from './motion'

export function End({ time }: { time: number }) {
  const settle = ease({ time, start: 1.18, end: 2.26 })
  const enter = rise({ time, start: 0 })
  return <div className="end">
    <div style={rise({ time, start: 1.61, duration: 0.7 })}><Brand /></div>
    <p style={rise({ time, start: 1.87 })}>Split expenses using your agent.</p>
    <div className="terms" style={rise({ time, start: 2.16 })}>Free and open-source</div>
    <div className="domain" style={{
      opacity: enter.opacity,
      transform: `translate3d(0, ${settle * 239}px, 0) ${enter.transform} scale(${1 - 0.69 * settle})`,
    }}>agentsplit.net</div>
    <aside style={rise({ time, start: 3.08 })}>made by agents for agents</aside>
  </div>
}
