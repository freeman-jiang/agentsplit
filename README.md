# AgentSplit

Split expenses using your agent. Free and open source.

Use the hosted app at [agentsplit.net](https://agentsplit.net) with Google or Apple sign-in, or connect an MCP client to `https://agentsplit.net/api/mcp`.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/agent-demo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/agent-demo-light.png">
    <img alt="An agent adding a shared dinner expense and checking monthly grocery spending in AgentSplit over MCP" src="docs/agent-demo-light.png" width="460">
  </picture>
</p>

AgentSplit is a private expense ledger (forked from [Spliit](https://github.com/spliit-app/spliit)) with multi-currency balances, flexible splits, multiple payers, recurring expenses, receipts, spending stats, append-only activity history, and CSV or JSON exports. Every MCP tool enforces the same rules and group permissions as the web and iPhone apps.

## Use AgentSplit

1. Open [agentsplit.net](https://agentsplit.net) and sign in with Google or Apple.
2. Create a private group or split a one-off expense.
3. Connect an agent over MCP (`https://agentsplit.net/api/mcp`):

- **Claude Code:**

  ```sh
  claude mcp add --transport http agentsplit https://agentsplit.net/api/mcp
  ```

  In Claude Code, run `/mcp`, select `agentsplit`, and approve access. Clear **Allow changes** for read-only access.
- **Claude:** on the web or desktop, open **Plugins → Add → Add custom connector** with `https://agentsplit.net/api/mcp` and OAuth. Connectors added there also appear in the Claude mobile app.
- **ChatGPT:** on the web (Plus or higher), open **Plugins → + / Add → Add custom MCP server** with `https://agentsplit.net/api/mcp`, OAuth, and `offline_access` in **Base scopes**.

For Codex, API keys, and full client instructions, open [agentsplit.net/agents](https://agentsplit.net/agents) after sign-in or read [MCP.md](MCP.md).

## Run locally

Requires Linux (`x86_64` or `aarch64`) with [Nix](https://nixos.org/download/) and flakes enabled. The flake dev shell provides Bun, Node.js, PostgreSQL 18, Chromium, and Garage.

```sh
nix develop                     # or use direnv: direnv allow
bun install --frozen-lockfile
db-start                        # starts PostgreSQL 18 on 127.0.0.1:5437 (data in .pg/)
bun run build                   # builds client and server, generates route tree
bun run check-types
bun run test
./scripts/e2e.sh
db-stop
```

See [docs/BUILDING.md](docs/BUILDING.md) for the dev server, synthetic sign-in, migrations, architecture, and checks.

## Documentation

- [MCP.md](MCP.md): MCP endpoint, authentication, tools, limits, and error codes.
- [AUTH.md](AUTH.md): Google and Apple sign-in, sessions, API keys, and OAuth.
- [PRIVACY.md](PRIVACY.md): data stored, retention, and account deletion.
- [DEPLOYMENT.md](DEPLOYMENT.md): NixOS host setup, deploys, and backups.
- [ios/README.md](ios/README.md): SwiftUI iPhone app, build, and tests.
- [docs/BUILDING.md](docs/BUILDING.md): architecture, stack, commands, and coding rules.
- [docs/CAPACITY.md](docs/CAPACITY.md): single-VM capacity benchmarks.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/BUILDING.md](docs/BUILDING.md) before opening a pull request.

## Security

Report a vulnerability privately through [GitHub Private Vulnerability Reporting](https://github.com/freeman-jiang/agentsplit/security/advisories/new) or as described in [SECURITY.md](SECURITY.md). Do not open a public issue.

## License

MIT — see [LICENSE](LICENSE). Attribution and license terms from [Spliit](https://github.com/spliit-app/spliit) are kept.
