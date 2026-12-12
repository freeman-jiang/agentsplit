# AgentSplit for iPhone

The SwiftUI app targets iOS 17.4 or later. It uses the existing AgentSplit service. Each group has an expense list, a payment history and balances by currency. The editor supports multiple payers, refunds and all four split modes.

## Run with sample data

1. Open `AgentSplit.xcodeproj` in Xcode.
2. Select the AgentSplit scheme and an iPhone Simulator.
3. Add `-sample` to the Run action's launch arguments.
4. Run the Debug build.

Sample mode fixes the date at December 12, 2026. It creates three groups in memory. The account menu resets the sample. Relaunching also resets it. Add `-fail-save` to make the first save fail before it changes the ledger.

Sample mode does not read the Keychain or contact the server. Release builds exclude the sample store and its resources.

## Test

1. Select an iPhone Simulator.
2. Run **Product → Test**.

The unit tests compare the calculated shares with responses from a local server that held synthetic data. The UI tests launch in sample mode and attach screenshots to the test report. The test suite needs no account.

Run the server contract test from the repository root in the development shell. Use the isolated test database described in [Building AgentSplit](../docs/BUILDING.md).

```sh
bun run test -- test/db/ios-ledger.test.ts
```

## Connect an account

Without `-sample`, the app connects to **agentsplit.net**. Saved changes affect the real ledger. Use sample mode for development and screenshots.

The system authentication sheet opens the existing OAuth flow. The app registers a public native client and uses PKCE with the callback `net.agentsplit.ios:/oauth/callback`. It stores the rotating refresh token in the device Keychain. Disconnect removes the local credential. Account settings on the website can revoke the connection.

The app calls the existing tools at `/api/mcp`. The server records changes with its agent source. The app uses each participant binding and keeps each currency separate. It uses one ID per new draft and the current revision for an edit or deletion. Check the saved version after an uncertain response.

Use the website for invitations, membership changes, private expenses, receipts, recurring schedules and exports. Editing an expense preserves attached receipts and the schedule.

## Update the shared rules

Xcode uses the checked-in resources. JavaScriptCore runs only local calculation code. SwiftUI owns every screen and control.

1. Change the rules in the shared TypeScript modules.
2. Run `bun scripts/build-ios.ts` from the repository root in the development shell.
3. Run `bun scripts/build-ios.ts --check` to verify both resources.
4. Run the contract test and the Xcode suite.

`Ledger.js` uses the web editor's validation, allocation and row figures. The Debug resource `Sample.js` uses the server's balance and settlement functions. The sample currency and category data come from `get_reference_data`.

The app uses the existing mark and Geist Serif font. See [the font license](AgentSplit/OFL.txt) and [the Effect license](Effect-LICENSE.txt).
