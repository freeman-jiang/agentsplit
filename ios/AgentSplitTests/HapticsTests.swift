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

    /// An editor reports one outcome per save: an outcome succeeds, and a failed save warns on a conflict.
    func testAnEntrySaveReportsItsOutcome() {
        let conflict = Failure(kind: .conflict, message: "", declared: nil)
        XCTAssertEqual(Haptic.of(EntryWrite.Outcome.saved, failure: nil), .success)
        XCTAssertEqual(Haptic.of(EntryWrite.Outcome?.none, failure: conflict), .warning)
        XCTAssertEqual(Haptic.of(EntryWrite.Outcome?.none, failure: nil), .failure)
    }

    /// A delete or a settings write that meets a newer revision warns, as a save does.
    func testAnyOtherWriteMapsItsError() {
        XCTAssertEqual(Haptic.of(error: nil), .success)
        XCTAssertEqual(Haptic.of(error: Failure(kind: .conflict, message: "", declared: nil)), .warning)
        XCTAssertEqual(Haptic.of(error: CancellationError()), .failure)
    }
}
