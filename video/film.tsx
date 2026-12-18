import type { ComponentProps, CSSProperties, ReactNode } from 'react'
import { AgentCard, TURNS } from '~/client/components/agent-demo'
import { ease, phase, rise, type Pose } from './motion'
import { End } from './setup'
import { Laptop, Phone } from './devices'
import { Dictation, orderSend, transcript } from './dictation'
import { Attachment, photoReady, photoSend, tray } from './receipt'
import { Dashboard, Ledger, Settlement, groupResult, payments, split } from './ledger'
import { breakdown, dinnerTitle, phrases } from './dinner'
import './film.css'

type Chat = ComponentProps<typeof AgentCard>['chat']
type Item = Chat['items'][number]

function Title({ time, start, end, children }: { time: number; start: number; end: number; children: ReactNode }) {
  const out = ease({ time, start: end - 0.48, end })
  const enter = rise({ time, start, duration: 0.75 })
  return <div className="title font-display" style={{
    opacity: enter.opacity * (1 - out),
    transform: `translate3d(${-135 * out}px, -50%, 0) ${enter.transform}`,
  }}>{children}</div>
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
    dinner: { ask: phrases.join(' ') },
    question, groups: { ...groups, result: groupResult }, balances,
    save: { ...save, args: `${dinnerTitle} · ${split.total} · BY_AMOUNT` },
  }
}

const { dinner, question, groups, save, balances } = script()
const receipt: Item[] = [
  { ...save, kind: 'tool', id: 4, done: true },
  { kind: 'answer', id: 5, text: `Added ${dinnerTitle} for ${split.total}.`, words: Infinity },
]
const turns = payments.map((payment, index) => {
  const send = 5.04 + index * 3.16
  return { payment, send, start: send - 1.09, recorded: send + 0.9, id: 6 + 4 * index }
})

function conversation({ time: t, followUp }: { time: number; followUp: boolean }): Chat {
  const turn = followUp ? question : dinner
  const send = followUp ? 1.48 : orderSend
  const elapsed = t - send
  const items: Item[] = followUp ? [...receipt] : []
  if (elapsed < 0) {
    if (!followUp) return { input: transcript(t), items }
    const typed = phase({ time: t, start: 0.18, end: 1.12 })
    return { input: turn.ask.slice(0, Math.ceil(typed * turn.ask.length)), items }
  }
  items.push({ kind: 'ask', id: 0, text: turn.ask })
  if (elapsed < 0.57) items.push({ kind: 'thinking', id: 1 })
  else if (followUp) {
    items.push({ ...balances, kind: 'tool', id: 2, result: split.result, done: elapsed >= 1.28 })
    if (elapsed >= 1.48) items.push({ kind: 'answer', id: 3, text: split.answer, words: Math.floor((elapsed - 1.48) * 10) })
    for (const { payment, send, start, recorded, id } of turns) {
      if (t < start) break
      const progress = phase({ time: t, start, end: send - 0.28 })
      if (t < send) return { input: payment.ask.slice(0, Math.ceil(progress * payment.ask.length)), items }
      items.push({ kind: 'ask', id, text: payment.ask })
      if (t < send + 0.38) items.push({ kind: 'thinking', id: id + 1 })
      else items.push({ kind: 'tool', id: id + 2, name: save.name, args: payment.args, result: save.result, done: t >= recorded })
      if (t >= recorded) items.push({ kind: 'answer', id: id + 3, text: payment.answer, words: Math.floor((t - recorded) * 12) })
    }
  } else {
    items.push({ kind: 'answer', id: 4, text: `Including tax and tip\n${breakdown}`, words: Infinity })
    if (elapsed >= 1.02) items.push({ ...groups, kind: 'tool', id: 2, done: elapsed >= 1.4 })
    if (elapsed >= 1.75) items.push({ ...save, kind: 'tool', id: 3, done: elapsed >= 2.75 })
  }
  return { input: '', items }
}

function Agent({ time: t, followUp = false, pose }: { time: number; followUp?: boolean; pose: Pose }) {
  const attached = !followUp && t >= photoReady && t < photoSend
  const send = followUp ? (turns.findLast(turn => t >= turn.start)?.send ?? 1.48) : t < photoSend + 0.11 ? photoSend : orderSend
  const press = phase({ time: t, start: send - 0.19, end: send + 0.11 })
  const elapsed = t - (followUp ? 1.48 : orderSend)
  const style = {
    '--tray': tray(t),
    '--breakdown': ease({ time: elapsed, start: 0.57, end: 0.87 }),
    '--press': 1 - 0.18 * Math.sin(Math.PI * press) ** 2,
    '--angle': `${t * 460}deg`,
    '--ask': ease({ time: elapsed, start: 0, end: 0.22 }),
    '--scroll': followUp ? ease({ time: elapsed, start: 0.31, end: 0.9 }) : 0,
    '--lookup': ease({ time: elapsed, start: followUp ? 0.57 : 1.02, end: followUp ? 0.83 : 1.25 }),
    '--save': ease({ time: elapsed, start: 1.75, end: 2 }),
    '--light': `${100 - 200 * phase({ time: elapsed, start: 0, end: 0.6 })}%`,
  }
  return <Phone pose={pose}><div className="agent" data-follow={followUp} data-attached={attached} style={style as CSSProperties}>
    <AgentCard chat={conversation({ time: t, followUp })} />
    {!followUp && <>
      <Attachment time={t} />
      <Dictation time={t} />
    </>}
  </div></Phone>
}

