// The contract that a released iPhone build depends on, and the check that
// today's server keeps it (docs/CLIENT-COMPATIBILITY.md). A released build is
// frozen: its procedures, payloads, answers and errors stay in
// ios/contracts/<build>.json, in a small shape model of their JSON Schema.
// test/ios-compat.test.ts compares each frozen build with today's contract.
//   bun scripts/ios-compat.ts freeze <build number>   writes ios/contracts/<build number>.json
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentSplitApi } from '../src/shared/api'
import { BUILD_NUMBER, buildParts, compareBuilds, type Builds } from '../src/shared/clients'
import { discriminator, document, isNumber, isRecord, type Json, type Node } from './ios-schema'

/** The checks of a value that limit what a payload may hold, as JSON Schema names them. */
const LIMIT_KEYS = ['minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems'] as const
type LimitKey = (typeof LIMIT_KEYS)[number]
type Limits = { readonly [K in LimitKey]?: string | number }

type Field = { readonly shape: Shape; readonly required: boolean }
export type Shape = { readonly nullable?: true } & (
  | { readonly kind: 'any' }
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean'; readonly values?: readonly boolean[] }
  | { readonly kind: 'integer' | 'number'; readonly limits?: Limits }
  /** `values`: the closed list of a value list or a literal, in the schema's order. */
  | { readonly kind: 'string'; readonly values?: readonly string[]; readonly limits?: Limits }
  | { readonly kind: 'array'; readonly items: Shape; readonly limits?: Limits }
  | { readonly kind: 'record'; readonly values: Shape }
  | { readonly kind: 'object'; readonly fields: { readonly [key: string]: Field } }
  /** Objects told apart by the string literal of `key`, by that literal. */
  | { readonly kind: 'union'; readonly key: string; readonly branches: { readonly [tag: string]: Shape } }
)
export type Procedure = { readonly payload: Shape; readonly success: Shape; readonly error: Shape }
export type Contract = { readonly procedures: { readonly [tag: string]: Procedure } }

// ---------- the shape of a JSON Schema ----------

type Definitions = { readonly [name: string]: Node }

