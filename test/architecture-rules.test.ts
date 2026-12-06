// Architectural rules from docs/BUILDING.md that a static check can enforce
// directly: server layer direction, MCP tool isolation, client query
// invalidation chokepoint, no window.confirm, no direct balance_totals writes,
// no Better Auth on the RPC path, and no explicit `any` in src/.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const SRC = join(ROOT, 'src')

const SERVER_LAYER_RANK: Record<string, number> = {
  main: 0,
  handlers: 1,
  mcp: 1,
  service: 2,
  auth: 3,
  core: 4,
}

const MCP_TOOL_HELPERS = new Set(['index.ts', 'inputs.ts', 'instructions.ts', 'registry.ts', 'wire.ts'])

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const EXPLICIT_ANY_RE = /(?::\s*any\b|\bas\s+any\b|<any>)/
const BALANCE_TOTALS_WRITE_RE =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:public\.)?"?balance_totals"?\b|\.(?:insert|update|delete)\s*\(\s*balanceTotals\b/i
const MCP_TOOL_SQL_RE = /\b(?:drizzle-orm|db\/schema)\b|\bsql\s*`/
const BETTER_AUTH_RE = /['"](?:better-auth|@better-auth\/)|\/auth\/(?:better-auth|auth)(?:['"]|$)/

/** Return every .ts and .tsx file under dir, sorted by relative path. */
function walkTs(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      files.push(...walkTs(full))
    } else if ((entry.endsWith('.ts') || entry.endsWith('.tsx')) && !entry.endsWith('.d.ts') && !entry.endsWith('.gen.ts')) {
      files.push(full)
    }
  }
  return files
}

/** Return source with comments and string/template contents blanked so code regexes ignore prose. */
function stripCommentsAndStrings(source: string): string {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' '
        i += 1
      }
      continue
    }
    if (ch === '/' && next === '*') {
      out += '  '
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' '
        i += 1
      }
      if (i < source.length) {
        out += '  '
        i += 2
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += quote
      i += 1
      while (i < source.length) {
        const c = source[i]
        if (c === '\\') {
          out += '  '
          i += 2
          continue
        }
        if (c === quote) {
          out += quote
          i += 1
          break
        }
        out += c === '\n' ? '\n' : ' '
        i += 1
      }
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** Strip comments only (keeps string literals for import/SQL checks). */
function stripComments(source: string): string {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i += 1
      while (i < source.length) {
        const c = source[i]
        out += c
        i += 1
        if (c === '\\' && i < source.length) {
          out += source[i]
          i += 1
          continue
        }
        if (c === quote) break
      }
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' '
        i += 1
      }
      continue
    }
    if (ch === '/' && next === '*') {
      out += '  '
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' '
        i += 1
      }
      if (i < source.length) {
        out += '  '
        i += 2
      }
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** Extract module specifiers imported or re-exported by a TypeScript file. */
function importSpecifiers(source: string): string[] {
  const code = stripComments(source)
  const specs: string[] = []
  for (const match of code.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2]
    if (spec) specs.push(spec)
  }
  return specs
}

/** Classify a repo-relative path under src/server/ into its architectural layer. */
function serverLayer(relPath: string): string | undefined {
  const normalized = relPath.replaceAll('\\', '/')
  if (!normalized.startsWith('src/server/')) return undefined
  const rest = normalized.slice('src/server/'.length)
  const parts = rest.split('/')
  if (parts.length === 1) return 'service'
  const folder = parts[0]
  return folder && folder in SERVER_LAYER_RANK ? folder : undefined
}

/** Resolve a local or ~/ import specifier from a repo-relative file path. */
function resolveServerTarget(data: { readonly fromRel: string; readonly specifier: string }): string | undefined {
  let candidate: string
  if (data.specifier.startsWith('~/')) {
    candidate = join('src', data.specifier.slice(2))
  } else if (data.specifier.startsWith('.')) {
    candidate = relative(ROOT, resolve(ROOT, dirname(data.fromRel), data.specifier))
  } else {
    return undefined
  }
  return candidate.replaceAll('\\', '/')
}

/** Return layer violations for one server file's imports. */
export function serverLayerErrors(data: { readonly relPath: string; readonly source: string }): string[] {
  const fromLayer = serverLayer(data.relPath)
  if (!fromLayer) return []
  const fromRank = SERVER_LAYER_RANK[fromLayer]!
  const errors: string[] = []
  for (const specifier of importSpecifiers(data.source)) {
    const target = resolveServerTarget({ fromRel: data.relPath, specifier })
    if (!target) continue
    const toLayer = serverLayer(target) ?? serverLayer(`${target}/index.ts`)
    if (!toLayer) continue
    const toRank = SERVER_LAYER_RANK[toLayer]!
    if (toRank < fromRank) {
      errors.push(`${data.relPath} (${fromLayer}) imports ${target} (${toLayer})`)
    } else if ((fromLayer === 'handlers' && toLayer === 'mcp') || (fromLayer === 'mcp' && toLayer === 'handlers')) {
      errors.push(`${data.relPath} (${fromLayer}) must not cross-import ${target} (${toLayer})`)
    }
  }
  return errors
}

/** Return violations of MCP tool isolation and no-SQL rules for one tool file. */
export function mcpToolErrors(data: { readonly fileName: string; readonly source: string }): string[] {
  const errors: string[] = []
  const code = stripComments(data.source)
  for (const specifier of importSpecifiers(data.source)) {
    if (specifier.startsWith('./')) {
      const targetName = specifier.slice(2).endsWith('.ts') ? specifier.slice(2) : `${specifier.slice(2)}.ts`
      if (!MCP_TOOL_HELPERS.has(targetName)) {
        errors.push(`src/server/mcp/tools/${data.fileName}: imports another tool file (${specifier})`)
      }
    }
  }
  if (MCP_TOOL_SQL_RE.test(code)) {
    errors.push(`src/server/mcp/tools/${data.fileName}: MCP tools must not import drizzle/schema or embed SQL`)
  }
  return errors
}

/** Return client-side violations (query invalidation outside keys.ts, or window.confirm). */
export function clientRuleErrors(data: { readonly relPath: string; readonly source: string }): string[] {
  const errors: string[] = []
  const code = stripCommentsAndStrings(data.source)
  const normalized = data.relPath.replaceAll('\\', '/')
  if (normalized !== 'src/client/queries/keys.ts' && /\.\s*(?:invalidateQueries|removeQueries)\s*\(/.test(code)) {
    errors.push(`${normalized}: call afterWrite/reloadEntry in src/client/queries/keys.ts instead of invalidateQueries/removeQueries`)
  }
  if (/\b(?:window|globalThis)\s*\.\s*confirm\s*\(/.test(code)) {
    errors.push(`${normalized}: use components/delete-dialog.tsx instead of window.confirm`)
  }
  return errors
}

/** Return direct write violations against balance_totals. */
export function balanceTotalsWriteErrors(data: { readonly relPath: string; readonly source: string }): string[] {
  const code = stripComments(data.source)
  return BALANCE_TOTALS_WRITE_RE.test(code)
    ? [`${data.relPath}: never write balance_totals directly; row triggers maintain it`]
    : []
}

/** Return Better Auth import violations on the RPC handler path. */
export function rpcBetterAuthErrors(data: { readonly relPath: string; readonly source: string }): string[] {
  const code = stripComments(data.source)
  return BETTER_AUTH_RE.test(code) ? [`${data.relPath}: do not import Better Auth on the RPC path`] : []
}

/** Return explicit `any` type annotations or casts in TypeScript code. */
export function explicitAnyErrors(data: { readonly relPath: string; readonly source: string }): string[] {
  const errors: string[] = []
  const code = stripCommentsAndStrings(data.source)
  for (const [index, line] of code.split('\n').entries()) {
    if (EXPLICIT_ANY_RE.test(line)) {
      errors.push(`${data.relPath}:${index + 1}: explicit any is forbidden`)
    }
  }
  return errors
}

describe('Architecture rules (docs/BUILDING.md)', () => {
  const serverFiles = walkTs(join(SRC, 'server'))
  const clientFiles = walkTs(join(SRC, 'client'))
  const allSrcFiles = walkTs(SRC)

  it('keeps src/server/ dependencies one-way: main -> handlers|mcp -> services -> auth -> core', () => {
    const errors = serverFiles.flatMap((file) =>
      serverLayerErrors({ relPath: relative(ROOT, file), source: readFileSync(file, 'utf8') }),
    )
    expect(errors).toEqual([])
  })

  it('keeps MCP tool files free of SQL and cross-tool imports', () => {
    const toolsDir = join(SRC, 'server', 'mcp', 'tools')
    const errors = readdirSync(toolsDir)
      .filter((name) => name.endsWith('.ts') && !MCP_TOOL_HELPERS.has(name))
      .sort()
      .flatMap((fileName) => mcpToolErrors({ fileName, source: readFileSync(join(toolsDir, fileName), 'utf8') }))
    expect(errors).toEqual([])
  })

  it('keeps query invalidation inside keys.ts and forbids window.confirm in src/client/', () => {
    const errors = clientFiles.flatMap((file) =>
      clientRuleErrors({ relPath: relative(ROOT, file), source: readFileSync(file, 'utf8') }),
    )
    expect(errors).toEqual([])
  })

  it('never writes balance_totals directly in src/', () => {
    const errors = allSrcFiles.flatMap((file) =>
      balanceTotalsWriteErrors({ relPath: relative(ROOT, file), source: readFileSync(file, 'utf8') }),
    )
    expect(errors).toEqual([])
  })

  it('does not import Better Auth on the RPC path', () => {
    const rpcTargets = [join(SRC, 'server', 'rpc.ts'), ...walkTs(join(SRC, 'server', 'handlers'))]
    const errors = rpcTargets.flatMap((file) =>
      rpcBetterAuthErrors({ relPath: relative(ROOT, file), source: readFileSync(file, 'utf8') }),
    )
    expect(errors).toEqual([])
  })

  it('forbids explicit `any` across src/', () => {
    const errors = allSrcFiles.flatMap((file) =>
      explicitAnyErrors({ relPath: relative(ROOT, file), source: readFileSync(file, 'utf8') }),
    )
    expect(errors).toEqual([])
  })
})

describe('Rule check self-tests (seeded violations)', () => {
  it('catches upward and cross-layer server imports', () => {
    expect(serverLayerErrors({ relPath: 'src/server/core/db.ts', source: "import { x } from '../auth/session'" })).toHaveLength(1)
    expect(serverLayerErrors({ relPath: 'src/server/ledger.ts', source: "import { x } from './handlers/groups'" })).toHaveLength(1)
    expect(serverLayerErrors({ relPath: 'src/server/handlers/groups.ts', source: "import { x } from '../mcp/server'" })).toHaveLength(1)
    expect(serverLayerErrors({ relPath: 'src/server/handlers/groups.ts', source: "import { x } from '../groups'" })).toEqual([])
  })

  it('catches MCP tool cross-imports and raw SQL', () => {
    expect(mcpToolErrors({ fileName: 'expenses.ts', source: "import { x } from './groups'\nconst q = sql`SELECT 1`" })).toHaveLength(2)
    expect(mcpToolErrors({ fileName: 'expenses.ts', source: "import { defineTool } from './registry'\nimport { x } from '../../expenses'" })).toEqual([])
  })

  it('catches client invalidation outside keys.ts and window.confirm', () => {
    expect(clientRuleErrors({ relPath: 'src/client/routes/index.tsx', source: 'qc.invalidateQueries()\nwindow.confirm("ok?")' })).toHaveLength(2)
    expect(clientRuleErrors({ relPath: 'src/client/queries/keys.ts', source: 'qc.invalidateQueries()' })).toEqual([])
  })

  it('catches direct writes to balance_totals', () => {
    expect(balanceTotalsWriteErrors({ relPath: 'src/server/balances.ts', source: 'sql`UPDATE balance_totals SET total = 0`' })).toHaveLength(1)
    expect(balanceTotalsWriteErrors({ relPath: 'src/server/balances.ts', source: 'db.insert(balanceTotals).values({})' })).toHaveLength(1)
    expect(balanceTotalsWriteErrors({ relPath: 'src/server/balances.ts', source: 'sql`SELECT * FROM balance_totals`' })).toEqual([])
  })

  it('catches Better Auth imports on the RPC path', () => {
    expect(rpcBetterAuthErrors({ relPath: 'src/server/rpc.ts', source: "import { betterAuth } from 'better-auth'" })).toHaveLength(1)
    expect(rpcBetterAuthErrors({ relPath: 'src/server/rpc.ts', source: "import { readSession } from './auth/session'" })).toEqual([])
  })

  it('catches explicit any while ignoring comments and strings', () => {
    expect(explicitAnyErrors({ relPath: 'src/a.ts', source: 'const x: any = 1\nconst y = z as any\n// const c: any = 2\nconst s = "x: any"' })).toHaveLength(2)
    expect(explicitAnyErrors({ relPath: 'src/a.ts', source: 'const x: unknown = 1' })).toEqual([])
  })
})
