// The iPhone app's asset catalog is compiled on a Mac (ios/release/compile-assets), and the Linux
// build copies the result. A catalog changed after that compile would leave its new images out of the
// app without an error, so compile-assets records the digest of the catalog it compiled, and
// scripts/ios-package.ts and the tests compare it with the catalog in the tree.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Where compile-assets writes the digest of the catalog that it compiled, beside the compiled files. */
export const COMPILED_DIGEST = 'ios/release/Assets/catalog.sha256'

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

/**
 * The digest of ios/AgentSplit/Assets.xcassets under `root`, as compile-assets computes it with
 * `find Assets.xcassets -type f ! -name '.*' | LC_ALL=C sort` and `shasum -a 256` from ios/AgentSplit:
 * the SHA-256 of one "<sha-256>  <path>" line for each file, in byte order of the paths.
 * Input: the repository root. Output: 64 hex digits.
 */
export function catalogDigest(root: string): string {
  const base = join(root, 'ios/AgentSplit')
  const files = readdirSync(join(base, 'Assets.xcassets'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
    .map((entry) => join(entry.parentPath, entry.name).slice(base.length + 1))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return sha256(files.map((file) => `${sha256(readFileSync(join(base, file)))}  ${file}\n`).join(''))
}

/**
 * Null when the compiled catalog comes from the catalog in the tree, or else what to do.
 * Input: the repository root.
 */
export function staleCatalogProblem(root: string): string | null {
  let compiled = ''
  try {
    compiled = readFileSync(join(root, COMPILED_DIGEST), 'utf8').trim()
  } catch {
    compiled = ''
  }
  if (compiled === catalogDigest(root)) return null
  return 'ios/AgentSplit/Assets.xcassets changed after its last compile, so a Linux build would leave the change out. Run ios/release/compile-assets on a Mac and commit ios/release/Assets.'
}
