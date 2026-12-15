import XCTest
@testable import AgentSplit

/// A haptic that does not play fails silently: a second save in a row, or a
/// conflict that buzzes like a plain failure, looks fine on the Simulator.
final class HapticsTests: XCTestCase {
    func testTheSameHapticTwiceIsTwoReports() {
        let first = HapticEvent.after(nil, .success)
        let second = HapticEvent.after(first, .success)
        XCTAssertNotEqual(first, second, "SwiftUI plays a sensory feedback only when its trigger changes")
        XCTAssertEqual(second.haptic, .success)
    }

    func testAConflictWarnsAndAnyOtherFailureFails() {
        XCTAssertEqual(Haptic.of(Failure(kind: .conflict, message: "", declared: nil)), .warning)
        XCTAssertEqual(Haptic.of(Failure(kind: .refused, message: "", declared: nil)), .failure)
        XCTAssertEqual(Haptic.of(Failure(kind: .unknown, message: "", declared: nil)), .failure)
        XCTAssertEqual(Haptic.of(nil), .failure)
    }
}
