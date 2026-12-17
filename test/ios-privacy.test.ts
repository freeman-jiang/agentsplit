// Check the plist values that Xcode uses. Keep them in sync with the App Store privacy details.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Schema } from 'effect'
import { expect, test } from 'vitest'

const LINKED = [
  'Name', // sign-in, the display name and participant names
  'EmailAddress', // sign-in and invitations
  'UserID', // the Apple or Google account ID
  'PhotosorVideos', // the link to the Google profile image
  'PurchaseHistory', // each expense's vendor, date, title and amount
  'OtherFinancialInfo', // amounts, payments and who owes whom
  'OtherUserContent', // group names, titles and notes
  'OtherDataTypes', // session IP address and user agent, and IP rate limits
]

const entry = ({ type, linked }: { type: string; linked: boolean }) => ({
  NSPrivacyCollectedDataType: `NSPrivacyCollectedDataType${type}`,
  NSPrivacyCollectedDataTypeLinked: linked,
  NSPrivacyCollectedDataTypeTracking: false,
  NSPrivacyCollectedDataTypePurposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'],
})

test('the iPhone privacy report covers account data, build counts and the reason for UserDefaults', () => {
  const file = join(import.meta.dirname, '../ios/AgentSplit/PrivacyInfo.xcprivacy')
  // A plist reader can silently discard one of two values with the same key.
  expect(readFileSync(file, 'utf8').match(/<key>NSPrivacyCollectedDataTypes<\/key>/g)).toHaveLength(1)
  // Use the same plist reader as scripts/ios-package.ts.
  const json = execFileSync('nix', ['shell', '--inputs-from', '.', 'nixpkgs#libplist', '-c', 'plistutil', '-i', file, '-f', 'json'], {
    encoding: 'utf8',
    timeout: 60_000,
  })
  const manifest = Schema.decodeUnknownSync(Schema.JsonObject)(JSON.parse(json))
  const collected = [
    ...LINKED.map((type) => entry({ type, linked: true })),
    // clientCensus keeps a count per build, without account or device identifiers.
    entry({ type: 'OtherUsageData', linked: false }),
  ]
  expect(manifest['NSPrivacyCollectedDataTypes']).toHaveLength(collected.length)
  expect(manifest).toEqual({
    NSPrivacyTracking: false,
    NSPrivacyTrackingDomains: [],
    NSPrivacyCollectedDataTypes: expect.arrayContaining(collected),
    NSPrivacyAccessedAPITypes: [{ NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryUserDefaults', NSPrivacyAccessedAPITypeReasons: ['CA92.1'] }],
  })
}, 65_000)
