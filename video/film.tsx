import type { ComponentProps } from 'react'
import { AgentCard, TURNS } from '~/client/components/agent-demo'
import { World } from './world'
import { ease, phase, plane, type Pose } from './motion'
import { Setup, End } from './setup'
import { Balances, Ledger, Payments, split } from './ledger'
import { dinnerTitle } from './dinner'
import './film.css'

type Chat = ComponentProps<typeof AgentCard>['chat']
type Item = Chat['items'][number]

function script() {
  const dinner = TURNS.find(turn => turn.tools[1]?.name === 'create_expense')
  const question = TURNS.find(turn => turn.tools[0]?.name === 'get_balances')
  const groups = dinner?.tools[0]
  const save = dinner?.tools[1]
  const balances = question?.tools[0]
  if (!dinner || !question || groups?.name !== 'list_groups' || !save || !balances) {
    throw new Error('The landing demo no longer matches the film.')
  }
  return {
    dinner: { ask: `Add dinner at Dumpling Time, ${split.total.replace(/\.00$/, '')}. I paid, split it with Sam and Alex.` },
    question, groups, balances,
    save: { ...save, args: `${dinnerTitle} · ${split.total} · split evenly` },
  }
}

const { dinner, question, groups, save, balances } = script()
const receipt: Item[] = [
  { ...save, kind: 'tool', id: 4, done: true },
  { kind: 'answer', id: 5, text: `Added ${dinnerTitle} for ${split.total}. ${split.answer}`, words: Infinity },
]

function conversation({ time: t, followUp }: { time: number; followUp: boolean }): Chat {
  const turn = followUp ? question : dinner
  const send = followUp ? 1.48 : 2.95
  const elapsed = t - send
  const typed = followUp ? phase({ time: t, start: 0.18, end: 1.12 }) : phase({ time: t, start: -0.18, end: 2.46 })
  const items: Item[] = followUp ? [...receipt] : []
  if (elapsed < 0) return { input: turn.ask.slice(0, Math.ceil(typed * turn.ask.length)), items }
  items.push({ kind: 'ask', id: 0, text: turn.ask })
  if (elapsed < 0.57) items.push({ kind: 'thinking', id: 1 })
  else if (followUp) {
    items.push({ ...balances, kind: 'tool', id: 2, result: split.result, done: elapsed >= 1.28 })
    if (elapsed >= 1.48) items.push({ kind: 'answer', id: 3, text: split.answer, words: Math.floor((elapsed - 1.48) * 10) })
  } else {
    items.push({ ...groups, kind: 'tool', id: 2, done: elapsed >= 1.4 })
    if (elapsed >= 1.75) items.push({ ...save, kind: 'tool', id: 3, done: elapsed >= 2.75 })
  }
  return { input: '', items }
}

function Agent({ time: t, followUp = false, pose }: { time: number; followUp?: boolean; pose: Pose }) {
  const open = t >= (followUp ? 1.48 : 2.95) ? 1 : 0
  const press = phase({ time: t, start: followUp ? 1.29 : 2.76, end: followUp ? 1.59 : 3.06 })
  const elapsed = t - (followUp ? 1.48 : 2.95)
  const style = {
    ...plane(pose),
    '--paper': open,
    '--press': 1 - 0.18 * Math.sin(Math.PI * press) ** 2,
    '--angle': `${t * 460}deg`,
    '--ask': ease({ time: elapsed, start: 0, end: 0.22 }),
    '--scroll': followUp ? ease({ time: elapsed, start: 0.31, end: 0.9 }) : 0,
    '--lookup': ease({ time: elapsed, start: 0.57, end: 0.83 }),
    '--save': ease({ time: elapsed, start: 1.75, end: 2 }),
    '--light': `${100 - 200 * phase({ time: elapsed, start: 0, end: 0.6 })}%`,
  }
  return <div className="plane agent" data-follow={followUp} style={style}><AgentCard chat={conversation({ time: t, followUp })} /></div>
}

