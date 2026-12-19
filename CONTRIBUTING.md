# Contributing to AgentSplit

Read [docs/BUILDING.md](docs/BUILDING.md) before changing code. It covers the dev shell, local database, dev server, architecture, and rules. Read [REVIEW.md](REVIEW.md) for the checks that block a merge.

## Before opening a pull request

Run every command inside the flake dev shell (`nix develop` or `direnv exec .`), after `bun install --frozen-lockfile` and with PostgreSQL running (`db-start`, see "Run locally" in [README.md](README.md)):

```sh
bun run build
bun scripts/check-bundle.ts
bun run check-types
bun scripts/build-ios.ts --check
bun run test
./scripts/e2e.sh
```

[CI](.github/workflows/ci.yml) runs these checks plus schema and Bun version verification on every pull request.

## Guidelines

- Keep each pull request focused on one change and explain what changed and why.
- Use synthetic data only (`scripts/seed-synthetic.ts` or `test/kit/`).
- Never commit secrets, personal details, or real user data. Everything in this repository is public.
- Report security issues privately as described in [SECURITY.md](SECURITY.md).
