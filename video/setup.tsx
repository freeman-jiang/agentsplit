import { ClaudeCodeGuide, CopyValue } from '~/client/components/agent-setup'
import { Brand } from '~/client/components/brand'
import { MCP_PATH } from '~/shared/mcp'
import { ease, plane, rise } from './motion'

const host = 'agentsplit.net'
const endpoint = new URL(MCP_PATH, `https://${host}`).href

export function Setup({ time: t }: { time: number }) {
  const enter = ease({ time: t, start: 0, end: 0.85 })
  const focus = ease({ time: t, start: 2.94, end: 3.95 })
  const exit = ease({ time: t, start: 5.44, end: 6.04 })
  const style = {
    ...plane({
      x: 960, y: 644 + 300 * (1 - enter) - 215 * focus - 120 * exit,
      scale: 1.76 + 0.24 * enter + 0.32 * focus,
      pitch: 16 * (1 - enter) - 5 * focus, yaw: 0,
    }),
    opacity: enter * (1 - exit),
    '--underline': ease({ time: t, start: 3.68, end: 4.32 }),
  }
  return <>
    <div className="setup-heading" style={{ opacity: 1 - focus, transform: `translateY(${-320 * focus}px)` }}>
      <div className="font-display" style={rise({ time: t, start: 0 })}>Connect your agent.</div>
      <div className="clients">
        {['Claude Code', 'ChatGPT', 'Claude', 'Codex'].map((name, i) =>
          <span key={name} style={rise({ time: t, start: 0.16 + i * 0.09 })}>{name}</span>)}
      </div>
    </div>
    <div className="setup" style={style}>
      <div style={{ opacity: 1 - focus }}>
        <CopyValue label="MCP server URL" value={endpoint} copyTitle="Copy MCP server URL" />
      </div>
      <div className="mt-4 rounded-2xl border bg-card px-5 pt-2">
        <ClaudeCodeGuide endpoint={endpoint} open />
      </div>
    </div>
  </>
}

export function End({ time: t }: { time: number }) {
  return <div className="end">
    <div style={rise({ time: t, start: 0, duration: 0.7 })}><Brand /></div>
    <p style={rise({ time: t, start: 0.26 })}>Split expenses using your agent.</p>
    <div style={rise({ time: t, start: 0.48 })}>{host}</div>
  </div>
}
