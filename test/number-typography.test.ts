// The figure rules of docs/NUMBERS.md. A figure set in proportional digits, or
// in a raw tabular-nums class that skips the shared rule, looks fine on its own
// and only jitters or misaligns next to other figures, so nothing else fails.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseSync } from 'vite'
import { describe, expect, it } from 'vitest'
import { money } from '../src/client/components/money'

const root = join(import.meta.dirname, '..')
const read = (file: string) => readFileSync(join(root, file), 'utf8')

function files(dir: string, extension: string): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith(extension))
    .map((name) => join(dir, name))
    .sort()
}

/** The calls that turn an amount into display text. */
const MONEY_CALLS = new Set(['money', 'chartMoney'])

/** Attributes whose text is read or announced, not set as a figure. */
const TEXT_ATTRIBUTES = new Set(['title', 'aria-label', 'aria-valuetext', 'description'])

/**
 * The names that carry a figure between components: a money call may pass its
 * text to a prop of one of these names, and the receiver shows `{props.amount}`
 * or `{amount}` with the num utility, which the guard checks too.
 */
const FIGURE_NAMES = new Set(['amount', 'figure', 'paid', 'total'])

/** Nodes between a money call and the element or attribute that shows its text. */
const PASS_THROUGH = new Set(['JSXExpressionContainer', 'JSXFragment', 'ConditionalExpression', 'LogicalExpression', 'TemplateLiteral', 'BinaryExpression', 'ParenthesizedExpression'])

type Node = { readonly type: string; readonly start: number; readonly [key: string]: unknown }

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'

function children(node: Node): Node[] {
  return Object.values(node).flatMap((value) => (Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : []))
}

/** Every node with its ancestors, nearest first. */
function* walk(node: Node, ancestors: readonly Node[] = []): Generator<{ node: Node; ancestors: readonly Node[] }> {
  yield { node, ancestors }
  for (const child of children(node)) yield* walk(child, [node, ...ancestors])
}

/** The string literals anywhere in a className value, so `cn('num', ...)` counts. */
function classTokens(element: Node): string[] {
  const opening = element['openingElement'] as Node
  const attribute = (opening['attributes'] as Node[]).find((a) => a.type === 'JSXAttribute' && (a['name'] as Node)['name'] === 'className')
  if (!attribute) return []
  return [...walk(attribute)].flatMap(({ node }) => (node.type === 'Literal' && typeof node['value'] === 'string' ? node['value'].split(/\s+/) : []))
}

const line = (source: string, offset: number) => source.slice(0, offset).split('\n').length

/** A money call, or a figure that a prop or a variable carries (`{props.amount}`, `{total}`). */
function figureOf(node: Node): 'call' | 'carried' | null {
  if (node.type === 'CallExpression') {
    const callee = node['callee'] as Node
    return callee.type === 'Identifier' && MONEY_CALLS.has(callee['name'] as string) ? 'call' : null
  }
  const name = node.type === 'Identifier' ? node['name'] : node.type === 'MemberExpression' && (node['object'] as Node)['name'] === 'props' ? (node['property'] as Node)['name'] : null
  return typeof name === 'string' && FIGURE_NAMES.has(name) ? 'carried' : null
}

/** Each figure that a JSX element shows without the `num` utility, or that leaves through another attribute, as "file:line". */
function bareWebFigures(file: string): string[] {
  const source = read(file)
  const { program, errors } = parseSync(file, source, { lang: 'tsx' })
  if (errors.length > 0) throw new Error(`Could not parse ${file}`)
  const found: string[] = []
  for (const { node, ancestors } of walk(program as unknown as Node)) {
    const figure = figureOf(node)
    if (!figure) continue
    const [parent] = ancestors
    // A carried figure counts only where it is shown: as an element's child.
    if (figure === 'carried' && parent?.type !== 'JSXExpressionContainer') continue
    const holder = ancestors.find((a) => !PASS_THROUGH.has(a.type))
    if (!holder) continue
    if (holder.type === 'JSXAttribute') {
      const name = (holder['name'] as Node)['name'] as string
      if (figure === 'call' && !TEXT_ATTRIBUTES.has(name) && !FIGURE_NAMES.has(name)) found.push(`${file}:${line(source, node.start)} (${name}=)`)
    } else if (holder.type === 'JSXElement' && !classTokens(holder).includes('num')) {
      found.push(`${file}:${line(source, node.start)}`)
    }
  }
  return found
}

