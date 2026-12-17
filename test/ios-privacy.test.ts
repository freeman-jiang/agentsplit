// The iPhone app's privacy manifest (PrivacyInfo.xcprivacy) must list each type of data that
// the app sends and the server keeps. Xcode builds its privacy report from the list, and a
// missing, misspelled or changed entry gives a wrong report without an error. So this test pins
// the exact list. Change it together with the manifest and the App Store privacy details.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'

// Each type is linked to the account, not used for tracking, and used only for App Functionality.
const COLLECTED = [
  'Name', // sign-in, the display name and participant names
  'EmailAddress', // sign-in and invitations
  'UserID', // the Apple or Google account ID
  'PurchaseHistory', // each expense's vendor, date, title and amount
  'OtherFinancialInfo', // amounts, payments and who owes whom
  'OtherUserContent', // group names, titles and notes
  'OtherDataTypes', // the IP address and user agent that each session keeps
]

const entry = (type: string) =>
  `<dict><key>NSPrivacyCollectedDataType</key><string>NSPrivacyCollectedDataType${type}</string>` +
  '<key>NSPrivacyCollectedDataTypeLinked</key><true/><key>NSPrivacyCollectedDataTypeTracking</key><false/>' +
  '<key>NSPrivacyCollectedDataTypePurposes</key><array><string>NSPrivacyCollectedDataTypePurposeAppFunctionality</string></array></dict>'

test('the privacy manifest declares no tracking and exactly the collected data types', () => {
  const manifest = readFileSync(join(import.meta.dirname, '../ios/AgentSplit/PrivacyInfo.xcprivacy'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
  expect(manifest).toContain('<key>NSPrivacyTracking</key><false/><key>NSPrivacyTrackingDomains</key><array/>')
  // The entries are flat dicts, so each one ends at the first </dict>.
  const list = /<key>NSPrivacyCollectedDataTypes<\/key><array(?:\/>|>((?:<dict>.*?<\/dict>)*)<\/array>)/.exec(manifest)
  expect(list, 'NSPrivacyCollectedDataTypes must be an array of dicts').not.toBeNull()
  expect((list?.[1]?.match(/<dict>.*?<\/dict>/g) ?? []).sort()).toEqual(COLLECTED.map(entry).sort())
})
