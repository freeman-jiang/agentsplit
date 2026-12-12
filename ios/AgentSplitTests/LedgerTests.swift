import XCTest
@testable import AgentSplit

// Replay synthetic server responses through the shipping client, including its
// request encoder. No authentication or network transport exists in this test.
@MainActor private struct RecordedTransport: Transport {
    let writable = true
    let data: Data

    func send(_ request: URLRequest, write: Bool) async throws -> (Data, URLResponse) {
        let body = try XCTUnwrap(request.httpBody)
        let call = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        let params = try XCTUnwrap(call["params"] as? [String: Any])
        let name = try XCTUnwrap(params["name"] as? String)
        let args = try XCTUnwrap(params["arguments"] as? [String: Any])
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let output: Any
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(call["method"] as? String, "tools/call")
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
        switch name {
        case "get_balances":
            output = ["currencies": [try XCTUnwrap(fixture["bucket"])]]
        case "list_expenses":
            XCTAssertEqual(args["filter"] as? String, "Dinner")
            output = ["expenses": [try XCTUnwrap(fixture["summary"])], "hasMore": false, "nextCursor": 30] as [String: Any]
        case "get_expense":
            output = ["expense": try XCTUnwrap(fixture["expense"])]
        case "update_expense":
            XCTAssertTrue(write)
            XCTAssertEqual(args["expectedRevision"] as? Int, 1)
            let patch = try XCTUnwrap(args["changes"] as? [String: Any])
            XCTAssertNil(patch["documents"])
            XCTAssertNil(patch["recurrenceRule"])
            XCTAssertEqual(patch["amount"] as? String, "128.50")
            XCTAssertEqual(patch["title"] as? String, "Dinner and dessert")
            output = ["expenseId": "weekend-bill-12", "revision": 2] as [String: Any]
        default:
            output = try XCTUnwrap(fixture[name])
        }
        let envelope: [String: Any] = [
            "jsonrpc": "2.0", "id": try XCTUnwrap(call["id"]),
            "result": ["content": [], "structuredContent": output] as [String: Any]
        ]
        let json = try JSONSerialization.data(withJSONObject: envelope)
        let response = try XCTUnwrap(HTTPURLResponse(url: Connection.resource, statusCode: 200, httpVersion: nil,
                                                     headerFields: ["Content-Type": "text/event-stream"]))
        return (Data("event: message\ndata: ".utf8) + json + Data("\n\n".utf8), response)
    }
}

final class LedgerTests: XCTestCase {
    @MainActor func testProductionClientAgainstRecordedLedger() async throws {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Contract", withExtension: "json"))
        let server = Server(connection: RecordedTransport(data: try Data(contentsOf: url)))
        let directory = try await server.directory()
        XCTAssertEqual(try directory.totals().first?.amount, "360.19")
        let group = try await server.group("weekend")
        XCTAssertEqual(group.viewer, "weekend0")
        let balances = try await server.balances(group.id)
        XCTAssertEqual(balances.first?.net("weekend0").amount, "436.34")
        let page = try await server.list(group: group, cursor: 0, search: "Dinner", payments: false)
        let row = try XCTUnwrap(page.entries.first)
        var detail = try await server.detail(group: group, id: row.id)
        detail.draft.title = "Dinner and dessert"
        try await server.save(group: group, entry: detail, expense: Ledger.evaluate(detail.draft, group: group).expense)
    }

    func testStatelessMCPReplyMatchesTheRequest() throws {
        struct Written: Decodable { let revision: Int }
        let body = #"{"result":{"content":[],"structuredContent":{"revision":2}},"jsonrpc":"2.0","id":"write"}"#
        let event = Data("event: message\ndata: \(body)\n\n".utf8)
        let written = try ToolResponse<Written>.decode(event, mime: "text/event-stream", request: "write")
        XCTAssertEqual(written.revision, 2)
        XCTAssertThrowsError(try ToolResponse<Written>.decode(event, mime: "text/event-stream", request: "other"))
        let json = try ToolResponse<Written>.decode(Data(body.utf8), mime: "application/json", request: "write")
        XCTAssertEqual(json.revision, written.revision)
    }

