import XCTest
@testable import AgentSplit

/// test/ios-bundle.test.ts covers the bridge rules (the Apple button and the deletion notice).
@MainActor final class AppleSignInTests: XCTestCase {
    /// A name that a failed first sign-in saved goes only with the same Apple user.
    func testASavedNameGoesOnlyWithItsAppleUser() {
        let saved = AppleName.Pending(user: "apple-user-a", name: AppleName(firstName: "Ana", lastName: "Example"))
        XCTAssertEqual(AppleName.pending(saved, for: "apple-user-a"), saved.name)
        XCTAssertNil(AppleName.pending(saved, for: "apple-user-b"))
        XCTAssertNil(AppleName.pending(nil, for: "apple-user-a"))
    }

    /// A blank part of Apple's name is no name, so it never replaces a saved one.
    func testABlankNamePartCountsAsMissing() {
        var components = PersonNameComponents()
        components.givenName = "  "
        components.familyName = " Example "
        XCTAssertEqual(AppleName.of(components), AppleName(firstName: nil, lastName: "Example"))
        components.familyName = ""
        XCTAssertEqual(AppleName.of(components), AppleName(firstName: nil, lastName: nil))
        XCTAssertEqual(AppleName.of(nil), AppleName(firstName: nil, lastName: nil))
    }

    /// The code exchange tries again after no answer or a server error, never after a refusal.
    func testTheCodeExchangeRetriesOnlyWhatCanSucceedLater() {
        XCTAssertTrue(Session.retriesAppleCode(status: nil))
        XCTAssertTrue(Session.retriesAppleCode(status: 502))
        XCTAssertFalse(Session.retriesAppleCode(status: 400))
        XCTAssertFalse(Session.retriesAppleCode(status: 403))
    }
}
