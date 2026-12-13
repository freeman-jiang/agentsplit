// Writes the Swift side of the RPC contract (src/shared/api) from the schemas'
// JSON Schema: one Codable type per exported shape, one RpcProcedure per
// procedure, and the declared errors. The iPhone app calls the same procedures
// as the web client, so a contract change reaches it through this file.
//
// An installed app may be older than the server. So the decoders accept what a
// newer server adds: unknown keys are ignored, and value lists (currencies,
// kinds, roles) decode as open string types, so a new value never breaks a read.
import { Schema } from 'effect'
import * as api from '../src/shared/api'
import { CurrencyCodeSchema } from '../src/shared/money'
import * as bridge from './ios-bridge'
import { LIMITS } from '../src/shared/limits'

type Json = { readonly [key: string]: JsonValue }
type JsonValue = string | number | boolean | null | Json | readonly JsonValue[]
type Node = Json & {
  readonly type?: string
  readonly enum?: readonly (string | boolean)[]
  readonly anyOf?: readonly Node[]
  readonly properties?: { readonly [key: string]: Node }
  readonly required?: readonly string[]
  readonly items?: Node
  readonly $ref?: string
  readonly additionalProperties?: boolean | Node
}

// Effect types the document as any JSON Schema; this generator reads only the subset that Node names,
// and typeOf throws on a typed node outside it (an untyped one becomes JSONValue), so the cast hides no case.
const document = (schema: Schema.Top) => Schema.toJsonSchemaDocument(schema) as unknown as { schema: Node; definitions: { readonly [name: string]: Node } }

/** The same JSON, whatever the key order. */
function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const object = value as Json
    return `{${Object.keys(object).sort().map((k) => `${JSON.stringify(k)}:${canonical(object[k] ?? null)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

const SWIFT_KEYWORDS = new Set(['default', 'in', 'is', 'operator', 'protocol', 'extension', 'self', 'Self', 'case', 'class', 'struct', 'enum', 'func', 'import', 'init', 'let', 'var', 'return', 'static', 'subscript', 'super', 'switch', 'where', 'while', 'for', 'if', 'else', 'repeat', 'do', 'try', 'throw', 'throws', 'as', 'any', 'some', 'nil', 'true', 'false', 'internal', 'private', 'public', 'fileprivate', 'open', 'deinit', 'guard', 'defer', 'break', 'continue', 'fallthrough', 'associatedtype', 'typealias', 'inout', 'rethrows', 'Type'])
const field = (name: string) => (SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name)
const upper = (name: string) => name.replace(/(^|[_.-])([a-z])/g, (_m, _s: string, c: string) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, '')
const caseName = (value: string) => {
  // An all-capitals word, such as a currency code, becomes all small letters: USD gives usd.
  const words = value.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => (/^[A-Z0-9]+$/.test(w) ? w.toLowerCase() : w))
  const name = words.map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() + w.slice(1) : w.charAt(0).toUpperCase() + w.slice(1))).join('')
  const safe = /^[0-9]/.test(name) ? `_${name}` : name
  return SWIFT_KEYWORDS.has(safe) ? `\`${safe}\`` : safe
}

/** A nullable number: JSON Schema writes Schema.Number as a number or the strings of the non-finite values. */
const isNumber = (node: Node) =>
  node.type === 'number' || node.type === 'integer' || (node.anyOf?.length === 2 && node.anyOf[0]?.type === 'number' && node.anyOf[1]?.type === 'string')

const stringEnum = (node: Node) => node.type === 'string' && node.enum !== undefined && node.enum.length > 1

/** The single-literal property that tells the branches of a union apart. */
function discriminator(branches: readonly Node[]): string | null {
  const [first] = branches
  if (!first?.properties) return null
  for (const key of Object.keys(first.properties)) {
    const values = branches.map((b) => b.properties?.[key]?.enum)
    if (values.every((v) => v?.length === 1 && typeof v[0] === 'string') && new Set(values.map((v) => v?.[0])).size === branches.length) return key
  }
  return null
}

// ---------- names ----------

/** A record: an object of any keys, each with the same value schema. */
const isRecord = (node: Node) => node.type === 'object' && Object.keys(node.properties ?? {}).length === 0 && typeof node.additionalProperties === 'object'
const isShape = (node: Node) => (node.type === 'object' && !isRecord(node)) || stringEnum(node) || (node.anyOf !== undefined && discriminator(node.anyOf) !== null)

