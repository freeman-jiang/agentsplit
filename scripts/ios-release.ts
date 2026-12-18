// Signs the iPhone app's Release build and uploads it to TestFlight, without a Mac.
// A Mac builds the app without a signature (ios/README.md, "Release"); this script embeds the
// App Store profile, signs with the Apple Distribution certificate and sends the build with
// Apple's build upload API. It prints no secret.
//   bun scripts/ios-release.ts <path to AgentSplit.app>
// Environment: ASC_KEY_ID, ASC_ISSUER and ASC_KEY (the App Store Connect API key, .p8 text);
// DISTRIBUTION_CERTIFICATE (base64 DER) and DISTRIBUTION_PRIVATE_KEY (PEM).
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Schema } from 'effect'
import { calledProcedures, CONTRACTS_FOLDER, contractText, currentContract, releaseProblem } from './ios-compat'
import { fontProblem } from './ios-fonts'

const BUNDLE_ID = 'net.agentsplit.ios'
const BASE_URL = 'https://agentsplit.net'
const PROFILE_NAME = 'AgentSplit App Store'
const API = 'https://api.appstoreconnect.apple.com'

function env(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Set ${name}.`)
  return value
}

// A plist's string value of a key, for the flat XML plists that this script reads.
function plistString(data: { xml: string; key: string }): string {
  const found = new RegExp(`<key>${data.key}</key>\\s*<string>([^<]*)</string>`).exec(data.xml)?.[1]
  if (found === undefined) throw new Error(`The plist has no string ${data.key}.`)
  return found
}

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

// A JWT for the App Store Connect API, valid for 10 minutes (ES256 over the .p8 key).
async function token(): Promise<string> {
  const der = Buffer.from(env('ASC_KEY').replace(/-----[^-]+-----|\s/g, ''), 'base64')
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const now = Math.floor(Date.now() / 1000)
  const header = base64Url(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', kid: env('ASC_KEY_ID'), typ: 'JWT' })))
  const claims = base64Url(new TextEncoder().encode(JSON.stringify({ iss: env('ASC_ISSUER'), iat: now, exp: now + 600, aud: 'appstoreconnect-v1' })))
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${header}.${claims}`))
  return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`
}

async function api<A>(data: { method: string; path: string; answer: Schema.Codec<A>; body?: object }): Promise<A> {
  const response = await fetch(API + data.path, {
    method: data.method,
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
    ...(data.body ? { body: JSON.stringify(data.body) } : {}),
    signal: AbortSignal.timeout(120_000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${data.method} ${data.path} failed with ${response.status}: ${text.slice(0, 2000)}`)
  return Schema.decodeUnknownSync(data.answer)(JSON.parse(text))
}

const List = <F extends Schema.Struct.Fields>(attributes: F) =>
  Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, attributes: Schema.Struct(attributes) })) })
const One = <F extends Schema.Struct.Fields>(attributes: F) =>
  Schema.Struct({ data: Schema.Struct({ id: Schema.String, attributes: Schema.Struct(attributes) }) })

// A tool from this flake's pinned nixpkgs.
const repository = process.cwd()
async function nixTool(data: { pkg: string; command: readonly string[]; cwd?: string }) {
  const command = ['nix', 'shell', '--inputs-from', repository, `nixpkgs#${data.pkg}`, '-c', ...data.command]
  const child = Bun.spawn(command, { cwd: data.cwd ?? repository, stdout: 'inherit', stderr: 'inherit' })
  if ((await child.exited) !== 0) throw new Error(`${data.command.join(' ')} failed.`)
}

const built = process.argv[2]
if (!built || !existsSync(join(built, 'Info.plist'))) throw new Error('Usage: bun scripts/ios-release.ts <path to AgentSplit.app>')

// The Mac builds with INFOPLIST_OUTPUT_FORMAT=xml, so the plist is text.
const info = readFileSync(join(built, 'Info.plist'), 'utf8')
if (!info.startsWith('<?xml')) throw new Error('Info.plist is not XML. Build with INFOPLIST_OUTPUT_FORMAT=xml.')
const bundleId = plistString({ xml: info, key: 'CFBundleIdentifier' })
if (bundleId !== BUNDLE_ID) throw new Error(`The app's bundle ID is ${bundleId}, not ${BUNDLE_ID}.`)
// A Debug build reads a development server from its environment and allows plain HTTP, so it never ships.
const configuration = plistString({ xml: info, key: 'AgentSplitBuild' })
if (configuration !== 'Release') throw new Error(`This is a ${configuration} build. Build the Release configuration.`)
const baseUrl = plistString({ xml: info, key: 'AgentSplitBaseURL' })
if (baseUrl !== BASE_URL) throw new Error(`The app talks to ${baseUrl}, not ${BASE_URL}.`)
if (!/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(plistString({ xml: info, key: 'GoogleIOSClientID' }))) {
  throw new Error('GoogleIOSClientID is not an iOS client ID. Build with GOOGLE_IOS_CLIENT_ID=<the iOS client ID>.')
}
const fonts = fontProblem(built)
if (fonts) throw new Error(fonts)
if (!readFileSync(join(built, 'LICENSE.txt')).equals(readFileSync(join(repository, 'LICENSE')))) {
  throw new Error('The app license differs from LICENSE. Regenerate the iOS resources and rebuild.')
}
const version = plistString({ xml: info, key: 'CFBundleShortVersionString' })
const build = plistString({ xml: info, key: 'CFBundleVersion' })

