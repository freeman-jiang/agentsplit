# Client compatibility

An installed iPhone app can be months older than the server. People update late, and some never update. The web client ships with the server, but each App Store build stays in use until it is no longer supported. This document gives the rules for changing the API while old builds exist, how CI enforces them, and the release practice. Read it before you change `src/shared/api`, the RPC envelope, the auth routes or the session cookie.

## Rules

A released build decodes answers with the Swift types of its own `Contract.swift`, and it sends payloads of its own shape. Each rule below keeps that build working.

### Allowed at any time

- Add a procedure.
- Add a field to an answer, required or optional. A build ignores keys that it does not know.
- Add a value to a value list in an answer (a currency, a kind, a role). The app decodes value lists as open types (`RawRepresentable` structs), and it reads a currency that it does not know from `reference.get`.
- Add a kind to a union in an answer, or a new declared error. Both decode as `unknown`. A screen shows an unknown error as "no answer".
- Add an optional field to a payload. Its default must keep the behavior that a build without the field expects.
- Accept more in a payload: a new value in a list, a longer length limit, a field that becomes optional.

### Allowed only as expand and contract

Use these steps to rename, retype or remove something that a supported build uses ([Parallel Change](https://martinfowler.com/bliki/ParallelChange.html)):

1. **Expand.** Add the new procedure, field or value next to the old one. The server serves both.
2. **Migrate.** Ship an app build that uses only the new one.
3. **Contract.** Remove the old one only after a reviewed change deleted the frozen contract of every build that uses it from `ios/contracts/` (see "Change the supported builds").

These changes need the three steps:

- Remove or rename a procedure, a field, a value or a union kind, also an optional or nullable answer field and a declared error. A build reads a missing optional field as nil, so a rename fails in silence: a page cursor that is always nil ends the list after its first page.
- Change the type of a field, also from integer to decimal number.
- Make an answer field nullable, or make a required answer field optional.
- Make a payload field required, or add a required payload field.
- Remove a value from a list that a build sends, or tighten a length or size limit on a payload.

### Never allowed

- Change the format of an existing value: dates (`YYYY-MM-DD`), times (ISO 8601 in UTC), decimal amounts as exact strings in major units, IDs. The type stays a string, so no check finds the change, and the app's bundled rules (`Ledger.js`) read the old format. Add a new field instead. A date or time that the bundle cannot read shows as the server's raw text, so the app does not stop, but the screen is wrong.
- Change what an existing value means, such as the sign of a net balance or the unit of an amount.
- Change the RPC envelope: the request body that `Client.swift` sends, and the `Exit`, `Success`, `Failure` and `Fail` shapes that it reads. `test/db/rpc-envelope.test.ts` holds them.
- Rename the session cookie, or change `BETTER_AUTH_SECRET` (AUTH.md). Every installed app keeps its session cookie by name.
- Move the API off the base URL in a released `Info.plist` (`https://agentsplit.net`), or refuse the app's `Origin`.
- Answer a released build's call with a failure that the contract does not declare. The app words it as "the server did not answer", which invites a retry that cannot work.

## The CI check

`test/ios-compat.test.ts` runs in `bun run test`, so every pull request runs it.

- `ios/contracts/<build number>.json` is the frozen contract of one released build: the procedures that the app's own Swift code calls (`Api.Rpc.<Name>`), with the shape of each payload, answer and error. `scripts/ios-compat.ts` reads the shapes from the same JSON Schema as the Swift generator (`scripts/ios-schema.ts`). Web-only procedures are not frozen, so the web can change them freely.
- The test compares today's contract with each frozen build, in two directions. Today's payload schemas must accept everything that the build sent. The build's decoders must read everything that today's server answers, with the tolerance of the generated Swift: unknown keys, new values of a value list and new union kinds pass; a removed field, value or kind, a new null, a changed literal or a changed type fails.
- A failure names the procedure, the path and the change, such as `expenses.list answer.expenses[].title: removed, and this build needs it`.
- The check sees types, fields, value lists, and length, size and range limits. It cannot see a pattern, a custom check or the range of a `Schema.Number` (`Schema.Number.check(...)`), because Effect's JSON Schema leaves them out. The range of a `Schema.Int` is in it. The check also cannot see a format or a meaning. The rules above still apply to all of these.
- The reader fails on a JSON Schema keyword that it does not know, so a new form from an upgrade of `effect` stops the check instead of passing it.
- `ios/contracts/1.json` is the contract of the TestFlight builds before this check, frozen from `main`.

When the check fails, do not change the frozen file. Follow expand and contract instead.

## Version gate

The version gate ends the support of an old build in a controlled way. Without it, the only way to remove something that an old build uses is to wait until nobody runs that build.

### How it works

1. The app names its platform, version and build in three request headers (`CLIENT_HEADERS` in `src/shared/clients.ts`). `Client.authorize` in `Client.swift` sets them, so every RPC call and every request with the session cookie carries them. The sign-in requests, which have no session yet, and the Apple authorization-code request in `Session.sendAppleCode` carry none. A Debug build names no build (`Config.build`), because every Xcode build has the build number `1`. So no minimum gates a developer build or the UI tests, and the server neither refuses nor counts it.
2. The server reads them in one place, `AuthMiddlewareLive` (`clientOf` in `src/server/clients.ts`). A browser or an agent sends none. Headers that are not a known platform, a version and a build number count as none.
3. The server counts the RPC calls of each build from signed-in callers, and the hourly job logs the count: `Hourly job: RPC calls by app build in the last hour: ios 1.0 (1.261213.2200): 42`. Read this log before you raise the minimum.
4. Every RPC answer publishes the supported builds in its headers (`BUILD_HEADERS`): the minimum build, the recommended build and the App Store page. The values are the constants in `IOS_BUILDS`. A header is absent while its value is null.
5. The app reads these headers from each successful answer, and the bundle decides (`updatePrompt`). A build below the minimum shows only the update screen, with "Open the App Store" and "Check again". The app also asks again when it comes to the front, so a lowered minimum opens it without a relaunch. A build below the recommended build shows a prompt that the person can dismiss. The prompt comes back only for a newer recommended build.
6. The server also refuses every signed-in read and write of a build below the minimum, also without a session, so that the build is not sent to sign in first. `signedIn` in `src/server/rpc.ts` decides, from the build that the request names. It answers `Invalid` with the reason `update` and the update text. Every read and write declares `Invalid`, so the build shows that text even if its update screen did not open. `session.me` and the public reads still answer, so the app can start and show its update screen. A build from before the gate sends no headers, so the server cannot recognize it and never refuses it. Only the frozen contract (`ios/contracts/1.json`) protects those builds.

The values travel in headers, not in an answer body. Headers have no schema, so they work for every build, and also when a body does not decode. The app gets them with every call, without an extra request.

The gate cannot lock an app out by mistake. A missing, unreadable or unreachable value gates nothing. Only two readable build numbers, with the build below the minimum, show the update screen. The server compares the same way.

### Change the supported builds

1. Read the hourly census of the last weeks. Find the builds that people still use.
2. Set `recommended` in `IOS_BUILDS` to the newest build when its phased release is complete. Before that, people with automatic updates can still be on the old build.
3. Set `minimum` only to remove something that older builds need, or to stop a build with a harmful defect. Both values must be builds with a frozen contract, and `recommended` must not be below `minimum`.
4. Set `storeUrl` to the https address of the app's App Store page whenever `minimum` or `recommended` is set. `test/ios-compat.test.ts` checks steps 3 and 4 (`buildsProblems`).
5. The check keeps checking every frozen contract, also one below the minimum. To end the support of a build, delete its frozen contract in a reviewed change. Only then can the contract step of expand and contract remove what only that build used. A build from before the gate sends no headers, so the census cannot show whether people still use it. Delete `1.json` only when you accept that those builds can break.

## Release practice

1. Before each upload, freeze the build's contract: `bun scripts/ios-compat.ts freeze <build number>`. Commit `ios/contracts/<build number>.json`. `scripts/ios-release.ts` refuses a build without a frozen contract in the commit (`HEAD`) that matches the checkout. A staged or changed copy does not count.
2. Upload to TestFlight, and test the build there. A TestFlight build expires after 90 days ([TestFlight overview](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/)).
3. Submit each App Store update with phased release. Apple gives the update to 1, 2, 5, 10, 20, 50 and 100 percent of the people with automatic updates over 7 days, and the release can pause for 30 days in total ([Release a version update in phases](https://developer.apple.com/help/app-store-connect/update-your-app/release-a-version-update-in-phases/)). Anyone can still download the update by hand.
4. Keep the build number increasing across all versions, such as `1.261213.2200`.

## Sources

- Danilo Sato, [Parallel Change](https://martinfowler.com/bliki/ParallelChange.html) (expand and contract), martinfowler.com, 2014.
- Google, [AIP-180: Backwards compatibility](https://google.aip.dev/180): no new required request fields, no removed or renamed fields, no type changes, no change of a value's format, and care with new enum values in answers.
- Protocol Buffers, [Proto best practices](https://protobuf.dev/best-practices/dos-donts/): clients and servers never update at the same time; an enum needs a value for "unknown".
- Stripe, [APIs as infrastructure: future-proofing Stripe with versioning](https://stripe.com/blog/api-versioning): new endpoints and fields are safe; a removed or retyped field breaks a client.
- Swift Forums, [How to define "unfrozen" enums?](https://forums.swift.org/t/how-to-define-unfrozen-enums/51492) and [SE-0166: defaults for unmapped enums](https://forums.swift.org/t/se-0166-defaults-for-unmapped-enums/5673): an `unknown` case or a `RawRepresentable` struct for values that a newer server adds.
- Airbnb, [ResilientDecoding](https://github.com/airbnb/ResilientDecoding): lenient decoding for an evolving backend, with the errors kept for inspection.
- Siren, [Notify users when a new version of your app is available](https://github.com/ArtSabintsev/Siren): the three prompts (force, option, skip), and the warning that an App Store version lookup ignores phased release. AgentSplit uses the server's published builds instead of the App Store lookup.
- Apollo, [Schema checks](https://www.apollographql.com/docs/graphos/platform/schema-management/checks), and Pact, [Consumer version selectors](https://docs.pact.io/pact_broker/advanced_topics/consumer_version_selectors) (`deployedOrReleased`): check a server change against every client version that is still released.
