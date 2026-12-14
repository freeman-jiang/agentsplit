// The iPhone app sets its text in Geist Sans, the web's text face. A face that the app
// does not register, or a font set outside the one chokepoint in Styles.swift, falls back
// to the system font without an error, so this test reads the source and the plists.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

const IOS = join(import.meta.dirname, '../ios')
const APP = join(IOS, 'AgentSplit')

/** The font files that a plist lists in UIAppFonts. */
function appFonts(file: string): string[] {
  const list = /<key>UIAppFonts<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(readFileSync(file, 'utf8'))?.[1] ?? ''
  return [...list.matchAll(/<string>([^<]+)<\/string>/g)].map((match) => match[1] ?? '')
}

/** The app's own Swift sources, without the generated contract, as path and text without comments. */
function swiftSources(): Array<{ file: string; source: string }> {
  return readdirSync(APP, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.swift') && !file.startsWith('Generated'))
    .map((file) => ({ file, source: readFileSync(join(APP, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '') }))
}

/** The PostScript names of Geist Sans that Styles.swift maps the weights to. */
function geistFaces(): string[] {
  const registry = /enum Geist\b[^{]*\{([\s\S]*?)\n\}/.exec(readFileSync(join(APP, 'Styles.swift'), 'utf8'))?.[1] ?? ''
  return [...registry.matchAll(/case \w+ = "([^"]+)"/g)].map((match) => match[1] ?? '')
}

// A system font: a text style, a system size, or a weight that SwiftUI would look up in the
// custom font's family. The static faces carry different family names, so a weight must name its face.
const SYSTEM_FONT = [
  /(?:^|[^\w])font\(\s*\.(largeTitle|title|title2|title3|headline|subheadline|body|callout|footnote|caption|caption2)\b/,
  /\bFont\.system\b|\.system\(\s*size:/,
  /\.fontWeight\(/,
  /\.bold\(\)/,
  /\.weight\(\s*\.(ultraLight|thin|light|regular|medium|semibold|bold|heavy|black)\b/,
]

describe('iPhone typeface', () => {
  test('both plists register the same fonts, and they are the font files in the app', () => {
    const files = readdirSync(APP).filter((file) => file.endsWith('.ttf')).sort()
    expect(appFonts(join(IOS, 'Info.plist')).sort()).toEqual(files)
    expect(appFonts(join(IOS, 'Info-Debug.plist')).sort()).toEqual(files)
  })

  test('each weight of Geist Sans names a face that the app registers', () => {
    const registered = new Set(appFonts(join(IOS, 'Info.plist')))
    const faces = geistFaces()
    expect(faces).toEqual(['Geist-Regular', 'Geist-Medium', 'Geist-SemiBold', 'Geist-Bold'])
    for (const face of faces) expect(registered.has(`${face}.ttf`), face).toBe(true)
    // Every other custom font, such as the serif of titles, is registered too.
    for (const { file, source } of swiftSources())
      for (const [, name] of source.matchAll(/\.custom\(\s*"([^"]+)"/g)) expect(registered.has(`${name}.ttf`), `${file}: ${name}`).toBe(true)
  })

  test('no view sets a system font', () => {
    const found = swiftSources().flatMap(({ file, source }) =>
      source.split('\n').flatMap((text, index) => (SYSTEM_FONT.some((pattern) => pattern.test(text)) ? [`${file}:${index + 1}: ${text.trim()}`] : [])),
    )
    expect(found).toEqual([])
  })
})
