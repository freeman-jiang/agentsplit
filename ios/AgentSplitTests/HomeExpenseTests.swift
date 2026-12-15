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
        XCTAssertEqual(ExpenseSelection.initial([a], recent: "b", hasMore: true), "b")
        XCTAssertNil(ExpenseSelection.initial([], recent: "b", hasMore: true))
    }

    func testSwitchHidesTheOldGroupAndRejectsLateSuccessAndFailure() async throws {
        RecordedServer.requests = []
        RecordedServer.answers = [:]
        RecordedServer.headers = [:]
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
        selection.select("another")
        selection.finish(selection.request, with: .success(group))
        XCTAssertNil(selection.group)
        XCTAssertNotNil(selection.failure)
    }

    func testAnInvalidRetryCannotClearAnUnconfirmedCreate() async {
        RecordedServer.requests = []
        RecordedServer.headers = [:]
        RecordedServer.gate = nil
        RecordedServer.answers = ["expenses.create": "no-response", "expenses.detail": "no-response"]
        defer { RecordedServer.answers = [:] }
        let client = Client(base: URL(string: "http://localhost:8790")!, cookie: "test", protocols: [RecordedServer.self])
        let write = EntryWrite(groupId: "group", entry: .create(expenseId: "new"))
        let input = Api.ExpenseInput(kind: .expense, title: "Museum", notes: "", categoryId: 0, expenseDate: "2026-12-01",
            currency: .usd, amount: "24", payers: [.init(participantId: "a", amount: "24")], splitMode: .evenly,
            shares: [.init(participantId: "b", weight: "1")], recurrence: .none)
        _ = await write.submit(input, client: client)
        XCTAssertEqual(RecordedServer.requests.count, 2)
        XCTAssertEqual(write.failure?.kind, .unknown)
        write.clearFailure()
        XCTAssertTrue(write.unconfirmed)
        XCTAssertEqual(write.failure?.kind, .unknown)
    }

    func testPageFailureKeepsTheDirectoryAndRetryUsesTheSameOffset() async throws {
        RecordedServer.requests = []
        RecordedServer.headers = [:]
        RecordedServer.gate = nil
        RecordedServer.answers = [:]
        defer { RecordedServer.answers = [:] }
        let client = Client(base: URL(string: "http://localhost:8790")!, cookie: "test", protocols: [RecordedServer.self])
        var first = try await client.call(Api.Rpc.GroupsDirectory.self, .init(offset: 0))
        first.nextOffset = 100
        let before = first
        var paging = DirectoryPaging.refreshing
        XCTAssertTrue(paging.busy)
        paging = .idle
        RecordedServer.answers["groups.directory"] = "no-response"
        let failed = await DirectoryPaging.read(from: 100, client: client)
        paging = failed.apply(to: &first)
        XCTAssertNotNil(paging.failure)
        XCTAssertFalse(paging.busy)
        XCTAssertEqual(first, before)
        RecordedServer.answers = [:]
        let retry = await DirectoryPaging.read(from: 100, client: client)
        paging = retry.apply(to: &first)
        XCTAssertNil(paging.failure)
        XCTAssertNil(first.nextOffset)
        XCTAssertEqual(first.groups, before.groups)
        XCTAssertEqual(first.totals, before.totals)
    }
}
