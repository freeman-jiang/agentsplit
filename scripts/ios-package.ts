// Builds the iPhone app's Release bundle on Linux with xtool, for scripts/ios-release.ts to sign.
// xtool builds the Xcode project, but it has no asset compiler (actool runs only on macOS). So this
// script builds a copy of the committed ios/ folder without the asset catalog, then adds the catalog
// that a Mac compiled once into ios/release/Assets (ios/release/compile-assets). It also writes the
// keys that an Xcode build writes: the icon keys from actool, the real Xcode version, the build
// number and the Google iOS client ID.
//   bun scripts/ios-package.ts <build number> <output folder>
// Environment: GOOGLE_IOS_CLIENT_ID. aarch64-linux only: the flake's xtool (nix/xtool.nix) runs there.
// Output: <output folder>/AgentSplit.app, with an XML Info.plist.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Schema } from 'effect'
import { BUILD_NUMBER } from '../src/shared/clients'
import { compiledCatalogProblem } from './ios-assets'

const [buildNumber, output] = process.argv.slice(2)
if (!buildNumber || !output) throw new Error('Usage: bun scripts/ios-package.ts <build number> <output folder>')
if (!BUILD_NUMBER.test(buildNumber)) throw new Error(`${buildNumber} is not a build number, such as 1.261213.2200.`)
const clientId = process.env['GOOGLE_IOS_CLIENT_ID'] ?? ''
if (!/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('Set GOOGLE_IOS_CLIENT_ID to the iOS client ID.')

const repository = process.cwd()
/** The outputs of compile-assets that only this script reads. */
const NOT_IN_APP = new Set(['partial.plist', 'catalog.sha256'])
// nix/xtool.nix keeps xtool's state here.
const xtoolHome = process.env['AGENTSPLIT_XTOOL_HOME'] ?? join(homedir(), '.local/state/agentsplit-xtool')
const xcode = join(xtoolHome, '.config/xtool/darwin.xtoolsdk/Xcode.app/Contents/version.plist')

async function run(data: { command: readonly string[]; cwd?: string; stdout?: 'inherit' | 'pipe' }): Promise<string> {
  const child = Bun.spawn([...data.command], { cwd: data.cwd ?? repository, stdout: data.stdout ?? 'inherit', stderr: 'inherit' })
  const text = data.stdout === 'pipe' ? await new Response(child.stdout).text() : ''
  if ((await child.exited) !== 0) throw new Error(`${data.command.join(' ')} failed.`)
  return text
}

// plistutil (libplist, from this flake's pinned nixpkgs) converts between binary or XML plists and JSON.
const plistutil = (args: readonly string[]) =>
  run({ command: ['nix', 'shell', '--inputs-from', repository, 'nixpkgs#libplist', '-c', 'plistutil', ...args], stdout: 'pipe' })
const readPlist = async (file: string) => Schema.decodeUnknownSync(Schema.JsonObject)(JSON.parse(await plistutil(['-i', file, '-f', 'json'])))

// A release must match a commit, so the build uses the committed ios/ folder.
if ((await run({ command: ['git', 'status', '--porcelain', '--', 'ios'], stdout: 'pipe' })).trim()) {
  throw new Error('ios/ has uncommitted changes. Commit them first.')
}
const xtool = (await run({ command: ['nix', 'build', '--no-link', '--print-out-paths', `${repository}#xtool`], stdout: 'pipe' })).trim()
const work = mkdtempSync(join(tmpdir(), 'agentsplit-package-'))
const assets = join(work, 'ios/release/Assets')
try {
  await run({ command: ['sh', '-c', `git archive HEAD ios | tar -x -C '${work}'`] })
  // The committed catalog and its compiled outputs, as this build ships them.
  const catalog = compiledCatalogProblem(work)
  if (catalog) throw new Error(catalog)
  rmSync(join(work, 'ios/AgentSplit/Assets.xcassets'), { recursive: true })
  const project = join(work, 'ios/AgentSplit.xcodeproj/project.pbxproj')
  const settings = readFileSync(project, 'utf8')
  const withoutIcon = settings.replaceAll(' ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;', '')
  if (withoutIcon === settings) throw new Error('The project no longer sets ASSETCATALOG_COMPILER_APPICON_NAME; update this script.')
  writeFileSync(project, withoutIcon)

  await run({ command: [join(xtool, 'bin/xtool'), 'dev', 'build', '-c', 'release', '--scheme', 'AgentSplit'], cwd: join(work, 'ios') })

  const app = join(resolve(output), 'AgentSplit.app')
  rmSync(app, { recursive: true, force: true })
  cpSync(join(work, 'ios/xtool/AgentSplit.app'), app, { recursive: true })
  for (const file of readdirSync(assets)) if (!NOT_IN_APP.has(file)) cpSync(join(assets, file), join(app, file))

  const XcodeVersion = Schema.Struct({ CFBundleShortVersionString: Schema.String, ProductBuildVersion: Schema.String })
  if (!existsSync(xcode)) throw new Error(`xtool's Darwin SDK has no ${xcode}.`)
  const version = Schema.decodeUnknownSync(XcodeVersion)(await readPlist(xcode))
  const [major = '', minor = '0'] = version.CFBundleShortVersionString.split('.')
  const info = await readPlist(join(app, 'Info.plist'))
  const icons = await readPlist(join(assets, 'partial.plist'))
  const packaged = {
    ...info,
    ...icons,
    // xtool writes placeholders for these two; App Store Connect reads them.
    DTXcode: `${major.padStart(2, '0')}${minor}0`,
    DTXcodeBuild: version.ProductBuildVersion,
    CFBundleVersion: buildNumber,
    GoogleIOSClientID: clientId,
  }
  const json = join(work, 'Info.json')
  writeFileSync(json, JSON.stringify(packaged))
  await plistutil(['-i', json, '-o', join(work, 'Info.plist'), '-f', 'xml'])
  cpSync(join(work, 'Info.plist'), join(app, 'Info.plist'))
  for (const file of ['Assets.car', 'PrivacyInfo.xcprivacy', 'Ledger.js']) {
    if (!existsSync(join(app, file))) throw new Error(`The app has no ${file}.`)
  }
  // A font that UIAppFonts lists and the app lacks falls back to the system font without an error.
  for (const font of Schema.decodeUnknownSync(Schema.NonEmptyArray(Schema.String))(info['UIAppFonts'])) {
    if (!existsSync(join(app, font))) throw new Error(`The app has no ${font}, which UIAppFonts lists.`)
  }
  console.log(`Packaged AgentSplit ${String(info['CFBundleShortVersionString'])} (${buildNumber}) with Xcode ${version.ProductBuildVersion} at ${app}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
