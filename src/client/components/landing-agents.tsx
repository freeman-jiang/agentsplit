import { Link } from '@tanstack/react-router'
import { ChatGptGuide, ClaudeCodeGuide, ClaudeGuide, CopyValue, mcpEndpoint } from '~/client/components/agent-setup'

/** The agent setup for visitors: the OAuth steps need no account first, because the client's sign-in makes one. */
export function LandingAgents() {
  const endpoint = mcpEndpoint()
  return (
    <section id="connect" aria-labelledby="connect-heading" className="border-t">
      <div className="mx-auto max-w-2xl px-4 py-16 sm:py-24">
        <div className="text-center">
          <h2 id="connect-heading" className="font-display text-3xl leading-tight text-balance sm:text-4xl">
            Connect your agent.
          </h2>
          <p className="mt-4 text-pretty text-muted-foreground sm:text-lg">
            Add AgentSplit to your client with this URL. The client asks you to sign in to AgentSplit and approve access.
          </p>
        </div>
        <div className="mt-10 space-y-6">
          <CopyValue label="MCP server URL" value={endpoint} copyTitle="Copy MCP server URL" />
          <div className="divide-y border-y">
            <ClaudeCodeGuide endpoint={endpoint} open />
            <ChatGptGuide endpoint={endpoint} />
            <ClaudeGuide endpoint={endpoint} />
          </div>
          <p className="text-sm text-muted-foreground">
            For API keys, Codex and other clients, see the{' '}
            <Link to="/agents" className="text-foreground underline underline-offset-4">
              full setup
            </Link>{' '}
            after you sign in.
          </p>
        </div>
      </div>
    </section>
  )
}