/** A node with its $ref resolved and the members of its allOf merged in: Effect writes a second check of a value there. */
function resolve(node: Node, definitions: Definitions): Node {
  const { $ref: ref, ...siblings } = node
  const definition = ref === undefined ? node : definitions[ref.replace(/^#\/\$defs\//, '')]
  if (!definition) throw new Error(`Unknown reference ${ref}`)
  // A keyword next to $ref adds to the definition, so it is kept.
  const target = ref === undefined ? node : ({ ...definition, ...siblings } as Node)
  const members = target['allOf']
  if (!Array.isArray(members)) return target
  const { allOf: _allOf, ...rest } = target
  return Object.assign({}, rest, ...(members as Node[])) as Node
}

function limitsOf(node: Node): Limits | undefined {
  const found = LIMIT_KEYS.flatMap((key) => {
    const value = node[key]
    return typeof value === 'string' || typeof value === 'number' ? [[key, value] as const] : []
  })
  return found.length ? Object.fromEntries(found) : undefined
}

const withLimits = <S extends object>(shape: S, limits: Limits | undefined): S => (limits ? { ...shape, limits } : shape)

/** Keywords that describe a value without limiting it. */
const ANNOTATION_KEYS = new Set(['title', 'description', 'examples', 'default', '$comment'])

const isRecordOf = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Effect writes an object without fields (Schema.Struct({})) as "anything but null". */
const isEmptyObject = (node: Node) => {
  const { not, ...rest } = node
  return isRecordOf(not) && Object.keys(not).length === 1 && not['type'] === 'null' && Object.keys(rest).every((k) => ANNOTATION_KEYS.has(k))
}

/** The shape of a JSON Schema node. It throws on a node that the Swift generator would not map either. */
export function shapeOf(input: Node, definitions: Definitions): Shape {
  const node = resolve(input, definitions)
  if (node.anyOf) {
    const branches = node.anyOf.map((b) => resolve(b, definitions))
    const nonNull = branches.filter((b) => b.type !== 'null')
    if (nonNull.length < branches.length) {
      if (nonNull.length === 0) return { kind: 'null' }
      const inner = nonNull.length === 1 ? nonNull[0]! : ({ anyOf: nonNull } as Node)
      return { ...shapeOf(inner, definitions), nullable: true }
    }
    if (isNumber({ ...node, anyOf: branches })) return withLimits({ kind: 'number' }, limitsOf(branches[0]!))
    if (branches.length === 1) return shapeOf(branches[0]!, definitions)
    const key = discriminator(branches)
    if (!key) throw new Error(`A union without a discriminator: ${JSON.stringify(node).slice(0, 200)}`)
    const tagged = branches.map((b): [string, Shape] => {
      const tag = String(b.properties?.[key]?.enum?.[0])
      const properties = Object.fromEntries(Object.entries(b.properties ?? {}).filter(([k]) => k !== key))
      return [tag, shapeOf({ ...b, properties, required: (b.required ?? []).filter((k) => k !== key) } as Node, definitions)]
    })
    return { kind: 'union', key, branches: Object.fromEntries(tagged) }
  }
  const limits = limitsOf(node)
  switch (node.type) {
    case undefined:
      // Only a node without any limiting keyword is any JSON value; anything else that this
      // reader does not know must fail here, or the check would skip it in silence.
      if (Object.keys(node).every((k) => ANNOTATION_KEYS.has(k))) return { kind: 'any' }
      if (isEmptyObject(node)) return { kind: 'object', fields: {} }
      // Effect writes Schema.Never, such as the errors of a procedure that declares none, as "not anything":
      // a union without kinds, so a first error is a new kind.
      if (isRecordOf(node['not']) && Object.keys(node['not']).length === 0 && Object.keys(node).every((k) => k === 'not' || ANNOTATION_KEYS.has(k)))
        return { kind: 'union', key: '_tag', branches: {} }
      break
    case 'null':
      return { kind: 'null' }
    case 'boolean':
      return node.enum ? { kind: 'boolean', values: node.enum.filter((v): v is boolean => typeof v === 'boolean') } : { kind: 'boolean' }
    case 'integer':
    case 'number':
      return withLimits({ kind: node.type }, limits)
    case 'string':
      return withLimits(node.enum ? { kind: 'string', values: node.enum.filter((v): v is string => typeof v === 'string') } : { kind: 'string' }, limits)
    case 'array':
      // A tuple (prefixItems) has no model here; reading it as an array of any value would skip its items.
      if (node['prefixItems'] !== undefined) break
      return withLimits({ kind: 'array', items: shapeOf(node.items ?? ({} as Node), definitions) }, limits)
    case 'object': {
      if (isRecord(node)) return { kind: 'record', values: shapeOf(node.additionalProperties as Node, definitions) }
      const required = new Set(node.required ?? [])
      const fields = Object.entries(node.properties ?? {}).map(([key, value]): [string, Field] => [key, { shape: shapeOf(value, definitions), required: required.has(key) }])
      return { kind: 'object', fields: Object.fromEntries(fields) }
    }
  }
  throw new Error(`Cannot read the schema ${JSON.stringify(node).slice(0, 200)}`)
}

const shapeOfSchema = (schema: Parameters<typeof document>[0]) => {
  const { schema: root, definitions } = document(schema)
  return shapeOf(root, definitions)
}

/** A procedure's errors as a union by `_tag`, also when it declares one error, so adding a second one is not a change of shape. */
function errorShape(shape: Shape): Shape {
  if (shape.kind !== 'object') return shape
  const { _tag: tag, ...fields } = shape.fields
  const value = tag?.shape.kind === 'string' ? tag.shape.values : undefined
  if (!value || value.length !== 1) return shape
  return { kind: 'union', key: '_tag', branches: { [value[0]!]: { kind: 'object', fields } } }
}

type Schemas = { readonly payloadSchema: Parameters<typeof document>[0]; readonly successSchema: Parameters<typeof document>[0]; readonly errorSchema: Parameters<typeof document>[0] }

/** The shapes of one procedure's schemas. */
export const procedureOf = (rpc: Schemas): Procedure => ({
  payload: shapeOfSchema(rpc.payloadSchema),
  success: shapeOfSchema(rpc.successSchema),
  error: errorShape(shapeOfSchema(rpc.errorSchema)),
})

/** Today's contract of the procedures in `tags`; a tag that the contract no longer has is left out, and breaks() reports it. */
export function currentContract(tags: Iterable<string>): Contract {
  const procedures = [...tags].sort().flatMap((tag): [string, Procedure][] => {
    const rpc = AgentSplitApi.requests.get(tag)
    return rpc ? [[tag, procedureOf(rpc)]] : []
  })
  return { procedures: Object.fromEntries(procedures) }
}

// ---------- what a build calls ----------

const swiftName = (tag: string) => tag.replace(/(^|[_.-])([a-z])/g, (_m, _s: string, c: string) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, '')

function swiftFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return entry.name === 'Generated' ? [] : swiftFiles(path)
    return entry.name.endsWith('.swift') ? [path] : []
  })
}

