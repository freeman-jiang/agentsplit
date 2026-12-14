// Reading Swift source in tests: where its comments and strings end, so a check sees only code.

/** The index after the end of a Swift comment or string that starts at `i`, or `i` when none starts there. */
export function skipSwift(source: string, i: number): number {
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
export function closing(source: string, from: number): number {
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
 * The source with each comment, and the literal text of each string, blanked to spaces, so offsets
 * and lines stay. The code inside a string's `\(...)` stays, because it can set a font too.
 */
export function swiftCode(source: string): string {
  let code = ''
  for (let i = 0; i < source.length; ) {
    const end = skipSwift(source, i)
    if (end === i) {
      code += source[i]
      i++
      continue
    }
    const blank = (text: string) => text.replace(/[^\n]/g, ' ')
    if (source[i] !== '"') {
      code += blank(source.slice(i, end))
      i = end
      continue
    }
    const quotes = source.startsWith('"""', i) ? 3 : 1
    code += source.slice(i, i + quotes)
    let j = i + quotes
    while (j < end - quotes) {
      if (source.startsWith('\\(', j)) {
        const close = closing(source, j + 1)
        code += '  ' + swiftCode(source.slice(j + 2, close - 1)) + ' '
        j = close
      } else {
        const step = source[j] === '\\' ? 2 : 1
        code += blank(source.slice(j, j + step))
        j += step
      }
    }
    code += source.slice(j, end)
    i = end
  }
  return code
}
