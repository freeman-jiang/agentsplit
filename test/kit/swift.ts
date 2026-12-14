// Reading Swift source in tests: where its comments and strings end, so a check sees only code.

/** Where a span ends: the index after it, and whether its closing delimiter is there. */
type Span = { end: number; closed: boolean }

/** The quote that opens a string at `i`: `"""` or `"`, or null. */
const quoteAt = (source: string, i: number) => (source.startsWith('"""', i) ? '"""' : source[i] === '"' ? '"' : null)

/** The span of the string that opens at `i`, with its escapes and `\(...)` interpolations. */
function stringSpan(source: string, i: number, quote: string): Span {
  for (let j = i + quote.length; j < source.length; j++) {
    if (source.startsWith('\\(', j)) j = bracketSpan(source, j + 1).end - 1
    else if (source[j] === '\\') j++
    else if (source.startsWith(quote, j)) return { end: j + quote.length, closed: true }
  }
  return { end: source.length, closed: false }
}

/** The span of the balanced `(...)` or `{...}` that opens at `from`, skipping comments and strings. */
function bracketSpan(source: string, from: number): Span {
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
    else if (source[i] === close && --depth === 0) return { end: i + 1, closed: true }
    i++
  }
  return { end: source.length, closed: false }
}

/** The index after the end of a Swift comment or string that starts at `i`, or `i` when none starts there. */
export function skipSwift(source: string, i: number): number {
  const after = (end: number, length: number) => (end < 0 ? source.length : end + length)
  if (source.startsWith('//', i)) return after(source.indexOf('\n', i), 1)
  if (source.startsWith('/*', i)) return after(source.indexOf('*/', i + 2), 2)
  const quote = quoteAt(source, i)
  return quote ? stringSpan(source, i, quote).end : i
}

/** The index after the balanced `(...)` or `{...}` that starts at `from`, skipping comments and strings. */
export function closing(source: string, from: number): number {
  return bracketSpan(source, from).end
}

/**
 * The source with each comment, and the literal text of each string, blanked to spaces, so offsets
 * and lines stay. The code inside a string's `\(...)` stays, because it can set a font too.
 */
export function swiftCode(source: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, ' ')
  let code = ''
  for (let i = 0; i < source.length; ) {
    const end = skipSwift(source, i)
    const quote = quoteAt(source, i)
    if (end === i) {
      code += source[i]
      i++
    } else if (!quote) {
      code += blank(source.slice(i, end))
      i = end
    } else {
      const string = stringSpan(source, i, quote)
      const body = string.closed ? string.end - quote.length : string.end
      code += quote
      for (let j = i + quote.length; j < body; ) {
        if (source.startsWith('\\(', j)) {
          const part = bracketSpan(source, j + 1)
          code += '  ' + swiftCode(source.slice(j + 2, part.closed ? part.end - 1 : part.end)) + (part.closed ? ' ' : '')
          j = part.end
        } else {
          const step = source[j] === '\\' ? Math.min(2, body - j) : 1
          code += blank(source.slice(j, j + step))
          j += step
        }
      }
      code += source.slice(body, string.end)
      i = string.end
    }
  }
  return code
}
