// The iPhone app's asset catalog is compiled on a Mac (ios/release/compile-assets), and the Linux
// build copies the result. A catalog changed after that compile would leave its new images out of the
// app without an error, so compile-assets records the digest of the catalog it compiled, and
// scripts/ios-package.ts and the tests compare it with the catalog in the tree, and look for each
// image set in the compiled Assets.car.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Where compile-assets writes the digest of the catalog that it compiled, beside the compiled files. */
export const COMPILED_DIGEST = 'ios/release/Assets/catalog.sha256'
const COMPILED_CATALOG = 'ios/release/Assets/Assets.car'
const CATALOG = 'ios/AgentSplit/Assets.xcassets'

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

/** The names of the image and icon sets of the catalog under `root`, such as Google and AppIcon. */
export function catalogSets(root: string): string[] {
  return readdirSync(join(root, CATALOG))
    .filter((name) => /\.(imageset|appiconset)$/.test(name))
    .map((name) => name.replace(/\.\w+$/, ''))
}

/**
 * Null when the compiled catalog comes from the catalog in the tree and holds each of its sets, or
 * else what to do. Input: the repository root, or a copy of its ios/ folder from git archive.
 */
export function compiledCatalogProblem(root: string): string | null {
  const recompile = 'Run ios/release/compile-assets on a Mac and commit ios/release/Assets.'
  let digest = ''
  let compiled = Buffer.alloc(0)
  try {
    digest = readFileSync(join(root, COMPILED_DIGEST), 'utf8').trim()
    compiled = readFileSync(join(root, COMPILED_CATALOG))
  } catch {
    return `${COMPILED_CATALOG} or ${COMPILED_DIGEST} is missing. ${recompile}`
  }
  if (digest !== catalogDigest(root)) return `${CATALOG} changed after its last compile, so a Linux build would leave the change out. ${recompile}`
  const missing = catalogSets(root).filter((name) => !compiled.includes(Buffer.from(name)))
  if (missing.length > 0) return `${COMPILED_CATALOG} lacks ${missing.join(', ')}, so the app would draw nothing for them. ${recompile}`
  return null
}
