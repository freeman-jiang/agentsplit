import { Mic } from 'lucide-react'
import { phrases } from './dinner'
import { ease } from './motion'

const start = 0.62
const recognized = [1.12, 1.98, 2.54] as const
export const orderSend = 2.95

export function transcript(time: number) {
  return phrases.slice(0, recognized.filter(at => time >= at).length).join(' ')
}

// Each phrase has a short pause. Move the level history left as the next phrase arrives.
function level(time: number) {
  const beat = (center: number) => Math.exp(-(((time - center) / 0.105) ** 2))
  return Math.min(1, beat(0.79) + beat(1.04) + beat(1.33) + beat(1.6) + beat(1.82) + beat(2.11) + beat(2.39))
}

export function Dictation({ time }: { time: number }) {
  if (time < start || time >= orderSend) return null
  const enter = ease({ time, start, end: start + 0.16 })
  const exit = ease({ time, start: 2.69, end: orderSend })
  return <div className="dictation" style={{ opacity: enter * (1 - exit) }}>
    <span className="microphone"><Mic size={21} strokeWidth={2.2} /></span>
    <svg width="218" height="34" aria-hidden="true">
      {Array.from({ length: 36 }, (_, index) => {
        const t = time - (35 - index) * 0.012
        const amplitude = 1 + level(t) * (8 + 4 * Math.sin(46 * t) + 2.4 * Math.sin(115 * t))
        return <path key={index} d={`M ${4 + index * 6} ${17 - amplitude} v ${2 * amplitude}`}
          stroke="currentColor" strokeWidth={3.6} strokeLinecap="round" />
      })}
    </svg>
  </div>
}
