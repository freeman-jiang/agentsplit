// The iPhone app sets its text in Geist Sans, the web's text face. A face that the app
// does not register, or a font set outside the one chokepoint in Styles.swift, falls back
// to the system font without an error, so this test reads the source, the plists and the fonts.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { appFonts, postScriptName } from '../scripts/ios-fonts'
import { closing, skipSwift, swiftCode } from './kit/swift'

const IOS = join(import.meta.dirname, '../ios')
const APP = join(IOS, 'AgentSplit')
const CHOKEPOINT = 'Styles.swift'

const registered = (plist: string) => appFonts(readFileSync(join(IOS, plist), 'utf8'))

/** The app's own Swift sources, without the generated contract: the text, and the code with comments and strings blanked. */
function swiftSources(): Array<{ file: string; source: string; code: string }> {
  return readdirSync(APP, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.swift') && !file.startsWith('Generated'))
    .map((file) => {
      const source = readFileSync(join(APP, file), 'utf8')
      return { file, source, code: swiftCode(source) }
    })
}

/** The PostScript names of Geist Sans that Styles.swift maps the weights to. */
function geistFaces(): string[] {
  const source = readFileSync(join(APP, CHOKEPOINT), 'utf8')
  const registry = /enum Geist\b[^{]*\{[\s\S]*?\n\}/.exec(swiftCode(source))
  if (!registry) return []
  const text = source.slice(registry.index, registry.index + registry[0].length)
  return [...text.matchAll(/case \w+ = "([^"]+)"/g)].map((match) => match[1] ?? '')
}

/** The font names that `.custom("…")` calls open, read from the string after each call in code. */
function customNames({ source, code }: { source: string; code: string }): string[] {
  return [...code.matchAll(/\.custom\(\s*"/g)].map((match) => {
    const open = match.index + match[0].length - 1
    return source.slice(open + 1, skipSwift(source, open) - 1)
  })
}

const STYLES = 'largeTitle|title|title2|title3|headline|subheadline|body|callout|footnote|caption|caption2'
// A system font: a text style, a system size or design, or a weight, width or slant that SwiftUI
// would look up in the custom font's family. The static faces carry different family names, so a weight must name its face.
const SYSTEM_FONT = [
  new RegExp(String.raw`\bfont\(\s*(?:Font)?\s*\.(?:${STYLES})\b`, 'g'),
  new RegExp(String.raw`\bFont\s*\.\s*(?:${STYLES}|system)\b`, 'g'),
  /\.system\(/g,
  /\.(?:fontWeight|fontWidth|fontDesign|bold|italic|monospaced)\(/g,
  /\.weight\(\s*\.(?:ultraLight|thin|light|regular|medium|semibold|bold|heavy|black)\b/g,
]
// UIKit fonts, custom fonts and the font of the environment, which only the chokepoint sets.
const OUTSIDE_CHOKEPOINT = [/\bUIFont\b/g, /\.custom\(/g, /\\\.font\b/g]

const line = (code: string, offset: number) => code.slice(0, offset).split('\n').length

/**
 * The views that set the system font on texts of their own, where the font of the environment
 * does not reach: an axis label that names no font, and an empty state built from a title string.
 */
function selfStyledViews(code: string): number[] {
  const labels = [...code.matchAll(/\bAxisValueLabel\b/g)].flatMap((match) => {
    let end = match.index + match[0].length
    if (code[end] === '(') end = closing(code, end)
    const body = /^\s*\{/.exec(code.slice(end))
    if (body) end = closing(code, end + body[0].length - 1)
    // The modifiers on the label, in any order: `.name(...)` after `.name(...)`.
    for (let modifier = /^\s*\.(\w+)\(/.exec(code.slice(end)); modifier; modifier = /^\s*\.(\w+)\(/.exec(code.slice(end))) {
      if (modifier[1] === 'font') return []
      end = closing(code, end + modifier[0].length - 1)
    }
    return [match.index]
  })
  return [...labels, ...[...code.matchAll(/\bContentUnavailableView\(\s*"/g)].map((match) => match.index)]
}

describe('iPhone typeface', () => {
  test('both plists register the same fonts, and they are the font files in the app', () => {
    const files = readdirSync(APP).filter((file) => file.endsWith('.ttf')).sort()
    expect(registered('Info.plist').sort()).toEqual(files)
    expect(registered('Info-Debug.plist').sort()).toEqual(files)
  })

  test('the app opens each font by a PostScript name that a registered file has', () => {
    const names = new Set(registered('Info.plist').map((file) => postScriptName(join(APP, file))))
    const faces = geistFaces()
    expect(faces).toEqual(['Geist-Regular', 'Geist-Medium', 'Geist-SemiBold', 'Geist-Bold'])
    for (const face of faces) expect(names.has(face), face).toBe(true)
    // Every other custom font, such as the serif of titles, is registered too.
    const custom = swiftSources().flatMap((file) => customNames(file).map((name) => ({ file: file.file, name })))
    expect(custom.map(({ name }) => name)).toContain('GeistSerif-Regular')
    for (const { file, name } of custom) expect(names.has(name), `${file}: ${name}`).toBe(true)
  })

  test('no view sets a system font', () => {
    const found = swiftSources().flatMap(({ file, code }) =>
      [...SYSTEM_FONT, ...(file === CHOKEPOINT ? [] : OUTSIDE_CHOKEPOINT)].flatMap((pattern) =>
        [...code.matchAll(pattern)].map((match) => `${file}:${line(code, match.index)}: ${match[0]}`),
      ),
    )
    expect(found).toEqual([])
  })

  test('each confirming button of a toolbar is in SemiBold, as iOS sets it', () => {
    // The app's font around the toolbar would set the button in Regular.
    const found = swiftSources().flatMap(({ file, code }) =>
      [...code.matchAll(/ToolbarItem\(\s*placement:\s*\.confirmationAction\s*\)\s*\{/g)].flatMap((match) => {
        const body = code.slice(match.index, closing(code, match.index + match[0].length - 1))
        return body.includes('.confirming()') ? [] : [`${file}:${line(code, match.index)}`]
      }),
    )
    expect(found).toEqual([])
  })

  test('each view that sets its own font on its texts is given Geist Sans', () => {
    const found = swiftSources().flatMap(({ file, code }) => selfStyledViews(code).map((offset) => `${file}:${line(code, offset)}`))
    expect(found).toEqual([])
  })
})