/** Exported shapes keep their names, in the namespace of their module; a value list drops the `Schema` suffix. */
const named = new Map<string, string>()
const exported: [string, string, unknown][] = [
  ...Object.entries(api).map(([name, value]): [string, string, unknown] => ['Api', name, value]),
  ['Api', 'CurrencyCodeSchema', CurrencyCodeSchema],
  ...Object.entries(bridge).map(([name, value]): [string, string, unknown] => ['Bridge', name, value]),
]
for (const [space, name, value] of exported) {
  if (!Schema.isSchema(value) || /^[a-z]/.test(name)) continue
  const { schema } = document(value)
  if (!isShape(schema)) continue
  const key = canonical(schema)
  if (!named.has(key)) named.set(key, `${space}.${name.replace(/Schema$/, '')}`)
}

// ---------- Swift ----------

type Declaration = { readonly name: string; readonly body: string[] }
const topLevel = new Map<string, Declaration>()
const topNames = new Set([...named.values()].map((n) => n.split('.')[1]))

const indent = (lines: readonly string[], depth = 1) => lines.map((l) => (l ? '    '.repeat(depth) + l : l))

/** Declares the type of `node` (when it needs one) and returns its Swift name. `scope` holds the declarations nested in the parent. */
function typeOf(node: Node, data: { hint: string; path: string; scope: string[]; nested: Set<string> }): string {
  if (node.anyOf) {
    const nonNull = node.anyOf.filter((b) => b.type !== 'null')
    if (nonNull.length < node.anyOf.length) {
      const inner = nonNull.length === 1 ? nonNull[0]! : ({ anyOf: nonNull } as Node)
      return `${typeOf(inner, data)}?`
    }
    if (isNumber(node)) return 'Double'
  }
  if (node.type === 'string' && node.enum?.length === 1) return 'String'
  if (node.type === 'boolean') return 'Bool'
  if (node.type === 'integer') return 'Int'
  if (isNumber(node)) return 'Double'
  if (node.type === 'array') return `[${typeOf(node.items ?? ({} as Node), { ...data, hint: singular(data.hint) })}]`
  if (node.type === 'null') return 'Api.Nothing'
  if (isRecord(node)) return `[String: ${typeOf(node.additionalProperties as Node, { ...data, hint: `${data.hint}Value` })}]`
  if (node.type === undefined && node.anyOf === undefined && node.enum === undefined) return 'Api.JSONValue'
  const shape = isShape(node)
  if (node.type === 'string' && !shape) return 'String'
  if (!shape) throw new Error(`Cannot map ${data.path}: ${JSON.stringify(node).slice(0, 200)}`)
  const qualified = named.get(canonical(node))
  if (qualified) {
    if (!topLevel.has(qualified)) {
      const name = qualified.split('.')[1]!
      topLevel.set(qualified, { name, body: [] })
      topLevel.set(qualified, { name, body: declare({ node, name, path: qualified }) })
    }
    return qualified
  }
  let local = upper(data.hint)
  if (topNames.has(local) || data.nested.has(local)) local = `${local}Item`
  while (data.nested.has(local)) local = `${local}_`
  data.nested.add(local)
  const path = `${data.path}.${local}`
  data.scope.push('', ...declare({ node, name: local, path }))
  return path
}

const singular = (name: string) => (name.endsWith('ies') ? `${name.slice(0, -3)}y` : name.endsWith('ses') ? name.slice(0, -2) : name.endsWith('s') && !name.endsWith('ss') ? name.slice(0, -1) : `${name}Item`)

