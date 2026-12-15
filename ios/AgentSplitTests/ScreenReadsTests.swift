import XCTest
@testable import AgentSplit

@MainActor final class ScreenReadsTests: XCTestCase {
    private let id = "syn-household"
    private var client: Client!

    override func setUp() async throws {
        RecordedServer.requests = []
        RecordedServer.answers = [:]
        RecordedServer.headers = [:]
        RecordedServer.gate = nil
        client = Client(base: URL(string: "http://localhost:8790")!, cookie: "test", protocols: [RecordedServer.self])
    }

    private func assertOnePost(_ tags: [String]) throws {
        XCTAssertEqual(RecordedServer.requests.count, 1)
        let data = try XCTUnwrap(RecordedServer.requests.first?.httpBody)
        let calls = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        XCTAssertEqual(calls.compactMap { $0["tag"] as? String }.sorted(), tags.sorted())
    }

    func testOpenGroupIncludesTheVisiblePageOnly() async throws {
        for tab in GroupTab.allCases {
            RecordedServer.requests = []
            let (group, totals, first) = try await client.group(id, opening: tab)
            XCTAssertEqual(group.id, id)
            XCTAssertFalse(totals.isEmpty)
            var tags = ["groups.get", "balances.list"]
            switch tab {
            case .expenses, .payments:
                let page = try await client.entries(.first(groupId: id, kind: tab == .payments ? .payment : nil), first: first)
                XCTAssertFalse(page.expenses.isEmpty)
                tags.append("expenses.list")
            case .log:
                let page = try await client.activities(.init(groupId: id, limit: Limits.logPage), first: first)
                XCTAssertFalse(page.activities.isEmpty)
                tags.append("history.activities")
            case .balances:
                XCTAssertNil(first)
            }
            try assertOnePost(tags)
        }
    }

    func testLaunchIncludesHomeOnce() async throws {
        let session = try await client.startSession()
        XCTAssertNotNil(session)
        let (groups, _) = try await client.home(changes: 0)
        XCTAssertEqual(groups.groups.first?.id, id)
        try assertOnePost(["session.me", "reference.get", "groups.directory", "feed.balances"])
        RecordedServer.requests = []
        _ = try await client.home(changes: 0)
        try assertOnePost(["groups.directory", "feed.balances"])
    }

    func testRefreshAndSearchIgnoreOpeningAnswers() async throws {
        _ = try await client.startSession()
        RecordedServer.requests = []
        _ = try await client.home(changes: 1)
        try assertOnePost(["groups.directory", "feed.balances"])
        let (_, _, first) = try await client.group(id, opening: .expenses)
        RecordedServer.requests = []
        _ = try await client.entries(.first(groupId: id, kind: nil, search: "tea"), first: first)
        try assertOnePost(["expenses.list"])
    }

    func testPageFailureLeavesTheGroupOpenAndRetryReadsOnlyThePage() async throws {
        RecordedServer.answers["expenses.list"] = "conflict"
        let (group, _, first) = try await client.group(id, opening: .expenses)
        let request = Api.Rpc.ExpensesList.Payload.first(groupId: group.id, kind: nil)
        do {
            _ = try await client.entries(request, first: first)
            XCTFail("The page failure was lost")
        } catch let failure as Failure {
            guard case .conflict = failure.declared else { return XCTFail("Unexpected failure") }
        }
        try assertOnePost(["groups.get", "balances.list", "expenses.list"])
        RecordedServer.answers = [:]
        RecordedServer.requests = []
        let page = try await client.entries(request, first: nil)
        XCTAssertFalse(page.expenses.isEmpty)
        try assertOnePost(["expenses.list"])
    }

    func testSignedOutIgnoresTheOtherReplies() async throws {
        RecordedServer.answers = ["session.me": "session.me.none", "reference.get": "conflict"]
        let session = try await client.startSession()
        XCTAssertNil(session)
        XCTAssertNil(client.firstHome)
    }
}