function Dinner({ time }: { time: number }) {
  const title = ease({ time, start: 0.55, end: 1.38 }) - ease({ time, start: 2.72, end: 3.35 })
  const submit = 6.85
  const enter = ease({ time, start: submit, end: submit + 0.62 })
  const depart = ease({ time, start: 10.11, end: 11.06 })
  const typing = time < submit
  const show = typing ? ease({ time, start: 3.48, end: 3.97 }) : enter
  const zoom = typing ? 2.94 : 2.48 + 0.26 * enter
  return <>
    <div className="intro font-display" style={{ opacity: title, letterSpacing: `${-0.03 + time * 0.007}em` }}>AgentSplit</div>
    {time >= 3.48 && <div className="layer" style={{ opacity: show * (1 - depart) }}>
      <Agent time={time - submit + 2.95} pose={{
        x: 960, y: typing ? 170 - 124 * zoom + 64 * (1 - show) : 540 + 88 * (1 - enter),
        scale: zoom + depart * 1.64, yaw: typing ? 0 : 9 * (1 - enter), pitch: typing ? 0 : 4 * (1 - enter),
      }} />
    </div>}
  </>
}

function LedgerShot({ time }: { time: number }) {
  const enter = ease({ time, start: 11.35, end: 12.12 })
  const exit = ease({ time, start: 14.22, end: 14.93 })
  return <div className="plane ledger" style={{
    ...plane({ x: 960, y: 540 - exit * 1160, scale: 1.3 + 1.28 * enter, yaw: -24 * (1 - enter), pitch: 4 * (1 - enter) }),
    opacity: enter,
  }}>
    <Ledger progress={ease({ time, start: 12.1, end: 12.69 })} />
  </div>
}

function BalanceShot({ time }: { time: number }) {
  const enter = ease({ time, start: 14.23, end: 14.96 })
  const draw = ease({ time, start: 14.74, end: 15.71 })
  const figures = ease({ time, start: 14.96, end: 15.48 })
  const style = {
    ...plane({ x: 960, y: 644 + (1 - enter) * 1090, scale: 3.02, yaw: 0, pitch: 0 }),
    '--draw': draw, '--figures': figures,
  }
  return <>
    <div className="credit" style={{ opacity: figures }}>You get back <span className="num text-owed">{split.credit}</span></div>
    <div className="plane balances" style={style}><Balances /></div>
  </>
}

function Answer({ time }: { time: number }) {
  const local = time - 17.15
  const typing = local < 1.48
  const enter = ease({ time: local, start: 1.48, end: 1.85 })
  const next = ease({ time: local, start: 4.28, end: 5 })
  return <>
    {next < 1 && <div className="layer">
      <Agent time={local + 0.54 * ease({ time: local, start: 1.48, end: 3.18 })} followUp pose={{
        x: 960 - next * 1900, y: typing ? 540 - 124 * 3 : 540 + 60 * (1 - enter),
        scale: typing ? 3 : 2.64 + 0.18 * enter, yaw: -next * 13, pitch: 0,
      }} />
    </div>}
    {next > 0 && <div className="plane payments" style={plane({
      x: 960 + 1740 * (1 - next), y: 540, scale: 3.15, yaw: 12 * (1 - next), pitch: 0,
    })}><Payments /></div>}
  </>
}

export function Film({ time }: { time: number }) {
  const flash = Math.exp(-(((time - 11.16) * 7) ** 2))
  return <div className="film">
    {time < 23.87 && <World time={time} />}
    {time < 11.1 && <Dinner time={time} />}
    {time >= 11.35 && time < 15 && <LedgerShot time={time} />}
    {time >= 14.23 && time < 17.15 && <BalanceShot time={time} />}
    {time >= 17.15 && time < 23.87 && <Answer time={time} />}
    {time >= 23.87 && time < 28.52 && <Setup time={time - 23.87} />}
    {time >= 28.52 && <End time={time - 28.52} />}
    {flash > 0.001 && <div className="layer" style={{ background: 'white', opacity: flash }} />}
  </div>
}