/**
 * The procedures that the app's own code calls (`Api.Rpc.<Name>`), found in its
 * Swift sources. Only these bind a released build; the web client ships with the server.
 */
export function calledProcedures(appFolder = 'ios/AgentSplit'): string[] {
  const called = new Set(swiftFiles(appFolder).flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/\bApi\.Rpc\.([A-Za-z0-9]+)\b/g)].map((m) => m[1])))
  return [...AgentSplitApi.requests.keys()].filter((tag) => called.has(swiftName(tag))).sort()
}

// ---------- the rules ----------

const describe = (shape: Shape) => `${shape.kind}${shape.nullable ? ' or null' : ''}`
const quoted = (values: readonly (string | boolean)[]) => values.map((v) => JSON.stringify(v)).join(', ')

/** The limits of `payload` that refuse a value that `old` accepted. */
function tightened(old: Limits | undefined, payload: Limits | undefined): string[] {
  const before = old ?? {}
  const after = payload ?? {}
  return LIMIT_KEYS.flatMap((key) => {
    const a = before[key]
    const b = after[key]
    if (b === undefined || a === b) return []
    if (a === undefined) return [`adds the limit ${key} ${b}`]
    const looser = key.startsWith('max') || key === 'maximum' || key === 'exclusiveMaximum' ? b > a : key.startsWith('min') || key === 'minimum' || key === 'exclusiveMinimum' ? b < a : false
    return looser ? [] : [`changes the limit ${key} from ${a} to ${b}`]
  })
}

/**
 * What a build sends: today's schema must accept every value that the frozen one did.
 * Effect ignores keys that a payload schema does not name, so a removed field would
 * drop what the build sends without an error; that is a break too.
 */
function payloadBreaks(old: Shape, now: Shape, path: string): string[] {
  if (now.kind === 'any') return []
  if (old.nullable && !now.nullable && now.kind !== 'null') return [`${path}: no longer accepts null`]
  if (old.kind === 'null') return now.kind === 'null' || now.nullable ? [] : [`${path}: no longer accepts null`]
  const widened = old.kind === 'integer' && now.kind === 'number'
  if (old.kind !== now.kind && !widened) return [`${path}: changes from ${describe(old)} to ${describe(now)}`]
  switch (old.kind) {
    case 'boolean':
    case 'string': {
      const values = (now as typeof old).values
      const limits = old.kind === 'string' ? tightened(old.limits, (now as typeof old).limits).map((t) => `${path}: ${t}`) : []
      if (!values) return limits
      if (!old.values) return [`${path}: now accepts only ${quoted(values)}`, ...limits]
      const gone = (old.values as readonly (string | boolean)[]).filter((v) => !(values as readonly (string | boolean)[]).includes(v))
      return [...(gone.length ? [`${path}: no longer accepts ${quoted(gone)}`] : []), ...limits]
    }
    case 'integer':
    case 'number':
      return tightened(old.limits, (now as typeof old).limits).map((t) => `${path}: ${t}`)
    case 'array': {
      const array = now as typeof old
      return [...tightened(old.limits, array.limits).map((t) => `${path}: ${t}`), ...payloadBreaks(old.items, array.items, `${path}[]`)]
    }
    case 'record':
      return payloadBreaks(old.values, (now as typeof old).values, `${path}{}`)
    case 'object': {
      const fields = (now as typeof old).fields
      const removed = Object.keys(old.fields).filter((k) => !fields[k]).map((k) => `${path}.${k}: removed, so the server would drop what this build sends`)
      const required = Object.entries(fields)
        .filter(([k, f]) => f.required && !old.fields[k]?.required)
        .map(([k]) => `${path}.${k}: ${old.fields[k] ? 'becomes required' : 'is a new required field'}, which this build does not send`)
      const changed = Object.entries(old.fields).flatMap(([k, f]) => (fields[k] ? payloadBreaks(f.shape, fields[k].shape, `${path}.${k}`) : []))
      return [...removed, ...required, ...changed]
    }
    case 'union': {
      const union = now as typeof old
      if (union.key !== old.key) return [`${path}: tells its kinds apart by ${union.key}, not ${old.key}`]
      return Object.entries(old.branches).flatMap(([tag, branch]) => {
        const next = union.branches[tag]
        return next ? payloadBreaks(branch, next, `${path}<${tag}>`) : [`${path}: no longer accepts the kind ${JSON.stringify(tag)}`]
      })
    }
  }
}

