# Reviewing AgentSplit

Read [AGENTS.md](AGENTS.md) and [Building AgentSplit](docs/BUILDING.md) before reviewing a change.

## What blocks a merge

- Money uses floating point, payers or shares do not sum to the signed total, or balances fail to net to zero per currency. Use integer minor units and exact decimal strings.
- RPC or MCP ledger writes bypass `runWrite`, or a retry applies a write twice. A create runs under an idempotency key: the caller's, or `requestKey` for an MCP call without one. Edits and deletes must check `expectedRevision` and reject stale writes with `Conflict`.
- A group or expense change commits without its activity row, application code writes `balance_totals` directly, or a migration weakens a trigger or constraint outside the exceptions in the building guide.
- A group read or write skips server-side membership or role checks. Use `requireMember`, `memberCte` or `myMemberships`. Resolve group references through `agentsplit_group_id`.
- Code, examples, commits or review comments expose secrets, personal details, real user data, private infrastructure or private conversations.
- The web client imports `effect` at runtime or calls `invalidateQueries` or `removeQueries` outside `queries/keys.ts`. Server imports must follow the documented layer order. RPC handlers must reuse the resolved session and avoid calling Better Auth.
- A change breaks a [supported iPhone build](docs/CLIENT-COMPATIBILITY.md) or gives MCP different access or ledger rules from RPC. Check authentication and wire formats as well as schemas.

## How to review

- Cite `file:line` and give a concrete failing scenario for each behavioral finding. Identify other sites with the same defect.
- Use [CI results](.github/workflows/ci.yml) for automated checks. Look for missing regression tests, especially for denied access, retries and concurrent edits.
- Report the change in bytes and lines for each instruction, MCP tool schema or tool description that a model receives.

## Verdict

Use `HOLD` for any blocker and `SHIP` otherwise. List blockers first, then at most five minor comments on style or naming, then the size changes or `none`.