// The server keeps every supported build working, which test/ios-compat.test.ts checks
// against each build's frozen contract (docs/CLIENT-COMPATIBILITY.md). So a build ships
// only with its contract frozen and committed, as it is in this checkout. The check reads the
// committed file (HEAD), so a staged or changed copy cannot stand in for it.
const committed = Bun.spawnSync(['git', 'show', `HEAD:${join(CONTRACTS_FOLDER, `${build}.json`)}`], { stderr: 'ignore' })
const problem = releaseProblem({ build, committed: committed.exitCode === 0 ? committed.stdout.toString() : null, current: contractText(currentContract(calledProcedures())) })
if (problem) throw new Error(problem)

const apps = await api({ method: 'GET', path: `/v1/apps?filter[bundleId]=${BUNDLE_ID}`, answer: List({ bundleId: Schema.String }) })
const app = apps.data.find((a) => a.attributes.bundleId === BUNDLE_ID)
if (!app) throw new Error(`No App Store Connect app has the bundle ID ${BUNDLE_ID}. Create it once on App Store Connect (Apps, +, New App).`)

const profiles = await api({
  method: 'GET',
  path: `/v1/profiles?filter[name]=${encodeURIComponent(PROFILE_NAME)}&fields[profiles]=name,profileState,profileContent`,
  answer: List({ name: Schema.String, profileState: Schema.String, profileContent: Schema.String }),
})
const matching = profiles.data.filter((p) => p.attributes.name === PROFILE_NAME)
const [profile] = matching
if (!profile || matching.length !== 1) throw new Error(`${matching.length} profiles have the name "${PROFILE_NAME}", and the release needs one.`)
if (profile.attributes.profileState !== 'ACTIVE') throw new Error(`The profile "${PROFILE_NAME}" is ${profile.attributes.profileState}.`)
const profileBytes = Buffer.from(profile.attributes.profileContent, 'base64')
// The profile is a signed plist: its XML sits inside the signature's envelope.
const profileText = profileBytes.toString('latin1')
const profileXml = profileText.slice(profileText.indexOf('<?xml'), profileText.indexOf('</plist>') + '</plist>'.length)
const team = /<key>TeamIdentifier<\/key>\s*<array>\s*<string>([A-Z0-9]+)<\/string>/.exec(profileXml)?.[1]
if (!team) throw new Error('The profile names no team.')
if (plistString({ xml: profileXml, key: 'application-identifier' }) !== `${team}.${BUNDLE_ID}`) throw new Error(`The profile is not for ${BUNDLE_ID}.`)
// The app signs in with Apple, and Apple refuses an entitlement that the profile does not grant.
if (!/<key>com\.apple\.developer\.applesignin<\/key>/.test(profileXml))
  throw new Error(`The profile "${PROFILE_NAME}" does not grant Sign in with Apple. Turn on the capability for ${BUNDLE_ID}, then make the profile again.`)

