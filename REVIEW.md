# Review instructions

For any reviewer (Claude, Gemini, Codex). Read [AGENTS.md](AGENTS.md) and [docs/BUILDING.md](docs/BUILDING.md) for full repo rules; do not restate them here.

## What failure means here (always must-fix)

- Ledger or balance drift: float arithmetic for money, writes that bypass `runWrite` / `idempotencyKey` / `expectedRevision`, missing activity rows in the same transaction, direct writes to `balance_totals`, or weakening database triggers or `CHECK` constraints.
- Access or privacy leaks: missing server-side membership checks (`requireMember`, `memberCte`, `myMemberships`), bypassing `agentsplit_group_id` resolution, or committing personal details, real user data, or private infrastructure context into this public repository.
- Boundary violations: importing `effect` at runtime in `src/client/`, calling `invalidateQueries` or `removeQueries` outside `queries/keys.ts`, reverse server layer imports, or calling Better Auth on the RPC path.

## Rules

- Cite `file:line` and give a concrete failing scenario for every behavioral finding.
- If a bug repeats as a pattern, name the pattern so every site gets fixed.
- Skip what CI (`.github/workflows/ci.yml`) already enforces: Bun version pin, production build, client bundle budget and Effect-free client check, `bun run check-types`, Drizzle and Better Auth schema drift, unit/DB tests, E2E suite, lockfiles, and generated files (`routeTree.gen.ts`).
- Report every change to model-facing text (instructions, MCP server instructions, MCP tool schemas and descriptions) with its byte and line size delta.
- Style and naming are nits. Report at most five nits.

## Output format

- Verdict: `SHIP` or `HOLD`.
- List must-fix items first, then non-blocking nits (at most five), then model-facing text deltas (or `none`).