/** The Swift declaration of an object, a value list or a union. `path` is its qualified name below Api. */
function declare(data: { node: Node; name: string; path: string }): string[] {
  const { node, name, path } = data
  if (stringEnum(node)) {
    const values = (node.enum ?? []).filter((v): v is string => typeof v === 'string')
    return [
      `struct ${name}: RawRepresentable, Codable, Hashable, Sendable {`,
      '    let rawValue: String',
      '    init(rawValue: String) { self.rawValue = rawValue }',
      '    init(from decoder: any Decoder) throws {',
      '        rawValue = try decoder.singleValueContainer().decode(String.self)',
      '        if !Self.known.contains(self) { (decoder.userInfo[OpenValues.key] as? OpenValues)?.saw(Self.self, rawValue) }',
      '    }',
      ...values.map((v) => `    static let ${caseName(v)} = ${name}(rawValue: ${JSON.stringify(v)})`),
      `    /** The values this version knows. A newer server may send others. */`,
      `    static let known: [${name}] = [${values.map(caseName).map((c) => `.${c}`).join(', ')}]`,
      '}',
    ]
  }
  if (node.anyOf) {
    const key = discriminator(node.anyOf)!
    const nested: string[] = []
    const names = new Set<string>()
    const cases = node.anyOf.map((branch) => {
      const value = String(branch.properties?.[key]?.enum?.[0])
      const properties = Object.fromEntries(Object.entries(branch.properties ?? {}).filter(([k]) => k !== key))
      const local = upper(value)
      names.add(local)
      nested.push('', ...declare({ node: { ...branch, properties, required: (branch.required ?? []).filter((k) => k !== key) } as Node, name: local, path: `${path}.${local}` }))
      return { value, local, label: caseName(value) }
    })
    return [
      `enum ${name}: Codable, Hashable, Sendable {`,
      ...cases.map((c) => `    case ${c.label}(${path}.${c.local})`),
      '    /** A kind this version does not know, from a newer server. */',
      '    case unknown(String)',
      `    private enum Discriminator: String, CodingKey { case ${field(key)} = ${JSON.stringify(key)} }`,
      '    init(from decoder: any Decoder) throws {',
      `        let kind = try decoder.container(keyedBy: Discriminator.self).decode(String.self, forKey: .${field(key)})`,
      '        switch kind {',
      ...cases.map((c) => `        case ${JSON.stringify(c.value)}: self = .${c.label}(try ${path}.${c.local}(from: decoder))`),
      '        default: self = .unknown(kind)',
      '        }',
      '    }',
      '    func encode(to encoder: any Encoder) throws {',
      '        var container = encoder.container(keyedBy: Discriminator.self)',
      '        switch self {',
      ...cases.map((c) => `        case .${c.label}(let value): try container.encode(${JSON.stringify(c.value)}, forKey: .${field(key)}); try value.encode(to: encoder)`),
      `        case .unknown(let kind): try container.encode(kind, forKey: .${field(key)})`,
      '        }',
      '    }',
      ...indent(nested),
      '}',
    ]
  }
  const properties = Object.entries(node.properties ?? {})
  const required = new Set(node.required ?? [])
  const scope: string[] = []
  const nested = new Set<string>()
  const members = properties.map(([key, value]) => {
    const swift = typeOf(value, { hint: key, path, scope, nested })
    const optional = !required.has(key)
    const type = optional && !swift.endsWith('?') ? `${swift}?` : swift
    return { key, type, optional, nullable: type.endsWith('?') }
  })
  const identifiable = members.some((m) => m.key === 'id' && m.type === 'String')
  const conformances = ['Codable', 'Hashable', 'Sendable', ...(identifiable ? ['Identifiable'] : [])].join(', ')
  return [
    `struct ${name}: ${conformances} {`,
    ...members.map((m) => `    var ${field(m.key)}: ${m.type}${m.nullable ? ' = nil' : ''}`),
    ...(members.length
      ? [
          `    private enum CodingKeys: String, CodingKey { ${members.map((m) => `case ${field(m.key)} = ${JSON.stringify(m.key)}`).join('; ')} }`,
          // A required key is always sent, null included; an optional key only when set.
          '    func encode(to encoder: any Encoder) throws {',
          '        var container = encoder.container(keyedBy: CodingKeys.self)',
          ...members.map((m) => `        try container.${m.optional ? 'encodeIfPresent' : 'encode'}(${field(m.key)}, forKey: .${field(m.key)})`),
          '    }',
        ]
      : []),
    ...indent(scope),
    '}',
  ]
}

// ---------- procedures and bridge calls ----------

/** The members of one procedure or bridge call: its tag, and its argument and answer types. */
function member(data: { name: string; tag: string; protocol: string; path: string; argument: Node; answer: Node; names: readonly [string, string] }) {
  const lines: string[] = []
  const nested = new Set<string>()
  const [argumentName, answerName] = data.names
  const argument = data.argument.type === 'null' ? 'Api.NoPayload' : typeOf(data.argument, { hint: argumentName, path: data.path, scope: lines, nested })
  const answer = typeOf(data.answer, { hint: answerName, path: data.path, scope: lines, nested })
  return [
    '',
    `enum ${data.name}: ${data.protocol} {`,
    `    static let tag = ${JSON.stringify(data.tag)}`,
    ...(argument === `${data.path}.${argumentName}` ? [] : [`    typealias ${argumentName} = ${argument}`]),
    ...(answer === `${data.path}.${answerName}` ? [] : [`    typealias ${answerName} = ${answer}`]),
    ...indent(lines),
    '}',
  ]
}

const procedures: string[] = []
const errors = new Map<string, Node>()
for (const rpc of api.AgentSplitApi.requests.values()) {
  const name = upper(rpc._tag)
  const failure = document(rpc.errorSchema)
  for (const [key, value] of Object.entries(failure.definitions)) errors.set(key.replace(/Encoded$/, ''), value)
  procedures.push(
    ...member({ name, tag: rpc._tag, protocol: 'RpcProcedure', path: `Api.Rpc.${name}`, argument: document(rpc.payloadSchema).schema, answer: document(rpc.successSchema).schema, names: ['Payload', 'Success'] }),
  )
}

