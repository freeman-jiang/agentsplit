// Fails when the Bun of the dev shell (flake.nix) and @types/bun name different
// versions. CI runs the tests on the dev shell's Bun, and the production
// package (nix/package.nix) uses the same Bun (nix/bun.nix).
//   bun scripts/check-bun-version.ts
import { readFileSync } from 'node:fs'

// The one pair that may differ: @types/bun 1.5.0 is inside the 7-day wait of
// bunfig.toml until 2026-12-26. Until then the types can be wrong in places:
// they say that Bun.spawnSync().exitCode is never null, but it is after a signal.
// Delete this exception when @types/bun moves to 1.5.0.
const WAITING = { bun: '1.5.0', types: '1.4.4' }

const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as { devDependencies: Record<string, string> }
const types = packageJson.devDependencies['@types/bun'] ?? 'missing'
const waiting = Bun.version === WAITING.bun && types === WAITING.types

if (types !== Bun.version && !waiting) {
  console.error('Bun versions differ: move nix/bun.nix and @types/bun together.', { 'dev shell': Bun.version, '@types/bun': types })
  process.exit(1)
}
console.log(waiting ? `Bun ${Bun.version} in the dev shell; @types/bun ${types} until its 7-day wait ends` : `Bun ${Bun.version} in the dev shell and @types/bun`)
