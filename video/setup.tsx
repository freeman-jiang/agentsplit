import { claudeCodeCommand, CopyValue } from '~/client/components/agent-setup'
import { MCP_PATH } from '~/shared/mcp'
import { ease, plane } from './motion'

const host = 'agentsplit.net'
const endpoint = new URL(MCP_PATH, `https://${host}`).href

export function Setup({ time }: { time: number }) {
  const focus = ease({ time, start: 1.96, end: 2.6 })
  const out = ease({ time, start: 4.15, end: 4.65 })
  return <div className="layer setup" style={{ opacity: 1 - out }}>
    <div className="setup-heading">
      <div>Connect your agent.</div>
      <div className="clients">Claude Code　 ChatGPT　 Claude　 Codex</div>
    </div>
    <div className="setup-fields" style={plane({ x: 960, y: 576 - 39 * focus, scale: 2.16, yaw: 0, pitch: 0 })}>
      <CopyValue label="MCP server URL" value={endpoint} copyTitle="Copy MCP server URL" />
      <div style={{ opacity: ease({ time, start: 0.55, end: 0.9 }) }}>
        <CopyValue label="Claude Code" value={claudeCodeCommand(endpoint)} copyTitle="Copy Claude Code command" />
      </div>
    </div>
    <p className="consent" style={{ opacity: focus }}>Uncheck <strong>Allow changes</strong> for read-only access.</p>
  </div>
}

export function End({ time }: { time: number }) {
  const word = ease({ time, start: 0, end: 0.35 }) - ease({ time, start: 2.24, end: 2.57 })
  return <div className="end">
    <div style={{ opacity: word }}>
      <div className="font-display">AgentSplit</div>
      <p>Split expenses using your agent.</p>
    </div>
    <div style={{ opacity: ease({ time, start: 2.49, end: 2.83 }) }}>
      <span className="brand-mark" />
      <p>{host}</p>
    </div>
  </div>
}