const bridgeCalls: string[] = []
for (const [tag, { input, output }] of Object.entries(bridge.BRIDGE)) {
  const name = upper(tag)
  bridgeCalls.push(...member({ name, tag, protocol: 'BridgeCall', path: `Bridge.Calls.${name}`, argument: document(input).schema, answer: document(output).schema, names: ['Input', 'Output'] }))
}

const errorUnion: Node = {
  anyOf: [...errors.entries()].map(([tag, node]) => ({ ...node, properties: { ...node.properties, _tag: { type: 'string', enum: [tag] } } }) as Node),
}
const errorLines = declare({ node: errorUnion, name: 'DeclaredError', path: 'Api.DeclaredError' })

const declarations = (space: string) =>
  [...topLevel.entries()]
    .filter(([qualified]) => qualified.startsWith(`${space}.`))
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([, d]) => indent(['', ...d.body]))

const swift = [
  '// Generated by scripts/build-ios.ts from src/shared/api and scripts/ios-bridge.ts. Do not edit.',
  '// Run `bun scripts/build-ios.ts` after a contract change.',
  'import Foundation',
  '',
  '/** One procedure of the RPC contract: its tag, what it takes and what it answers. */',
  'protocol RpcProcedure {',
  '    associatedtype Payload: Encodable & Sendable',
  '    associatedtype Success: Decodable & Sendable',
  '    static var tag: String { get }',
  '}',
  '',
  '/**',
  ' * The values of open value lists that this contract does not list, met while',
  ' * decoding one answer. A decoder carries it in userInfo under `key`, so the',
  ' * client can learn about a newer value before a screen uses it.',
  ' */',
  'final class OpenValues: @unchecked Sendable {',
  '    static let key = CodingUserInfoKey(rawValue: "agentsplit.openValues")!',
  '    private var unknown: [ObjectIdentifier: Set<String>] = [:]',
  '    func saw<Value>(_: Value.Type, _ rawValue: String) { unknown[ObjectIdentifier(Value.self), default: []].insert(rawValue) }',
  '    func values<Value>(of _: Value.Type) -> Set<String> { unknown[ObjectIdentifier(Value.self)] ?? [] }',
  '}',
  '',
  '/** One call into the bundled web rules (Ledger.js). */',
  'protocol BridgeCall {',
  '    associatedtype Input: Encodable & Sendable',
  '    associatedtype Output: Decodable & Sendable',
  '    static var tag: String { get }',
  '}',
  '',
  'enum Api {',
  '    /** The payload of a procedure that takes none: JSON null. */',
  '    struct NoPayload: Encodable, Hashable, Sendable {',
  '        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encodeNil() }',
  '    }',
  '    /** A value that is always null. */',
  '    typealias Nothing = Optional<Bool>',
  '    /** Any JSON value. */',
  '    enum JSONValue: Codable, Hashable, Sendable {',
  '        case null, bool(Bool), number(Double), string(String), array([JSONValue]), object([String: JSONValue])',
  '        init(from decoder: any Decoder) throws {',
  '            let container = try decoder.singleValueContainer()',
  '            if container.decodeNil() { self = .null }',
  '            else if let value = try? container.decode(Bool.self) { self = .bool(value) }',
  '            else if let value = try? container.decode(Double.self) { self = .number(value) }',
  '            else if let value = try? container.decode(String.self) { self = .string(value) }',
  '            else if let value = try? container.decode([JSONValue].self) { self = .array(value) }',
  '            else { self = .object(try container.decode([String: JSONValue].self)) }',
  '        }',
  '        func encode(to encoder: any Encoder) throws {',
  '            var container = encoder.singleValueContainer()',
  '            switch self {',
  '            case .null: try container.encodeNil()',
  '            case .bool(let value): try container.encode(value)',
  '            case .number(let value): try container.encode(value)',
  '            case .string(let value): try container.encode(value)',
  '            case .array(let value): try container.encode(value)',
  '            case .object(let value): try container.encode(value)',
  '            }',
  '        }',
  '    }',
  ...indent(['', ...errorLines]),
  ...declarations('Api'),
  '',
  '    enum Rpc {',
  ...indent(procedures, 2),
  '    }',
  '}',
  '',
  '/** The limits of src/shared/limits.ts: field lengths, page sizes and the fair-use limits. */',
  'enum Limits {',
  ...Object.entries(LIMITS)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .map(([key, value]) => `    static let ${field(key)} = ${Number.isInteger(value) ? value : value.toString()}`),
  '}',
  '',
  'enum Bridge {',
  ...declarations('Bridge'),
  '',
  '    enum Calls {',
  ...indent(bridgeCalls, 2),
  '    }',
  '}',
  '',
].join('\n')

export const contractSwift = swift