/**
 * The Text views that show `Words.money` text, with the modifier chain after each.
 * A small Swift lexer: it follows strings and their `\(...)` interpolations, so a
 * parenthesis inside a string does not count.
 */
function swiftMoneyTexts(source: string): Array<{ line: number; chain: string }> {
  const found: Array<{ line: number; chain: string }> = []
  const frames: Array<{ callee: string; money: number | null }> = []
  const strings: number[] = [] // the frame depth at which each open string's interpolation started
  let inString = false
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (inString) {
      if (c === '\\' && source[i + 1] === '(') {
        strings.push(frames.length)
        frames.push({ callee: '\\(', money: null })
        inString = false
        i++
      } else if (c === '\\') i++
      else if (c === '"') inString = false
      continue
    }
    if (c === '/' && source[i + 1] === '/') {
      i = source.indexOf('\n', i)
      if (i < 0) break
      continue
    }
    if (c === '"') {
      inString = true
      continue
    }
    if (source.startsWith('Words.money(', i)) {
      const text = frames.findLast((f) => f.callee === 'Text')
      if (text && text.money === null) text.money = line(source, i)
    }
    if (c === '(') {
      frames.push({ callee: /([A-Za-z_.\\]+)\s*$/.exec(source.slice(Math.max(0, i - 40), i))?.[1] ?? '', money: null })
    } else if (c === ')') {
      const frame = frames.pop()
      if (frame?.callee === '\\(' && strings.at(-1) === frames.length) {
        strings.pop()
        inString = true
      } else if (frame?.callee === 'Text' && frame.money !== null) {
        found.push({ line: frame.money, chain: modifierChain(source, i + 1) })
      }
    }
  }
  return found
}

/** The `.modifier(...)` calls that follow a view, up to the end of the expression. */
function modifierChain(source: string, from: number): string {
  let i = from
  for (;;) {
    const next = /^\s*\.[A-Za-z]+/.exec(source.slice(i))
    if (!next) return source.slice(from, i)
    i += next[0].length
    if (source[i] !== '(') continue
    let depth = 0
    do {
      if (source[i] === '(') depth++
      else if (source[i] === ')') depth--
      i++
    } while (depth > 0 && i < source.length)
  }
}

describe('web figures', () => {
  const client = [...files('src/client', '.tsx'), ...files('src/client', '.ts')]

  it('set tabular digits only through the num utility', () => {
    const raw = client.filter((file) => /tabular-nums|font-variant-numeric/.test(read(file)))
    expect(raw).toEqual([])
    expect(read('src/client/styles.css')).toMatch(/@utility num \{[^}]*font-variant-numeric: tabular-nums lining-nums;[^}]*white-space: nowrap;/)
  })

  it('show every money call in an element with the num utility', () => {
    expect(files('src/client', '.tsx').flatMap(bareWebFigures)).toEqual([])
  })

  it('write a negative amount with the minus sign', () => {
    expect(money('-600', 'JPY')).toBe('−¥600')
    expect(money('-1234.50', 'USD')).toBe('−$1,234.50')
    expect(money('1234.50', 'USD')).toBe('$1,234.50')
  })
})

describe('iPhone figures', () => {
  const swift = files('ios/AgentSplit', '.swift').filter((file) => !file.includes('/Generated/'))

  it('set tabular digits only through the figure modifier', () => {
    const raw = swift.filter((file) => file !== 'ios/AgentSplit/Styles.swift' && read(file).includes('.monospacedDigit()'))
    expect(raw).toEqual([])
  })

  it('give every Text that shows money the figure modifier', () => {
    const bare = swift.flatMap((file) =>
      swiftMoneyTexts(read(file))
        .filter((text) => !text.chain.includes('.figure('))
        .map((text) => `${relative(root, join(root, file))}:${text.line}`),
    )
    expect(bare).toEqual([])
  })
})