    @MainActor func testWebLedgerAndBothExpenseShapesAgree() async throws {
        struct Sample: Decodable { let expense, summary: WireEntry; let bucket: Bucket }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Contract", withExtension: "json"))
        let sample = try JSONDecoder().decode(Sample.self, from: Data(contentsOf: url))
        let store = SampleStore()
        let group = try await store.group("weekend")
        for wire in [sample.expense, sample.summary] {
            let entry = try wire.entry(in: group)
            let result = try Ledger.evaluate(entry.draft, group: group)
            XCTAssertEqual(result.portions, ["weekend0": "32.13", "weekend1": "32.13", "weekend2": "32.12", "weekend3": "32.12"])
            XCTAssertEqual(result.figures?.personal.amount, "96.37")
            XCTAssertEqual(result.figures?.personal.label, "you lent")
            XCTAssertEqual(result.expense.expenseDate, "2026-12-12")
        }
        let accounts = try await store.directory()
        XCTAssertEqual(try accounts.totals().first?.amount, "360.19")
        let balances = try await store.balances(group.id)
        XCTAssertEqual(balances.first?.balances.mapValues(\.total), sample.bucket.balances.mapValues(\.total))
        XCTAssertEqual(balances.first?.reimbursements.map(\.amount), ["180.71", "188.51", "67.12"])
    }

    @MainActor func testPayerPreferenceWeightsAndExactAmounts() async throws {
        let group = try await SampleStore().group("weekend")
        let ids = group.active.map(\.id)
        var draft = Draft(group: group, day: "2026-01-01")
        draft.amount = "10.01"
        draft.title = "Test"
        draft.multiple = true
        draft.payerAmounts = [ids[1]: "4", ids[3]: "6.01"]
        func result() throws -> Evaluation { try Ledger.evaluate(draft, group: group) }
        XCTAssertEqual(try result().portions[ids[3]], "2.51")
        draft.selected = [ids[1], ids[3]]
        draft.splitMode = .percentage
        draft.weights = [ids[1]: "75", ids[3]: "25"]
        XCTAssertEqual(try result().portions[ids[3]], "2.51")
        draft.weights[ids[3]] = "24.999"
        XCTAssertFalse(try result().issues.isEmpty)
        draft.splitMode = .shares
        draft.weights = [ids[1]: "1.5", ids[3]: "0.5"]
        XCTAssertEqual(try result().portions[ids[1]], "7.50")
        draft.splitMode = .amount
        draft.weights = [ids[1]: "3.50"]
        let exact = try result()
        XCTAssertEqual(exact.portions[ids[3]], "6.51")
        XCTAssertEqual(exact.expense.paidFor.last?.shares, "6.51")
        XCTAssertEqual(exact.expense.splitMode, "BY_AMOUNT")
        draft.payerAmounts[ids[1]] = "4.01"
        XCTAssertFalse(try result().issues.isEmpty)
    }

    @MainActor func testYenRefundAndSeparateSettlement() async throws {
        let store = SampleStore()
        let group = try await store.group("weekend")
        var draft = Draft(group: group, day: "2026-12-12", currency: "JPY")
        draft.title = "Refund"
        draft.amount = "-101.5"
        XCTAssertFalse(try Ledger.evaluate(draft, group: group).issues.isEmpty)
        draft.amount = "-101"
        let result = try Ledger.evaluate(draft, group: group)
        XCTAssertEqual(result.portions["weekend0"], "-26")
        let entry = Entry(id: "refund", revision: nil, draft: draft)
        try await store.save(group: group, entry: entry, expense: result.expense)
        let before = try await store.balances(group.id)
        XCTAssertEqual(before.map(\.currencyCode), ["JPY", "USD"])
        let transfer = try XCTUnwrap(before.last?.reimbursements.first)
        let payment = Draft(group: group, day: "2026-12-12", payment: true, transfer: transfer)
        let input = try Ledger.evaluate(payment, group: group).expense
        XCTAssertTrue(input.isReimbursement)
        try await store.save(group: group, entry: Entry(id: "paid", revision: nil, draft: payment), expense: input)
        let after = try await store.balances(group.id)
        XCTAssertEqual(after.first?.net("weekend0").amount, "-75")
        XCTAssertEqual(after.last?.net(transfer.from).amount, "0.00")
        do {
            try await store.delete(group: group, id: "paid", revision: 0)
            XCTFail("A stale revision must not remove a payment")
        } catch let error as Problem { XCTAssertEqual(error.code, "CONFLICT") }
    }

    @MainActor func testAuthorizationResponseMustBelongToThisSignIn() throws {
        let callback = try XCTUnwrap(URL(string: "net.agentsplit.ios:/oauth/callback?state=first&code=sample"))
        XCTAssertEqual(try Connection.callbackCode(callback, state: "first"), "sample")
        XCTAssertThrowsError(try Connection.callbackCode(callback, state: "second"))
        let different = try XCTUnwrap(URL(string: "net.agentsplit.ios:/other?state=first&code=sample"))
        XCTAssertThrowsError(try Connection.callbackCode(different, state: "first"))
    }
}
