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

function keyCount(value: Schema.Json): number {
  if (value === null || typeof value !== 'object') return 0
  const children: readonly Schema.Json[] = Object.values(value)
  return children.reduce<number>((sum, child) => sum + keyCount(child), Array.isArray(value) ? 0 : children.length)
}

test('the iPhone privacy report covers account data, build counts and the reason for UserDefaults', () => {
  const file = join(import.meta.dirname, '../ios/AgentSplit/PrivacyInfo.xcprivacy')
  const json = execFileSync('plistutil', ['-i', file, '-f', 'json'], { encoding: 'utf8', timeout: 5000 })
  const manifest = Schema.decodeUnknownSync(Schema.JsonObject)(JSON.parse(json))
  // A plist reader can silently discard a duplicate key in any dictionary.
  const xml = readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
  expect(xml.match(/<key>/g)).toHaveLength(keyCount(manifest))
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
})