function Opening({ time: t, scene }: { time: number; scene: number }) {
  const reveal = ease({ time: t, start: -0.92, end: -0.25 })
  const tilt = ease({ time: scene, start: 3.27, end: 4.61 })
  const wide = ease({ time: scene, start: 5.77, end: 7.12 })
  const push = ease({ time: scene, start: 7.9, end: 9.15 })
  const enter = rise({ time: t, start: -0.34, duration: 0.75 })
  const fade = ease({ time: t, start: orderSend - 0.84, end: orderSend - 0.26 })
  return <>
    <div className="title intro font-display" style={{
      opacity: enter.opacity * (1 - fade),
      transform: `translate3d(0,-50%,0) ${enter.transform}`,
    }}>Your agent<br />handles expense<br />splitting.</div>
    <Title time={scene} start={2.69} end={6.13}>
      <span className="proportional">(including tax and tip,<br />proportionally)</span>
    </Title>
    <Agent time={t} pose={{
      x: 960 + 416 * reveal - 44 * tilt - wide * 1030 - push * 710,
      y: 540 - 7 * tilt + wide * 8,
      scale: 3.6 - 2.42 * reveal + 0.015 * tilt - wide * 0.12,
      yaw: -3 - 6 * reveal - 3 * tilt + wide * 21,
      pitch: 2 + 1 * tilt, roll: -2 + 1.1 * reveal + wide * 1.5,
    }} />
  </>
}

function Transfer({ time: t }: { time: number }) {
  const trace = ease({ time: t, start: 6.73, end: 7.76 })
  const opacity = ease({ time: t, start: 6.68, end: 7.04 }) - ease({ time: t, start: 7.79, end: 8.12 })
  const curve = 'M 494 680 C 624 680 552 422 787 422'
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
  return <>
    <Title time={t} start={8.65} end={11.56}>View<br />expenses<br />at a glance</Title>
    <Title time={t} start={11.48} end={14.95}>View<br />balances</Title>
    <Laptop dashboard={swap >= 0.5} pose={{
      x: 1262 + 1360 * (1 - wide) - 28 * push - 30 * leave,
      y: 528 - 1210 * leave, scale: 1.01 + 0.045 * push + 0.03 * draw,
      yaw: -10 + 4 * push + 6 * draw, pitch: 3 - 2 * draw - 13 * leave, roll: -0.6 * (1 - push),
    }}>
      {swap < 1 && <div className="ledger" style={{ transform: `translate3d(0,${-505 * swap}px,0)` }}>
        <Ledger progress={ease({ time: t, start: 7.46, end: 8.29 })} />
      </div>}
      {swap > 0 && <div className="dashboard" style={{ transform: `translate3d(0,${505 * (1 - swap)}px,0)` }}>
        <Dashboard />
      </div>}
    </Laptop>
  </>
}

function Answer({ time: t }: { time: number }) {
  const enter = ease({ time: t, start: -0.78, end: 0.24 })
  const slide = ease({ time: t, start: 2.04, end: 3.11 })
  const progress = turns.map(({ recorded }) => ease({ time: t, start: recorded, end: recorded + 0.84 }))
  const first = progress[0]!
  const second = progress[1]!
  const out = ease({ time: t, start: 10.98, end: 11.65 })
  return <div style={{ opacity: 1 - out }}>
    <div className="settle font-display" style={rise({ time: t, start: 0.02 })}>Settle up with your agent</div>
    <Agent time={t} followUp pose={{
      x: 960 - 653 * slide, y: 593 + 1070 * (1 - enter) - 400 * out,
      scale: 1.09 - 0.025 * slide, yaw: 7 * slide, pitch: 13 * (1 - enter) + 1, roll: slide * 0.8,
    }} />
    <Laptop pose={{
      x: 1226 + 1380 * (1 - slide), y: 584 - 400 * out, scale: 1.065,
      yaw: -7 + 5 * ease({ time: t, start: 2.79, end: 4.27 }), pitch: 2, roll: -0.45,
    }}>
      <div className="settlement"><Settlement first={first} second={second} /></div>
    </Laptop>
  </div>
}

export function Film({ time: clock }: { time: number }) {
  const rate = 1.08
  const opening = clock * rate - 1.92
  // Cue the remaining camera moves from the send, regardless of the length of the dictation.
  const time = opening - orderSend + 2.95
  return <div className="film">
    <div className="light" style={{ transform: `translateX(${-1.7 * clock}%)` }} />
    {time >= 6.68 && time < 8.12 && <Transfer time={time} />}
    {time < 9.16 && <Opening time={opening} scene={time} />}
    {time >= 5.77 && time < 15.4 && <Books time={time} />}
    {time >= 14.32 && time < 26.75 && <Answer time={time - 15.1} />}
    {time >= 26.55 && <End time={(time - 26.55) / rate} />}
  </div>
}
