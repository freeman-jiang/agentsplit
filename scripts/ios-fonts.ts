// The iPhone app's fonts. iOS opens a font by its PostScript name, and a font that the
// app does not register, or a name that no registered file has, falls back to the system
// font without an error. So the packager, the release script and the tests check them here.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The font files that an XML Info.plist lists in UIAppFonts. */
export function appFonts(plist: string): string[] {
  const list = /<key>UIAppFonts<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? ''
  return [...list.matchAll(/<string>([^<]+)<\/string>/g)].map((match) => match[1] ?? '')
}

/** What is wrong with the fonts of a built app: none listed, or a listed file that the app lacks. */
export function fontProblem(app: string): string | null {
  const fonts = appFonts(readFileSync(join(app, 'Info.plist'), 'utf8'))
  if (fonts.length === 0) return 'Info.plist lists no fonts in UIAppFonts.'
  const missing = fonts.filter((font) => !existsSync(join(app, font)))
  return missing.length > 0 ? `The app has no ${missing.join(', ')}, which UIAppFonts lists.` : null
}

/** The PostScript name (name ID 6) of a TrueType or OpenType font file, as iOS opens the font by it. */
export function postScriptName(file: string): string {
  const font = readFileSync(file)
  const tables = font.readUInt16BE(4)
  for (let index = 0; index < tables; index++) {
    const record = 12 + index * 16
    if (font.toString('latin1', record, record + 4) !== 'name') continue
    const table = font.readUInt32BE(record + 8)
    const strings = table + font.readUInt16BE(table + 4)
    for (let entry = 0; entry < font.readUInt16BE(table + 2); entry++) {
      const at = table + 6 + entry * 12
      if (font.readUInt16BE(at + 6) !== 6) continue
      const [platform, length, offset] = [font.readUInt16BE(at), font.readUInt16BE(at + 8), font.readUInt16BE(at + 10)]
      const bytes = font.subarray(strings + offset, strings + offset + length)
      // Windows names are UTF-16 big-endian; Macintosh names are one byte per character.
      return platform === 3 ? Buffer.from(bytes).swap16().toString('utf16le') : bytes.toString('latin1')
    }
    break
  }
  throw new Error(`${file} has no PostScript name.`)
}
