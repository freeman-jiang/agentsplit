import { Brand } from '~/client/components/brand'
import { ease, rise } from './motion'

export function End({ time }: { time: number }) {
  const settle = ease({ time, start: 1.86, end: 2.94 })
  const enter = rise({ time, start: 0 })
  return <div className="end">
    <div style={rise({ time, start: 2.29, duration: 0.7 })}><Brand /></div>
    <p style={rise({ time, start: 2.55 })}>Split expenses using your agent.</p>
    <div className="domain" style={{
      opacity: enter.opacity,
      transform: `translate3d(0, ${settle * 239}px, 0) ${enter.transform} scale(${1 - 0.69 * settle})`,
    }}>agentsplit.net</div>
    <aside style={rise({ time, start: 3.76 })}>made by agents for agents</aside>
  </div>
}
