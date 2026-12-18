import { Mic } from 'lucide-react'
import { phrases } from './dinner'
import { ease } from './motion'

const start = 0.62
const recognized = [1.65, 2.83, 4.31] as const
export const orderSend = 4.84

export function transcript(time: number) {
  return phrases.slice(0, recognized.filter(at => time >= at).length).join(' ')
}

// Each phrase has a short pause. Move the level history left as the next phrase arrives.
const syllables = [
  [0.76, 0.54], [0.98, 0.83], [1.16, 0.38], [1.36, 1], [1.55, 0.71],
  [1.91, 0.95], [2.13, 0.72], [2.31, 0.36], [2.51, 1], [2.73, 0.61],
  [3.03, 0.93], [3.21, 0.65], [3.43, 0.83], [3.57, 0.39], [3.72, 0.57], [3.89, 0.69], [4.06, 1], [4.26, 0.63],
] as const

function level(time: number) {
  const beat = (center: number) => Math.exp(-(((time - center) / 0.105) ** 2))
  return Math.min(1, syllables.reduce((sum, [at, weight]) => sum + weight * beat(at), 0))
}

export function Dictation({ time }: { time: number }) {
  if (time < start || time >= orderSend) return null
  const enter = ease({ time, start, end: start + 0.16 })
  const exit = ease({ time, start: orderSend - 0.27, end: orderSend })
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
