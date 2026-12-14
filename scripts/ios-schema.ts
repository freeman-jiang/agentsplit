// How the iPhone app's tools read the contract: the JSON Schema of an Effect
// schema, and the few shapes in it that they tell apart. scripts/ios-contract.ts
// writes the Swift types from these, and scripts/ios-compat.ts compares the
// contract of a released build with today's, so both read a schema the same way.
import { Schema } from 'effect'

export type Json = { readonly [key: string]: JsonValue }
export type JsonValue = string | number | boolean | null | Json | readonly JsonValue[]
export type Node = Json & {
  readonly type?: string
  readonly enum?: readonly (string | boolean)[]
  readonly anyOf?: readonly Node[]
  readonly properties?: { readonly [key: string]: Node }
  readonly required?: readonly string[]
  readonly items?: Node
  readonly $ref?: string
  readonly additionalProperties?: boolean | Node
}

// Effect types the document as any JSON Schema; these tools read only the subset that Node names,
// and they throw on a typed node outside it (an untyped one is any JSON value), so the cast hides no case.
export const document = (schema: Schema.Top) => Schema.toJsonSchemaDocument(schema) as unknown as { schema: Node; definitions: { readonly [name: string]: Node } }

/** The same JSON, whatever the key order. */
export function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const object = value as Json
    return `{${Object.keys(object).sort().map((k) => `${JSON.stringify(k)}:${canonical(object[k] ?? null)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** The strings with which JSON Schema writes the non-finite values of Schema.Number. */
const NON_FINITE = ['Infinity', '-Infinity', 'NaN']

/** A number: JSON Schema writes Schema.Number as a number or the strings of the non-finite values. Resolve the branches' $ref first. */
export const isNumber = (node: Node) =>
  node.type === 'number' ||
  node.type === 'integer' ||
  (node.anyOf?.length === 2 &&
    node.anyOf[0]?.type === 'number' &&
    node.anyOf[1]?.type === 'string' &&
    node.anyOf[1].enum?.length === NON_FINITE.length &&
    NON_FINITE.every((v) => node.anyOf?.[1]?.enum?.includes(v)))

export const stringEnum = (node: Node) => node.type === 'string' && node.enum !== undefined && node.enum.length > 1

/** The single-literal property that tells the branches of a union apart. */
export function discriminator(branches: readonly Node[]): string | null {
  const [first] = branches
  if (!first?.properties) return null
  for (const key of Object.keys(first.properties)) {
    const values = branches.map((b) => b.properties?.[key]?.enum)
    if (values.every((v) => v?.length === 1 && typeof v[0] === 'string') && new Set(values.map((v) => v?.[0])).size === branches.length) return key
  }
  return null
}

/** A record: an object of any keys, each with the same value schema. */
export const isRecord = (node: Node) => node.type === 'object' && Object.keys(node.properties ?? {}).length === 0 && typeof node.additionalProperties === 'object'
