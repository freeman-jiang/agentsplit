# AgentSplit for iPhone

The SwiftUI app targets iOS 17.4 or later. It is a second client of the same server as the web app. It uses the same API, the same session and the same form rules, so a server change reaches both clients the same way.

## Design

The app shares three things with the web client. It copies none of them.

1. **The API.** The app calls `/api/rpc` with the web client's Effect RPC JSON protocol. `Generated/Contract.swift` holds a Swift type for every procedure, payload, answer and declared error in `src/shared/api`. `scripts/ios-contract.ts` writes it from the Effect schemas. A new value in a closed list (a currency, an activity type, a union member) decodes as an unknown value, so an older app keeps working. The client records each unknown value while it decodes an answer. Before it returns an answer with an unknown currency, it reads `reference.get` again and registers the currency in the bundle. The editor opens only entries whose kind, split mode and repeat rule the bundle supports (the `supported` bridge call).
2. **The form and display rules.** `Ledger.js` is the web client's own TypeScript, bundled by `scripts/build-ios.ts` from `scripts/ios-ledger.ts`. JavaScriptCore runs it. It holds the expense form state and its edits, the checks, the split preview, the RPC payload, the payment form, the money and balance texts, the expense row figures, the Log wording, the date headings and the error texts. `scripts/ios-bridge.ts` declares each call's types, and the Swift types come from those declarations. SwiftUI owns every screen and control.
3. **The session.** The app signs in with Apple or Google and gets a Better Auth session, like the web client. It sends the session cookie and the app's `Origin` on each request. The server treats it as the web client: the same checks, limits and history source.

The rules that stay in Swift are layout, navigation, the Keychain and receipt files. `Core/ReceiptFile.swift` checks a chosen PDF against the limits in `Contract.swift`, and `Client.uploadReceipt` sends it to `/api/receipts`, as the web form does. PDFKit draws the first page of a PDF receipt as its tile, and opens the file full screen.

### The contract changes must stay compatible

An installed app can be older than the server. [Client compatibility](../docs/CLIENT-COMPATIBILITY.md) gives the rules for a contract change, the CI check that holds each released build's frozen contract (`ios/contracts/`), and the release steps.

After a change to `src/shared/api`, the shared form rules or `LICENSE`, run `bun scripts/build-ios.ts` and commit the changed resources. CI runs `bun scripts/build-ios.ts --check`, which fails when they are stale. Account → Acknowledgements shows the bundled copy of `LICENSE` offline.

## Run against a local server

The app never needs the live service for development. Use the synthetic data in a development database ([Building AgentSplit](../docs/BUILDING.md)).

1. Start a development server whose `BASE_URL` is the address that the Simulator uses, such as `http://<dev host>:8790`. The server accepts a write only from its own origin, so the two must match.
2. Seed the database and write a test session cookie:

   ```sh
   DATABASE_URL=postgresql://postgres@127.0.0.1:5437/agentsplit_dev_<area> bun scripts/seed-synthetic.ts <cookie-file>
   ```

3. In Xcode, edit the Run action of the AgentSplit scheme. Set the environment variables `AGENTSPLIT_BASE_URL` to the server address and `AGENTSPLIT_SESSION_COOKIE` to the contents of the cookie file.
4. Run the Debug build on an iPhone Simulator.

Only Debug builds read these variables. Only Debug builds allow plain HTTP to local network hosts (`Info-Debug.plist`). Release builds use `AgentSplitBaseURL` in `Info.plist`, which is `https://agentsplit.net`.

