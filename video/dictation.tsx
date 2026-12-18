import { Mic } from 'lucide-react'
import { phrases } from './dinner'
import { ease } from './motion'

const start = 0.02
const recognized = [0.56, 1.16, 1.76, 2.57] as const
export const orderSend = 2.95

export function transcript(time: number) {
  return phrases.slice(0, recognized.filter(at => time >= at).length).join(' ')
}

// Each phrase has a short pause. Move the level history left as the next phrase arrives.
const syllables = [
  [0.13, 0.51], [0.26, 0.91], [0.39, 0.68], [0.51, 0.79],
  [0.67, 0.48], [0.78, 0.67], [0.96, 1], [1.1, 0.72],
  [1.29, 0.88], [1.42, 0.45], [1.56, 0.91], [1.7, 0.62],
  [1.88, 0.92], [2.02, 0.49], [2.15, 0.72], [2.27, 0.78], [2.42, 1], [2.55, 0.65],
] as const

function level(time: number) {
  const beat = (center: number) => Math.exp(-(((time - center) / 0.072) ** 2))
  return Math.min(1, syllables.reduce((sum, [at, weight]) => sum + weight * beat(at), 0))
}

export function Dictation({ time }: { time: number }) {
  if (time < start || time >= orderSend) return null
  const enter = ease({ time, start, end: start + 0.16 })
  const exit = ease({ time, start: 2.6, end: 2.72 })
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