const work = mkdtempSync(join(tmpdir(), 'agentsplit-release-'))
chmodSync(work, 0o700)
try {
  const bundle = join(work, 'Payload', 'AgentSplit.app')
  cpSync(built, bundle, { recursive: true })
  writeFileSync(join(bundle, 'embedded.mobileprovision'), profileBytes)
  const entitlements = join(work, 'entitlements.plist')
  writeFileSync(
    entitlements,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>application-identifier</key><string>${team}.${BUNDLE_ID}</string>
  <key>com.apple.developer.team-identifier</key><string>${team}</string>
  <key>get-task-allow</key><false/>
  <key>com.apple.developer.applesignin</key><array><string>Default</string></array>
  <key>beta-reports-active</key><true/>
</dict>
</plist>
`,
  )
  // The PEM holds the private key, so it lives only in the mode-700 folder, and only while rcodesign runs.
  const pem = join(work, 'signing.pem')
  const certificate = env('DISTRIBUTION_CERTIFICATE').replace(/\s/g, '').replace(/(.{64})/g, '$1\n')
  writeFileSync(pem, `-----BEGIN CERTIFICATE-----\n${certificate.trimEnd()}\n-----END CERTIFICATE-----\n${env('DISTRIBUTION_PRIVATE_KEY').trim()}\n`, { mode: 0o600 })
  try {
    await nixTool({ pkg: 'rcodesign', command: ['rcodesign', 'sign', '--pem-file', pem, '--entitlements-xml-file', entitlements, bundle] })
  } finally {
    rmSync(pem)
  }
  const ipa = join(work, 'AgentSplit.ipa')
  await nixTool({ pkg: 'zip', command: ['zip', '-qrX', ipa, 'Payload'], cwd: work })

  const size = statSync(ipa).size
  console.log(`Uploading AgentSplit ${version} (${build}), ${size} bytes`)
  const upload = await api({
    method: 'POST',
    path: '/v1/buildUploads',
    answer: One({}),
    body: {
      data: {
        type: 'buildUploads',
        attributes: { cfBundleShortVersionString: version, cfBundleVersion: build, platform: 'IOS' },
        relationships: { app: { data: { type: 'apps', id: app.id } } },
      },
    },
  })
  const Operation = Schema.Struct({
    method: Schema.String,
    url: Schema.String,
    offset: Schema.Number,
    length: Schema.Number,
    requestHeaders: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })))),
  })
  const file = await api({
    method: 'POST',
    path: '/v1/buildUploadFiles',
    answer: One({ uploadOperations: Schema.Array(Operation) }),
    body: {
      data: {
        type: 'buildUploadFiles',
        attributes: { fileName: basename(ipa), fileSize: size, assetType: 'ASSET', uti: 'com.apple.ipa' },
        relationships: { buildUpload: { data: { type: 'buildUploads', id: upload.data.id } } },
      },
    },
  })
  const bytes = readFileSync(ipa)
  const operations = file.data.attributes.uploadOperations
  for (const [index, operation] of operations.entries()) {
    // The URLs are pre-signed, so a part carries no Authorization header.
    // A transport error names the URL, and its signature lets anyone write the part, so it says only its kind.
    const response = await fetch(operation.url, {
      method: operation.method,
      headers: Object.fromEntries((operation.requestHeaders ?? []).map((h) => [h.name, h.value])),
      body: bytes.subarray(operation.offset, operation.offset + operation.length),
      signal: AbortSignal.timeout(300_000),
    }).catch((error: Error) => {
      throw new Error(`Part ${index + 1} of ${operations.length} could not be sent (${error.name}${'code' in error ? ` ${String(error.code)}` : ''}).`)
    })
    if (!response.ok) throw new Error(`Part ${index + 1} of ${operations.length} failed with ${response.status}.`)
    console.log(`Sent part ${index + 1} of ${operations.length}`)
  }
  await api({
    method: 'PATCH',
    path: `/v1/buildUploadFiles/${file.data.id}`,
    answer: One({}),
    body: { data: { type: 'buildUploadFiles', id: file.data.id, attributes: { uploaded: true } } },
  })

  // Apple reads the ipa for a few minutes; the build appears in the list once it has.
  // The build is uploaded by now, so a failed read of its state does not stop the wait: App Store
  // Connect has answered one such read with 401 to a valid token. Three failed reads in a row do.
  const deadline = Date.now() + 30 * 60_000
  let failedReads = 0
  for (;;) {
    const builds = await api({
      method: 'GET',
      path: `/v1/builds?filter[app]=${app.id}&filter[version]=${build}&filter[preReleaseVersion.version]=${version}&fields[builds]=version,processingState`,
      answer: List({ processingState: Schema.String }),
    }).then(
      (answer) => {
        failedReads = 0
        return answer
      },
      (error: Error) => {
        failedReads += 1
        if (failedReads === 3) throw error
        console.log(`Reading the state of build ${build} failed (${error.message.slice(0, 120)}); trying again.`)
        return { data: [] }
      },
    )
    const state = builds.data[0]?.attributes.processingState ?? 'NOT_LISTED_YET'
    console.log(`Build ${build}: ${state}`)
    if (state === 'VALID') break
    if (state === 'INVALID' || state === 'FAILED') throw new Error(`App Store Connect marked build ${build} ${state}.`)
    if (Date.now() > deadline) throw new Error(`Build ${build} was still processing after 30 minutes.`)
    await Bun.sleep(30_000)
  }
} finally {
  rmSync(work, { recursive: true })
}
