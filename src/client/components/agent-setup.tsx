import { Fragment, type ReactNode } from 'react'
import { CopyButton } from '~/client/ui/copy-button'
import { DisclosureSummary } from '~/client/ui/disclosure'
import { MCP_PATH } from '~/shared/mcp'

// The OAuth setup steps for each client. The Agents page and the landing page
// show them, so a visitor sees the same steps as a signed-in person.

/** The MCP endpoint. The SPA is served only from BASE_URL, so the page's origin is the MCP origin. */
export const mcpEndpoint = () => new URL(MCP_PATH, window.location.origin).href

/** Claude Code's one-line install; it signs in with OAuth on the first /mcp. */
export const claudeCodeCommand = (endpoint: string) => `claude mcp add --transport http agentsplit ${endpoint}`

/** A value to copy, such as the server URL, in its own box. */
export function CopyValue(props: { label: string; value: string; copyTitle: string }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border bg-card p-4">
      <div className="min-w-0 flex-1">
        <p className="mb-1 text-xs text-muted-foreground">{props.label}</p>
        <code className="break-all text-sm">{props.value}</code>
      </div>
      <CopyButton text={props.value} title={props.copyTitle} />
    </div>
  )
}

/** The values to enter in a client's form, in the order the form asks for them. */
export function Fields(props: { rows: ReadonlyArray<readonly [label: string, value: ReactNode]> }) {
  return (
    <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-2xl border bg-card p-3">
      {props.rows.map(([label, value]) => (
        <Fragment key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="flex min-w-0 items-center gap-2">{value}</dd>
        </Fragment>
      ))}
    </dl>
  )
}

function EndpointValue(props: { endpoint: string }) {
  return (
    <>
      <code className="min-w-0 break-all">{props.endpoint}</code>
      <CopyButton text={props.endpoint} title="Copy MCP server URL" variant="outline" className="size-7 shrink-0" />
    </>
  )
}

function Guide(props: { title: string; children: ReactNode }) {
  return (
    <details className="py-1">
      <DisclosureSummary>{props.title}</DisclosureSummary>
      <div className="space-y-4 pt-2 pb-4 text-sm leading-relaxed">{props.children}</div>
    </details>
  )
}

export function ClaudeCodeGuide(props: { endpoint: string }) {
  const command = claudeCodeCommand(props.endpoint)
  return (
    <Guide title="Claude Code">
      <ol className="list-decimal space-y-3 ps-5">
        <li>
          Run this command:
          <div className="mt-2 flex items-center gap-2 rounded-2xl border bg-card p-3">
            <code className="min-w-0 flex-1 break-words">{command}</code>
            <CopyButton text={command} title="Copy Claude Code command" variant="outline" className="size-7 shrink-0" />
          </div>
        </li>
        <li>
          In Claude Code, run <code>/mcp</code>, select <strong>agentsplit</strong>, and authenticate.
        </li>
        <li>
          Sign in to AgentSplit and click <strong>Allow access</strong>. Uncheck <strong>Allow changes</strong> for read-only access.
        </li>
      </ol>
    </Guide>
  )
}

export function ChatGptGuide(props: { endpoint: string }) {
  return (
    <Guide title="ChatGPT">
      <p className="text-muted-foreground">Needs ChatGPT Plus or higher. Add it on the web.</p>
      <ol className="list-decimal space-y-3 ps-5">
        <li>
          On ChatGPT web, open{' '}
          <a href="https://chatgpt.com/plugins" className="underline">
            Plugins
          </a>
          . Choose <strong>+ / Add → Add custom MCP server</strong>.
        </li>
        <li>
          Fill in these fields:
          <Fields
            rows={[
              ['Name', 'AgentSplit'],
              ['Description', 'Shared expenses, payments and balances.'],
              ['Server URL', <EndpointValue endpoint={props.endpoint} />],
              ['Authentication', 'OAuth'],
            ]}
          />
        </li>
        <li>
          In <strong>Advanced OAuth settings</strong>, keep the detected <strong>CIMD</strong> registration method. Set <strong>Base scopes</strong> to{' '}
          <code>offline_access</code> to stay connected. Leave client ID, client secret and headers empty.
        </li>
        <li>
          Review the warning, confirm that you want to continue, then click <strong>Create as a plugin</strong>. When prompted, click{' '}
          <strong>Connect</strong> and <strong>Continue to AgentSplit</strong>.
        </li>
        <li>
          Sign in to AgentSplit. Review the permissions and click <strong>Allow access</strong>. Uncheck <strong>Allow changes</strong> if you only want
          the agent to read.
        </li>
        <li>
          Open AgentSplit in{' '}
          <a href="https://chatgpt.com/plugins?view=personal" className="underline">
            your personal plugins
          </a>{' '}
          and install it with <strong>+</strong> if needed. Start a new chat (select <strong>Work</strong> if shown), type{' '}
          <strong>@</strong>, select <strong>AgentSplit</strong>, and ask it to show your groups.
        </li>
      </ol>
      <a className="inline-block text-muted-foreground underline" href="https://developers.openai.com/plugins/quickstart">
        Official ChatGPT setup guide
      </a>
    </Guide>
  )
}

export function ClaudeGuide(props: { endpoint: string }) {
  // Claude's install link redirects to /plugins and opens Add custom connector with the URL and name filled in
  // (claude.com/docs/connectors/building/directory-vs-custom). The user still reviews and confirms.
  const claudeQuery = new URLSearchParams({ modal: 'add-custom-connector', connectorName: 'AgentSplit', connectorUrl: props.endpoint })
  const claudeInstall = `https://claude.ai/customize/connectors?${claudeQuery}`
  const claudeOrganizationInstall = `https://claude.ai/admin-settings/connectors?${claudeQuery}`
  return (
    <Guide title="Claude">
      <p className="text-muted-foreground">Add it on Claude web or desktop. It also appears in the Claude mobile app.</p>
      <ol className="list-decimal space-y-3 ps-5">
        <li>
          On Claude web, open{' '}
          <a href={claudeInstall} className="underline">
            Add custom connector
          </a>
          . The link fills in the URL and name. On Claude web or desktop, you can also open <strong>Plugins → Add → Add custom connector</strong>.
        </li>
        <li>
          Check or enter the server URL, then click <strong>Continue</strong>:
          <Fields rows={[['Server URL', <EndpointValue endpoint={props.endpoint} />]]} />
        </li>
        <li>
          Confirm the name and keep the detected settings, then click <strong>Add</strong>:
          <Fields
            rows={[
              ['Name', 'AgentSplit'],
              ['Sign-in method', 'OAuth (or Sign in now)'],
              ['OAuth client', 'Claude’s OAuth client (CIMD) (or Use Claude’s published identity)'],
            ]}
          />
          <p className="mt-2 text-muted-foreground">Leave client credentials and extra headers empty.</p>
        </li>
        <li>
          Click <strong>Connect</strong> if prompted. Sign in to AgentSplit, review the permissions, and click <strong>Allow access</strong>. Uncheck{' '}
          <strong>Allow changes</strong> for read-only access.
        </li>
        <li>
          In a chat, open <strong>+ → Connectors</strong> and enable <strong>AgentSplit</strong>. Ask it to show your groups.
        </li>
      </ol>
      <p className="text-muted-foreground">
        For Team or Enterprise, an owner first adds the connector in{' '}
        <a href={claudeOrganizationInstall} className="underline">
          Organization settings → Connectors
        </a>
        .
      </p>
      <a
        className="inline-block text-muted-foreground underline"
        href="https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp"
      >
        Official Claude setup guide
      </a>
    </Guide>
  )
}