A Debug build sends no build number to the server (`Config.build`), because every Xcode build has the build number `1`. So the version gate ([Client compatibility](../docs/CLIENT-COMPATIBILITY.md#version-gate)) never shows the update screen in a Debug build or in the UI tests, whatever minimum the server publishes. To try the update screen, run a Release build with a build number below the minimum.

## Test

The unit tests need no server. They decode answers that a local server gave for synthetic data (`AgentSplitTests/Fixtures`) and run every bridge call.

The UI tests run the main flows against a local server: a new group, all four split modes, several payers, a refund, balances, a suggested payment, an edit, a delete, a PDF receipt, the Log and the stats. They attach a screenshot of each step. Pass the server and the session to the test runner:

```sh
TEST_RUNNER_AGENTSPLIT_BASE_URL=http://<dev host>:8790 \
TEST_RUNNER_AGENTSPLIT_SESSION_COOKIE="$(cat <cookie-file>)" \
xcodebuild test -project ios/AgentSplit.xcodeproj -scheme AgentSplit \
  -destination 'platform=iOS Simulator,name=iPhone 16 Pro' -skip-testing:AgentSplitUITests/SignOutJourney
```

`ReceiptJourney` uploads a PDF, so the server needs working receipt storage (`S3_UPLOAD_*` in [Building AgentSplit](../docs/BUILDING.md#dev-server)). With placeholder storage settings, that journey fails with the server's answer.

`SignOutJourney` ends the session, so run it last, on its own, with `-only-testing:AgentSplitUITests/SignOutJourney`.

The server test runs the bundle against an isolated server, through the web RPC. Run it from the repository root in the development shell:

```sh
bun run test -- test/db/ios-ledger.test.ts
```

## Google sign-in

Sign-in needs a Google Auth Platform client of type **iOS** for the bundle ID `net.agentsplit.ios`, in the same Google project as the web client.

1. Pass the client ID to the build as the setting `GOOGLE_IOS_CLIENT_ID`. `Info.plist` and `Info-Debug.plist` read it into `GoogleIOSClientID`, so the ID is not in the repository.
2. Set `GOOGLE_IOS_CLIENT_ID` on the server to the same ID (DEPLOYMENT.md). The server then accepts Google ID tokens for that client.

The app opens Google in the system authentication sheet with PKCE. It sends the ID token to `/api/auth/sign-in/social` and keeps the session cookie in the Keychain, for this device only. The sheet returns on the client's reversed-ID scheme, so the app registers no URL type. Without a client ID, the sign-in button says that sign-in is not set up.

## Sign in with Apple

The app shows the Apple button only when the server lists Apple in `reference.get` (the `signInProviders` bridge call, the web's own rule). The sign-in screen reads the reference data before a session exists. Without an answer, or from a server older than the field, it shows only Google, so the app never shows a button that cannot work. App Store review asks for the Apple button next to Google sign-in, so the server needs Apple on before a public release. The app uses `AuthenticationServices` and asks for the name and the email.

1. Turn on the Sign in with Apple capability for `net.agentsplit.ios` in the Apple Developer account, then make the App Store profile again. `scripts/ios-release.ts` adds the entitlement `com.apple.developer.applesignin` and stops if the profile does not grant it.
2. Set the five `APPLE_*` settings on the server (DEPLOYMENT.md). `APPLE_APP_BUNDLE_ID` is the bundle ID, so the server accepts the app's ID tokens. Without them, the app shows no Apple button.

The sign-in has these steps:

1. The app makes a random nonce and sends its SHA-256 to Apple.
2. It posts the ID token, the raw nonce and the name to `/api/auth/sign-in/social`. The server hashes the nonce and compares it. Apple sends the name only at the first sign-in, so the Keychain keeps it with the Apple user ID until the server accepts a sign-in. The app sends a kept name only with the same Apple user.
3. In its own task, so the sign-in does not wait, it posts the authorization code to `/api/auth/apple/authorization-code`. The server trades the code for a refresh token and revokes it when the account is deleted. Without an answer, or after a server error, the app tries again after 3 and 10 seconds; Apple's code lasts five minutes. A refusal is final. A failure does not stop the sign-in, and the app logs it. Without a refresh token the server cannot revoke, so the deletion answer says so, and the app then shows how to stop Sign in with Apple in the Apple Account settings.
4. It keeps the Apple user ID in the Keychain with the session. At each launch it asks Apple for the credential state, and it signs out when the state is revoked or not found. It also signs out when Apple posts `credentialRevokedNotification` while the app runs.

`ios/AgentSplit.entitlements` grants the same entitlement to Xcode builds. A device build needs a profile that grants the capability.

## Release

The App Store build has the bundle ID `net.agentsplit.ios` and the App Store profile "AgentSplit App Store". `scripts/ios-release.ts` signs an unsigned build and uploads it to TestFlight. The build comes from Linux with xtool, or from a Mac with Xcode. The distribution key never goes to the Mac.

### Build on Linux (aarch64)

xtool builds the Xcode project, but Apple's asset compiler (`actool`) runs only on macOS. So a Mac compiles the asset catalog once with `ios/release/compile-assets`, and `ios/release/Assets` holds the result. Run that script again on a Mac when `ios/AgentSplit/Assets.xcassets` changes, and commit its output.

1. Commit every change in `ios/`. The build uses the committed folder.
2. From the repository root, run `bun scripts/ios-package.ts <build number> <output folder>` with `GOOGLE_IOS_CLIENT_ID` in the environment. Give each upload a new build number, such as `1.261213.2200`. The script builds with the flake's `xtool` (`nix/xtool.nix`), adds the compiled catalog, and writes the icon keys, the Xcode version, the build number and the client ID. Before the first build, install xtool's Darwin SDK from an Xcode download: `"$(nix build --no-link --print-out-paths .#xtool)/bin/xtool" sdk install <path to Xcode .xip>`.
3. Sign and upload `<output folder>/AgentSplit.app` (below).

The flake's `xtool` is xtool 2, which differs from xtool 1 in two ways that matter on a shared machine:

- xtool 2 deletes the Darwin SDK of xtool 1 in `~/.swiftpm/swift-sdks`, and setting `HOME` does not stop it. The wrapper in `nix/xtool.nix` puts private folders over `~/.swiftpm`, `~/.config/xtool` and `~/.cache/xtool`, in `$AGENTSPLIT_XTOOL_HOME` (default `~/.local/state/agentsplit-xtool`). Never run xtool 2 outside this wrapper on a machine where another project uses xtool 1.
- xtool 2 writes the whole process environment into its error lines. The wrapper starts xtool with an empty environment. Do not print or share xtool's logs from a run outside the wrapper.

### Build on a Mac

1. Build the Release app for devices. Give each upload a new build number:

   ```sh
   xcodebuild build -project ios/AgentSplit.xcodeproj -scheme AgentSplit -configuration Release \
     -destination 'generic/platform=iOS' -derivedDataPath <build folder> \
     CODE_SIGNING_ALLOWED=NO INFOPLIST_OUTPUT_FORMAT=xml \
     CURRENT_PROJECT_VERSION=<build number> GOOGLE_IOS_CLIENT_ID=<the iOS client ID>
   ```

2. Copy `<build folder>/Build/Products/Release-iphoneos/AgentSplit.app` to the machine that holds the keys.

### Sign and upload

Check the data types and purposes in `AgentSplit/PrivacyInfo.xcprivacy` against the app and server before release. The manifest does not publish the App Store privacy details. Update them separately in App Store Connect.

1. Freeze the build's contract: `bun scripts/ios-compat.ts freeze <build number>`, and commit `ios/contracts/<build number>.json` ([Client compatibility](../docs/CLIENT-COMPATIBILITY.md)). The release script stops without it.
2. From the repository root, run `bun scripts/ios-release.ts <path to AgentSplit.app>` with `ASC_KEY_ID`, `ASC_ISSUER` and `ASC_KEY` (an App Store Connect API key), and `DISTRIBUTION_CERTIFICATE` (base64 DER) and `DISTRIBUTION_PRIVATE_KEY` (PEM) of the Apple Distribution certificate in the environment. The script checks the bundle ID, the server and the client ID. It embeds the profile, signs with `rcodesign`, uploads with the build upload API, and waits until App Store Connect marks the build valid.
3. The TestFlight group "Internal" has access to every build, so its testers get each valid build.

Apple's API cannot create an App Store Connect app record, so the record is created once on the website (Apps, +, New App). Until it exists, the script stops before it signs.

## What the web has that the phone does not yet

- Photos as new receipts. The phone attaches PDF files from Files to an expense, and shows and removes every receipt of an expense. A payment shows and keeps its receipts, but its form has no controls for them.
- Private (ungrouped) expenses, and the dashboard feed across groups.
- Joining a group from an invitation link, member roles, and linking a member to a person.
- Exports, the full statistics page, the history views, API keys and agent connections.

The app uses the existing mark, and sets its text in Geist Sans and its titles in Geist Serif, as the web does. `scripts/ios-package.ts` and `scripts/ios-release.ts` stop when a font that `UIAppFonts` lists is not in the app. See [the font license](AgentSplit/OFL.txt).