/**
 * What a build reads: the build's decoder must read every value that today's server
 * sends (scripts/ios-contract.ts). Unknown keys, unknown values of a value list and
 * unknown kinds of a union decode; a key that is optional or nullable in the build
 * decodes when it is missing. A changed literal, a new null, a missing required key
 * or a changed type fails the whole answer.
 */
function answerBreaks(old: Shape, now: Shape, path: string): string[] {
  if (old.kind === 'any') return []
  if (now.nullable && !old.nullable && old.kind !== 'null') return [`${path}: may now be null`]
  if (old.kind === 'null') return now.kind === 'null' ? [] : [`${path}: changes from null to ${describe(now)}`]
  const narrowed = old.kind === 'number' && now.kind === 'integer'
  if (old.kind !== now.kind && !narrowed) return [`${path}: changes from ${describe(old)} to ${describe(now)}`]
  switch (old.kind) {
    case 'boolean':
    case 'string': {
      // A value list is open in Swift (a RawRepresentable struct); a literal and a boolean list are not.
      // A removed value breaks an open list too: a rename is a removal and an addition, and the build no longer sees the value it knows.
      const closed = old.kind === 'boolean' || old.values?.length === 1
      const values = (now as typeof old).values as readonly (string | boolean)[] | undefined
      if (!old.values) return []
      const known = old.values as readonly (string | boolean)[]
      if (!values) return closed ? [`${path}: may now be any ${old.kind}, not only ${quoted(known)}`] : []
      const added = closed ? values.filter((v) => !known.includes(v)) : []
      const gone = known.filter((v) => !values.includes(v))
      return [
        ...(gone.length ? [`${path}: no longer sends ${quoted(gone)}, which this build reads`] : []),
        ...(added.length ? [`${path}: may now be ${quoted(added)}, which this build does not read`] : []),
      ]
    }
    case 'integer':
    case 'number':
      return []
    case 'array':
      return answerBreaks(old.items, (now as typeof old).items, `${path}[]`)
    case 'record':
      return answerBreaks(old.values, (now as typeof old).values, `${path}{}`)
    case 'object': {
      const fields = (now as typeof old).fields
      return Object.entries(old.fields).flatMap(([k, f]) => {
        const next = fields[k]
        // Swift decodes a missing key as nil when the property is optional or nullable.
        const mayMiss = !f.required || f.shape.nullable === true
        // A build reads a removed optional key as always missing: a rename would stop pagination or unlink a person in silence.
        if (!next) return [mayMiss ? `${path}.${k}: removed, and this build would read it as always missing` : `${path}.${k}: removed, and this build needs it`]
        if (!mayMiss && !next.required) return [`${path}.${k}: becomes optional, and this build needs it`]
        if (mayMiss && next.shape.nullable && !f.shape.nullable) return answerBreaks({ ...f.shape, nullable: true }, next.shape, `${path}.${k}`)
        return answerBreaks(f.shape, next.shape, `${path}.${k}`)
      })
    }
    case 'union': {
      const union = now as typeof old
      if (union.key !== old.key) return [`${path}: tells its kinds apart by ${union.key}, not ${old.key}`]
      // A kind that this build does not know decodes as unknown. A kind that the server no longer
      // sends, such as a renamed error, leaves the build's handling of it dead.
      return Object.entries(old.branches).flatMap(([tag, branch]) => {
        const next = union.branches[tag]
        return next ? answerBreaks(branch, next, `${path}<${tag}>`) : [`${path}: no longer sends the kind ${JSON.stringify(tag)}, which this build reads`]
      })
    }
  }
}

