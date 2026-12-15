import XCTest
@testable import AgentSplit

@MainActor final class HomeExpenseTests: XCTestCase {
    func testDefaultUsesAnAvailableRecentGroupOnly() {
        let a = Api.DirectoryGroup(id: "a", slug: nil, name: "First", participantCount: 1, createdAt: "")
        let b = Api.DirectoryGroup(id: "b", slug: nil, name: "Second", participantCount: 2, createdAt: "")
        XCTAssertNil(ExpenseSelection.initial([], recent: "a"))
        XCTAssertEqual(ExpenseSelection.initial([a], recent: "gone"), "a")
        XCTAssertEqual(ExpenseSelection.initial([a, b], recent: "b"), "b")
        XCTAssertEqual(ExpenseSelection.initial([a, b], recent: "gone"), "a")
    }

    func testSwitchHidesTheOldGroupAndRejectsLateSuccessAndFailure() async throws {
        RecordedServer.requests = []
        RecordedServer.answers = [:]
        RecordedServer.gate = nil
        let client = Client(base: URL(string: "http://localhost:8790")!, cookie: "test", protocols: [RecordedServer.self])
        var selection = ExpenseSelection("syn-household")
        let first = selection.request
        let group = try await selection.read(client)
        XCTAssertEqual(RecordedServer.requests.count, 1)
        selection.finish(first, with: .success(group))
        XCTAssertEqual(selection.group?.id, group.id)
        selection.select("second")
        let second = selection.request
        XCTAssertNil(selection.group)
        selection.finish(first, with: .success(group))
        XCTAssertNil(selection.group)
        selection.select(group.id)
        selection.finish(second, with: .failure(Failure(kind: .unknown, message: "late", declared: nil)))
        selection.finish(first, with: .success(group))
        XCTAssertNil(selection.failure)
        XCTAssertNil(selection.group)
        let current = selection.request
        selection.finish(current, with: .failure(Failure(kind: .unknown, message: "offline", declared: nil)))
        XCTAssertEqual(selection.failure, "offline")
        selection.select(group.id)
        XCTAssertNil(selection.failure)
        selection.finish(selection.request, with: .success(group))
        XCTAssertEqual(selection.group?.participantId, group.participantId)
    }
}
