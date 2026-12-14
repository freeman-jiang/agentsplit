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

/** The string parts anywhere in a className value, so `cn('num', ...)` and template strings count. */
function classTokens(element: Node): string[] {
  const opening = element['openingElement'] as Node
  const attribute = (opening['attributes'] as Node[]).find((a) => a.type === 'JSXAttribute' && (a['name'] as Node)['name'] === 'className')
  if (!attribute) return []
  return [...walk(attribute)].flatMap(({ node }) => {
    const text = node.type === 'Literal' ? node['value'] : node.type === 'TemplateElement' ? (node['value'] as { cooked: unknown }).cooked : null
    return typeof text === 'string' ? text.split(/\s+/) : []
  })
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

/**
 * The element or attribute that shows a value's text. The walk goes up through the
 * branches and template parts that pass the text on, and stops at a condition
 * (`amount > 0 && ...`, `total ? ... : ...`), which only tests the value.
 */
function holderOf(node: Node, ancestors: readonly Node[]): Node | null {
  let child = node
  for (const ancestor of ancestors) {
    if (!PASS_THROUGH.has(ancestor.type)) return ancestor
    if (ancestor.type === 'ConditionalExpression' && ancestor['test'] === child) return null
    if (ancestor.type === 'LogicalExpression' && ancestor['operator'] === '&&' && ancestor['left'] === child) return null
    if (ancestor.type === 'BinaryExpression' && ancestor['operator'] !== '+') return null
    child = ancestor
  }
  return null
}

/** A decimal input, such as an amount, a payer's part or a split weight. */
function isDecimalInput(element: Node): boolean {
  const opening = element['openingElement'] as Node
  const tag = (opening['name'] as Node)['name']
  if (tag !== 'Input' && tag !== 'input') return false
  return (opening['attributes'] as Node[]).some((a) => a.type === 'JSXAttribute' && (a['name'] as Node)['name'] === 'inputMode' && (a['value'] as Node | null)?.['value'] === 'decimal')
}

/** Each figure that a JSX element shows without the `num` utility, or that leaves through another attribute, as "file:line". */
function bareWebFigures(file: string): string[] {
  const source = read(file)
  const { program, errors } = parseSync(file, source, { lang: 'tsx' })
  if (errors.length > 0) throw new Error(`Could not parse ${file}`)
  const found: string[] = []
  for (const { node, ancestors } of walk(program as unknown as Node)) {
    if (node.type === 'JSXElement' && isDecimalInput(node)) {
      if (!classTokens(node).includes('num')) found.push(`${file}:${line(source, node.start)} (decimal input)`)
      continue
    }
    const figure = figureOf(node)
    if (!figure) continue
    const holder = holderOf(node, ancestors)
    if (holder?.type === 'JSXAttribute') {
      // Text for a reader or a tooltip, or a figure handed to a prop that the guard follows by name.
      const name = (holder['name'] as Node)['name'] as string
      if (figure === 'call' && !TEXT_ATTRIBUTES.has(name) && !FIGURE_NAMES.has(name)) found.push(`${file}:${line(source, node.start)} (${name}=)`)
    } else if (holder?.type === 'JSXElement' && !classTokens(holder).includes('num')) {
      found.push(`${file}:${line(source, node.start)}`)
    }
  }
  return found
}

/** The index after the end of a Swift comment or string that starts at `i`, or `i` when none starts there. */
function skipSwift(source: string, i: number): number {
  const after = (end: number, length: number) => (end < 0 ? source.length : end + length)
  if (source.startsWith('//', i)) return after(source.indexOf('\n', i), 1)
  if (source.startsWith('/*', i)) return after(source.indexOf('*/', i + 2), 2)
  if (source.startsWith('"""', i)) return after(source.indexOf('"""', i + 3), 3)
  if (source[i] !== '"') return i
  for (let j = i + 1; j < source.length; j++) {
    if (source[j] === '\\' && source[j + 1] === '(') j = closing(source, j + 1) - 1
    else if (source[j] === '\\') j++
    else if (source[j] === '"') return j + 1
  }
  return source.length
}

/** The index after the balanced `(...)` or `{...}` that starts at `from`, skipping comments and strings. */
function closing(source: string, from: number): number {
  const open = source[from]
  const close = open === '(' ? ')' : '}'
  let depth = 0
  for (let i = from; i < source.length; ) {
    const skipped = skipSwift(source, i)
    if (skipped > i) {
      i = skipped
      continue
    }
    if (source[i] === open) depth++
    else if (source[i] === close && --depth === 0) return i + 1
    i++
  }
  return source.length
}

/**
 * The names in a Swift file that hold money text: `let amount = ... Words.money(...)`,
 * a `var summary: String? { ... }` that builds it, and the names bound from those.
 */
function swiftMoneyNames(source: string): Set<string> {
  const sources: Array<[string, string]> = [
    ...[...source.matchAll(/\b(?:let|var)\s+(\w+)\s*(?::[^={\n;]+)?=(?!=)\s*([^\n{]*)/g)].map((m): [string, string] => [m[1] ?? '', m[2] ?? '']),
    ...[...source.matchAll(/\bvar\s+(\w+)\s*:\s*String\??\s*\{/g)].map((m): [string, string] => {
      const open = (m.index ?? 0) + m[0].length - 1
      return [m[1] ?? '', source.slice(open, closing(source, open))]
    }),
  ]
  const names = new Set<string>()
  const holdsMoney = (text: string) => text.includes('Words.money(') || [...names].some((name) => new RegExp(`\\b${name}\\b`).test(text))
  for (let grew = true; grew; ) {
    grew = false
    for (const [name, text] of sources) {
      if (!names.has(name) && holdsMoney(text)) {
        names.add(name)
        grew = true
      }
    }
  }
  return names
}

/**
 * The views that must set a figure: each Text that shows money text (from
 * `Words.money`, or a name that holds it) and each text field for a decimal, with
 * the modifier chain after it. A small Swift lexer: it follows strings and their
 * `\(...)` interpolations and skips comments, so a parenthesis there does not count.
 */
function swiftFigureViews(source: string): Array<{ view: View; line: number; chain: Modifier[] }> {
  const names = swiftMoneyNames(source)
  const found: Array<{ view: View; line: number; chain: Modifier[] }> = []
  const frames: Array<{ callee: string; start: number; money: number | null }> = []
  const strings: number[] = [] // the frame depth at which each open string's interpolation started
  let inString = false
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (inString) {
      if (c === '\\' && source[i + 1] === '(') {
        strings.push(frames.length)
        frames.push({ callee: '\\(', start: i, money: null })
        inString = false
        i++
      } else if (c === '\\') i++
      else if (c === '"') inString = false
      continue
    }
    if (source.startsWith('//', i) || source.startsWith('/*', i) || source.startsWith('"""', i)) {
      i = skipSwift(source, i) - 1
      continue
    }
    if (c === '"') {
      inString = true
      continue
    }
    if (/[A-Za-z_]/.test(c ?? '') && !/[\w.]/.test(source[i - 1] ?? '')) {
      const word = /^[A-Za-z_]\w*(?:\.money\()?/.exec(source.slice(i))?.[0] ?? ''
      // An argument label (`amount: x`) names a parameter, not the value; a ternary's ` : ` has a space before it.
      const label = source[i + word.length] === ':'
      if (word === 'Words.money(' || (names.has(word) && !label)) {
        const text = frames.findLast((f) => f.callee === 'Text')
        if (text && text.money === null) text.money = line(source, i)
      }
    }
    if (c === '(') {
      frames.push({ callee: /([A-Za-z_.\\]+)\s*$/.exec(source.slice(Math.max(0, i - 40), i))?.[1] ?? '', start: i, money: null })
    } else if (c === ')') {
      const frame = frames.pop()
      if (frame?.callee === '\\(' && strings.at(-1) === frames.length) {
        strings.pop()
        inString = true
      } else if (frame?.callee === 'Text' && frame.money !== null) {
        found.push({ view: 'Text', line: frame.money, chain: modifierChain(source, i + 1) })
      } else if (frame?.callee === 'TextField') {
        const chain = modifierChain(source, i + 1)
        if (chain.some((m) => m.name === 'keyboardType' && /^\(\.(?:numbersAndPunctuation|decimalPad)\)$/.test(m.argument))) found.push({ view: 'TextField', line: line(source, frame.start), chain })
      }
    }
  }
  return found
}

/** The `.modifier(...)` calls, with any trailing closures, that follow a view up to the end of the expression. */
function modifierChain(source: string, from: number): Modifier[] {
  const chain: Modifier[] = []
  let i = from
  for (;;) {
    const next = /^(?:\s|\/\/[^\n]*)*\.([A-Za-z_]\w*)/.exec(source.slice(i))
    if (!next) return chain
    i += next[0].length
    const start = i
    if (source[i] === '(') i = closing(source, i)
    chain.push({ name: next[1] ?? '', argument: source.slice(start, i) })
    const brace = /^[ \t]*\{/.exec(source.slice(i))
    if (brace) i = closing(source, i + brace[0].length - 1)
  }
}

type Modifier = { name: string; argument: string }

/**
 * The chain sets a figure, and no other font replaces the figure's font. On a Text
 * the last font wins, so no font may follow the figure. On a text field the fonts
 * pass through the environment from the outside in, so no font may come before the
 * figure, and none after a figure whose role sets its own font. Modifiers inside a
 * closure do not count.
 */
function setsFigure(view: View, chain: readonly Modifier[]): boolean {
  const index = chain.findLastIndex((m) => m.name === 'figure')
  const figure = chain[index]
  if (!figure) return false
  const fontAfter = chain.slice(index).some((m) => m.name === 'font')
  if (view === 'Text') return !fontAfter
  const fontBefore = chain.slice(0, index).some((m) => m.name === 'font')
  return !fontBefore && !(fontAfter && figure.argument !== '()')
}

type View = 'Text' | 'TextField'

describe('web figures', () => {
  const client = [...files('src/client', '.tsx'), ...files('src/client', '.ts')]

  it('set tabular digits only through the num utility', () => {
    const raw = client.filter((file) => /tabular-nums|font-variant-numeric/.test(read(file)))
    expect(raw).toEqual([])
    expect(read('src/client/styles.css')).toMatch(/@utility num \{[^}]*font-variant-numeric: tabular-nums lining-nums;[^}]*white-space: nowrap;/)
  })

  it('show every money call and decimal input in an element with the num utility', () => {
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

  it('give every Text that shows money, and every decimal field, the figure modifier', () => {
    const bare = swift.flatMap((file) =>
      swiftFigureViews(read(file))
        .filter((text) => !setsFigure(text.view, text.chain))
        .map((text) => `${relative(root, join(root, file))}:${text.line}`),
    )
    expect(bare).toEqual([])
  })
})
