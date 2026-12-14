import XCTest
@testable import AgentSplit

/// The sign-in screen once had one flag for both buttons, and only the Google button drew it: an
/// Apple sign-in showed progress on Google. Each provider's sign-in now owns the progress.
@MainActor final class SignInProgressTests: XCTestCase {
    func testAnAppleSignInShowsProgressOnAppleOnlyAndClearsWhenItEnds() async {
        let progress = SignInProgress()
        var seen: Api.SignInProvider?
        let started = await progress.run(.apple) { seen = progress.pending }
        XCTAssertTrue(started)
        XCTAssertEqual(seen, .apple)
        XCTAssertNotEqual(seen, .google)
        XCTAssertNil(progress.pending)
    }

    func testAGoogleSignInShowsProgressOnGoogleOnly() async {
        let progress = SignInProgress()
        var seen: Api.SignInProvider?
        await progress.run(.google) { seen = progress.pending }
        XCTAssertEqual(seen, .google)
        XCTAssertNil(progress.pending)
    }

    /// Session turns a refusal or a timeout into a message, so a failed sign-in also returns and clears.
    func testNoSecondSignInStartsWhileOneRuns() async {
        let progress = SignInProgress()
        var second: Bool?
        await progress.run(.apple) {
            second = await progress.run(.google) { XCTFail("Google started during the Apple sign-in") }
            XCTAssertEqual(progress.pending, .apple)
        }
        XCTAssertEqual(second, false)
        XCTAssertNil(progress.pending)
        let afterwards = await progress.run(.google) {}
        XCTAssertTrue(afterwards)
    }
}