/** Every change in `now` that breaks a build frozen with `old`, as one line each. Empty when the build keeps working. */
export function breaks(old: Contract, now: Contract): string[] {
  return Object.entries(old.procedures).flatMap(([tag, procedure]) => {
    const current = now.procedures[tag]
    if (!current) return [`${tag}: removed, and this build calls it`]
    return [
      ...payloadBreaks(procedure.payload, current.payload, `${tag} payload`),
      ...answerBreaks(procedure.success, current.success, `${tag} answer`),
      ...answerBreaks(procedure.error, current.error, `${tag} error`),
    ]
  })
}

// ---------- frozen builds ----------

export const CONTRACTS_FOLDER = 'ios/contracts'

/** An https address with a host: the only App Store page that the app opens (PublishedBuilds in Client.swift). */
/** An https address with a host, in the form that Foundation's URL(string:) also reads (Client.swift): no spaces, a host right after the slashes. */
const isStorePage = (text: string | null) =>
  text !== null && /^https:\/\/[^/\s]+(\/\S*)?$/i.test(text) && URL.canParse(text) && new URL(text).hostname !== ''

/**
 * What is wrong with the supported builds (IOS_BUILDS), one line each: a bound that is not a
 * frozen build would send everyone to the update screen, and a gate without an App Store
 * page leaves the person with no way to update. Every frozen build stays checked, also one
 * below the minimum: a build from before the gate sends no headers, so the server cannot refuse it.
 */
export function buildsProblems(data: { builds: Builds; frozen: readonly string[] }): string[] {
  const { minimum, recommended, storeUrl } = data.builds
  const bounds = Object.entries({ minimum, recommended }).filter((e): e is [string, string] => e[1] !== null)
  return [
    ...bounds.filter(([, build]) => !data.frozen.includes(build)).map(([name, build]) => `${name} ${build} is not a frozen build in ${CONTRACTS_FOLDER}`),
    ...(minimum !== null && recommended !== null && compareBuilds(buildParts(recommended) ?? [], buildParts(minimum) ?? []) < 0 ? [`recommended ${recommended} is below minimum ${minimum}`] : []),
    ...(bounds.length && !isStorePage(storeUrl) ? [`storeUrl must be the https address of the App Store page while a build is gated, not ${String(storeUrl)}`] : []),
  ]
}

/**
 * Why `build` cannot ship, or null when it can (scripts/ios-release.ts). `committed` is its
 * frozen contract as the commit holds it (HEAD), or null; `current` is this checkout's contract.
 */
export function releaseProblem(data: { build: string; committed: string | null; current: string }): string | null {
  if (!BUILD_NUMBER.test(data.build)) return `${data.build} is not a build number, such as 1.261213.2200.`
  const frozen = join(CONTRACTS_FOLDER, `${data.build}.json`)
  const freeze = `bun scripts/ios-compat.ts freeze ${data.build}`
  if (data.committed === null) return `Build ${data.build} has no committed frozen contract. Run ${freeze}, then commit ${frozen}.`
  if (data.committed !== data.current) return `The committed ${frozen} is not the contract of this checkout. Release from the commit of the build, or run ${freeze} again and commit it.`
  return null
}

/** Each frozen build, by build number. */
export function frozenContracts(folder = CONTRACTS_FOLDER): { readonly build: string; readonly contract: Contract }[] {
  return readdirSync(folder)
    .filter((file) => file.endsWith('.json'))
    .map((file) => {
      const build = file.slice(0, -'.json'.length)
      if (!BUILD_NUMBER.test(build)) throw new Error(`${folder}/${file} is not named after a build number.`)
      return { build, contract: JSON.parse(readFileSync(join(folder, file), 'utf8')) as Contract }
    })
}

/** The file text of a frozen contract: sorted keys, so a freeze of the same contract gives the same file. */
export function contractText(contract: Contract): string {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted((value as Json)[k])]))
        : value
  return `${JSON.stringify(sorted(contract), null, 1)}\n`
}

if (import.meta.main) {
  const [command, build] = process.argv.slice(2)
  if (command !== 'freeze' || !build || !BUILD_NUMBER.test(build)) throw new Error('Usage: bun scripts/ios-compat.ts freeze <build number>')
  const file = join(CONTRACTS_FOLDER, `${build}.json`)
  writeFileSync(file, contractText(currentContract(calledProcedures())))
  console.log(`Froze the contract of build ${build} in ${file}`)
}
