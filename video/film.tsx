import type { ComponentProps, ReactNode } from 'react'
import { AgentCard, TURNS } from '~/client/components/agent-demo'
import { ease, phase, plane, rise, type Pose } from './motion'
import { Setup, End } from './setup'
import { Balances, Ledger, Payments } from './ledger'
import { dinnerTitle } from './dinner'
import './film.css'

type Chat = ComponentProps<typeof AgentCard>['chat']
type Item = Chat['items'][number]

function Title({ time, start, end, children }: { time: number; start: number; end: number; children: ReactNode }) {
  const out = ease({ time, start: end - 0.48, end })
  const enter = rise({ time, start, duration: 0.75 })
  return <div className="title font-display" style={{ ...enter, opacity: enter.opacity * (1 - out), left: 132 - out * 135 }}>{children}</div>
}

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
    dinner: { ask: 'Add dinner at Dumpling Time, $84. I paid, split it with Sam and Alex.' },
    question, groups, balances,
    save: { ...save, args: `${dinnerTitle} · $84.00 · split evenly` },
  }
}

const { dinner, question, groups, save, balances } = script()
const receipt: Item[] = [
  { ...save, kind: 'tool', id: 4, done: true },
  { kind: 'answer', id: 5, text: `Added ${dinnerTitle} for $84.00. Sam and Alex each owe you $28.00.`, words: Infinity },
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
    items.push({ ...balances, kind: 'tool', id: 2, result: 'Sam −$28.00 · Alex −$28.00 · You +$56.00', done: elapsed >= 1.28 })
    if (elapsed >= 1.48) items.push({ kind: 'answer', id: 3, text: 'Sam and Alex each owe you $28.00.', words: Math.floor((elapsed - 1.48) * 10) })
  } else {
    items.push({ ...groups, kind: 'tool', id: 2, done: elapsed >= 1.4 })
    if (elapsed >= 1.75) items.push({ ...save, kind: 'tool', id: 3, done: elapsed >= 2.75 })
  }
  return { input: '', items }
}

function Agent({ time: t, followUp = false, pose }: { time: number; followUp?: boolean; pose: Pose }) {
  const open = followUp ? 1 : ease({ time: t, start: 2.54, end: 3.12 })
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

function Opening({ time: t }: { time: number }) {
  const pull = ease({ time: t, start: 2.22, end: 3.68 })
  const glide = ease({ time: t, start: -0.9, end: 3.8 })
  const wide = ease({ time: t, start: 5.77, end: 7.12 })
  const push = ease({ time: t, start: 7.9, end: 9.15 })
  return <>
    <Title time={t} start={3.2} end={6.18}>Your<br />agent.</Title>
    <Agent time={t} pose={{
      x: 933 + glide * 27 + pull * 252 - wide * 762 - push * 1300,
      y: 546 - (1 - pull) * 124 * (3.1 - glide * 0.10) + wide * 14,
      scale: 3.1 - glide * 0.10 - pull * 1.03 - wide * 0.55,
      yaw: -5 + glide * 5 - pull * 12 + wide * 24,
      pitch: 7 - 3 * pull, roll: -2 + glide * 2 - pull * 1.6 + wide * 3,
    }} />
  </>
}

function Transfer({ time: t }: { time: number }) {
  const trace = ease({ time: t, start: 6.73, end: 7.76 })
  const opacity = ease({ time: t, start: 6.68, end: 7.04 }) - ease({ time: t, start: 7.79, end: 8.12 })
  const curve = 'M 790 590 C 1006 590 912 482 1130 482'
  return <svg width="1920" height="1080" style={{ position: 'absolute', opacity }}>
    <path d={curve} fill="none" stroke="#c6c6c6" strokeWidth="3" />
    <path d={curve} fill="none" stroke="#181818" strokeWidth="6" pathLength="1"
      strokeDasharray=".19 1" strokeDashoffset={0.19 - trace * 1.19} strokeLinecap="round" />
  </svg>
}

function Books({ time: t }: { time: number }) {
  const wide = ease({ time: t, start: 5.77, end: 7.12 })
  const push = ease({ time: t, start: 7.9, end: 9.15 })
  const swap = ease({ time: t, start: 10.86, end: 12.06 })
  const draw = ease({ time: t, start: 11.86, end: 13.11 })
  const leave = ease({ time: t, start: 14.28, end: 15.39 })
  const style = {
    ...plane({
      x: 1195 + 260 * (1 - swap) - 290 * leave,
      y: 540 + 1120 * (1 - swap) - 1220 * leave,
      scale: 2.22 + 0.06 * draw,
      pitch: 12 * (1 - swap) + 2 - leave * 14, yaw: -7 + 7 * draw,
    }),
    '--draw': draw,
    '--figures': ease({ time: t, start: 12.14, end: 12.68 }),
  }
  return <>
    <Title time={t} start={8.65} end={11.56}>Your<br />ledger.</Title>
    {t < 12.1 && <div className="plane ledger" style={plane({
      x: 1445 + 1230 * (1 - wide) - 218 * push,
      y: 540 - swap * 1200,
      scale: 1.31 + 0.54 * push,
      yaw: -13 + push * 6, pitch: 4 - swap * 18, roll: -1.4 + push * 1.4,
    })}><Ledger progress={ease({ time: t, start: 7.46, end: 8.29 })} /></div>}
    {t >= 10.86 && <>
      <Title time={t} start={11.48} end={14.95}>
        <span className="credit">You get back</span><br />
        <span className="num text-owed" style={{ opacity: ease({ time: t, start: 12.18, end: 12.83 }) }}>$56.00</span>
      </Title>
      <div className="plane balances" style={style}><Balances /></div>
    </>}
  </>
}

function Answer({ time: t }: { time: number }) {
  const enter = ease({ time: t, start: -0.78, end: 0.24 })
  const slide = ease({ time: t, start: 2.04, end: 3.11 })
  const out = ease({ time: t, start: 4.97, end: 5.5 })
  return <div style={{ opacity: 1 - out, transform: `translateY(${-400 * out}px)` }}>
    <Agent time={t} followUp pose={{
      x: 960 - 473 * slide, y: 540 + 1070 * (1 - enter),
      scale: 2.34 - 0.84 * slide, yaw: 9 * slide, pitch: 13 * (1 - enter) + 2, roll: slide * 0.8,
    }} />
    <div className="plane payments" style={plane({
      x: 1443 + 1110 * (1 - slide), y: 540, scale: 1.86,
      yaw: -9 + 5 * ease({ time: t, start: 2.79, end: 4.27 }), pitch: 2, roll: -0.8,
    })}>
      <Payments />
    </div>
  </div>
}

export function Film({ time }: { time: number }) {
  return <div className="film">
    <div className="light" style={{ transform: `translateX(${-1.7 * time}%)` }} />
    {time >= 6.68 && time < 8.12 && <Transfer time={time} />}
    {time < 9.16 && <Opening time={time} />}
    {time >= 5.77 && time < 15.4 && <Books time={time} />}
    {time >= 14.32 && time < 20.9 && <Answer time={time - 15.1} />}
    {time >= 20.54 && time < 26.6 && <Setup time={time - 20.54} />}
    {time >= 26.55 && <End time={time - 26.55} />}
  </div>
}
