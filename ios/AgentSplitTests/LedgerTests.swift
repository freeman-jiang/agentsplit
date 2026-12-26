import XCTest
@testable import AgentSplit

/// Answers each RPC request with an answer that a local server gave for that
/// procedure (Fixtures/<tag>.json, recorded from synthetic data), and keeps the requests.
/// A request can hold several calls, as the server's batches do; each gets its own answer.
/// One recorded answer message: the success value of an Exit.
struct Recorded<Value: Decodable>: Decodable {
    struct Exit: Decodable { let value: Value }
    let exit: Exit
}

extension URLRequest {
    /// The request with its body as data: a URL protocol gets the body of a request as a stream.
    var withItsBody: URLRequest {
        guard let stream = httpBodyStream else { return self }
        stream.open()
        defer { stream.close() }
        var body = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            body.append(buffer, count: count)
        }
        var request = self
        request.httpBody = body
        return request
    }
}

final class RecordedServer: URLProtocol {
    /// The requests in their order of arrival. The URL loading thread adds them while a test reads
    /// them on the main actor, so a lock guards them.
    static var requests: [URLRequest] {
        get { lock.withLock { recorded } }
        set { lock.withLock { recorded = newValue } }
    }
    private static let lock = NSLock()
    nonisolated(unsafe) private static var recorded: [URLRequest] = []
    /// The answer for a tag, when a test wants another one than the recorded success.
    nonisolated(unsafe) static var answers: [String: String] = [:]
    /// Extra headers of every answer, such as the builds that the server publishes.
    nonisolated(unsafe) static var headers: [String: String] = [:]
    /// When set, each answer waits for a signal after its request is recorded, as a slow server does.
    nonisolated(unsafe) static var gate: DispatchSemaphore?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let request = request.withItsBody
        Self.lock.withLock { Self.recorded.append(request) }
        Self.gate?.wait()
        do {
            guard let calls = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [[String: Any]], !calls.isEmpty else { throw URLError(.badURL) }
            let answers = try calls.flatMap { call -> [[String: Any]] in
                guard let tag = call["tag"] as? String, let id = call["id"] as? String else { throw URLError(.badURL) }
                let name = Self.answers[tag] ?? tag
                guard let url = Bundle(for: Self.self).url(forResource: name, withExtension: "json") else { throw URLError(.fileDoesNotExist) }
                // The server answers with each call's own ID, and the client reads only its own answer.
                guard let recorded = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [[String: Any]] else { throw URLError(.cannotParseResponse) }
                return recorded.map { message in
                    var answer = message
                    answer["requestId"] = id
                    return answer
                }
            }
            let data = try JSONSerialization.data(withJSONObject: answers)
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: Self.headers.merging(["Content-Type": "application/json"]) { $1 })!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@MainActor final class ContractTests: XCTestCase {
    private let base = URL(string: "http://localhost:8790")!
    private var client: Client!

    // Async, so the main-actor client is built on the main actor.
    override func setUp() async throws {
        RecordedServer.requests = []
        RecordedServer.answers = [:]
        RecordedServer.headers = [:]
        RecordedServer.gate = nil
        client = Client(base: base, cookie: "better-auth.session_token=test", protocols: [RecordedServer.self])
    }

    /// A delete keeps its write busy until the server answers, as a save does, so its editor cannot
    /// be closed or start another action while it runs, and the haptic of its outcome has a screen.
    func testADeleteKeepsItsWriteBusyUntilItEnds() async throws {
        let gate = DispatchSemaphore(value: 0)
        RecordedServer.gate = gate
        // Open the gate later in any case, so a failure cannot hold the test for long.
        DispatchQueue.global().asyncAfter(deadline: .now() + 30) { gate.signal() }
        RecordedServer.answers["expenses.delete"] = "conflict"
        let write = EntryWrite(groupId: "group-1", entry: .edit(expenseId: "expense-1", revision: 1))
        let removal = Task { try await write.remove(client: client) }
        for _ in 0..<300 where RecordedServer.requests.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertFalse(RecordedServer.requests.isEmpty, "The delete never reached the server")
        XCTAssertTrue(write.busy, "The write was not busy while the server held the delete")
        gate.signal()
        let result = await removal.result
        XCTAssertThrowsError(try result.get()) { XCTAssertEqual(($0 as? Failure)?.kind, .conflict) }
        XCTAssertFalse(write.busy)
    }

    /// A delete that reached the server leaves no entry to delete again. Only the same key
    /// lets the server return the original success instead of a missing-entry error.
    func testADeleteRetriesTheSameRequestAfterALostAnswer() async throws {
        struct Call: Decodable { let payload: Api.Rpc.ExpensesDelete.Payload }
        let write = EntryWrite(groupId: "group-1", entry: .edit(expenseId: "expense-1", revision: 1))
        RecordedServer.answers["expenses.delete"] = "no-response"
        do {
            try await write.remove(client: client)
            XCTFail("The delete had no answer")
        } catch let failure as Failure {
            XCTAssertEqual(failure, Failure.describe(nil, write: true))
        }
        XCTAssertFalse(write.busy)
        RecordedServer.answers = [:]
        try await write.remove(client: client)
        let requests = try RecordedServer.requests.map { request in
            try XCTUnwrap(JSONDecoder().decode([Call].self, from: XCTUnwrap(request.httpBody)).first?.payload)
        }
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests.first, requests.last)
    }

    /// Each screen's procedure decodes the server's real answer with the generated types.
    func testEveryScreenDecodesTheServersAnswers() async throws {
        let me = try await client.call(Api.Rpc.SessionMe.self)
        XCTAssertEqual(me?.email, "alice@example.com")
        let reference = try await client.call(Api.Rpc.ReferenceGet.self)
        XCTAssertTrue(reference.currencies.contains { $0.code == .usd })
        XCTAssertEqual(reference.splitModes, [.evenly, .shares, .percentage, .amount])
        let directory = try await client.call(Api.Rpc.GroupsDirectory.self, .init(offset: 0))
        XCTAssertEqual(directory.groups.first?.id, "syn-household")
        _ = try await client.call(Api.Rpc.FeedBalances.self)
        let group = try await client.call(Api.Rpc.GroupsGet.self, .init(groupId: "syn-household"))
        XCTAssertEqual(group.participantId, "syn-alice-p")
        let page = try await client.call(Api.Rpc.ExpensesList.self, .init(groupId: group.id, filter: .init(sort: .date), limit: Limits.expensePage))
        XCTAssertEqual(page.expenses.count, Limits.expensePage)
        let balances = try await client.call(Api.Rpc.BalancesList.self, .init(groupId: group.id))
        XCTAssertFalse(balances.currencies.isEmpty)
        let log = try await client.call(Api.Rpc.HistoryActivities.self, .init(groupId: group.id, limit: Limits.logPage))
        XCTAssertFalse(log.activities.isEmpty)
        let detail = try await client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: group.id, expenseId: "syn-2026-12-30-191"))
        XCTAssertEqual(detail.expense.amount, "144.11")
        _ = try await client.call(Api.Rpc.GroupsDetails.self, .init(groupId: group.id))
        _ = try await client.call(Api.Rpc.AccountGet.self)
        _ = try await client.call(Api.Rpc.StatsOverview.self, .init(groupId: group.id))
    }

    /// The request is the web client's: one Effect RPC message, the session cookie, and the app's origin.
    func testRequestsCarryTheSessionAndOrigin() async throws {
        _ = try await client.call(Api.Rpc.ExpensesList.self, .init(groupId: "syn-household", filter: .init(sort: .date), limit: 30))
        let request = try XCTUnwrap(RecordedServer.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "http://localhost:8790/api/rpc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "better-auth.session_token=test")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "http://localhost:8790")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(request.httpBody)) as? [[String: Any]])
        XCTAssertEqual(body.first?["_tag"] as? String, "Request")
        XCTAssertEqual(body.first?["tag"] as? String, "expenses.list")
        let payload = try XCTUnwrap(body.first?["payload"] as? [String: Any])
        // The server needs the key of a nullable field, even when its value is null.
        XCTAssertTrue(payload.keys.contains("cursor"))
        XCTAssertTrue(payload["cursor"] is NSNull)
    }

    /// Reads that a screen starts together share one POST, so the screen waits for one round trip,
    /// and each call still gets its own answer, decoded as its own type.
    func testCallsStartedTogetherShareOnePost() async throws {
        async let me = client.call(Api.Rpc.SessionMe.self)
        async let reference = client.call(Api.Rpc.ReferenceGet.self)
        async let directory = client.call(Api.Rpc.GroupsDirectory.self, .init(offset: 0))
        let (signedIn, read, groups) = try await (me, reference, directory)
        XCTAssertEqual(signedIn?.email, "alice@example.com")
        XCTAssertTrue(read.currencies.contains { $0.code == .usd })
        XCTAssertFalse(groups.groups.isEmpty)
        XCTAssertEqual(RecordedServer.requests.count, 1)
        let calls = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(RecordedServer.requests.first?.httpBody)) as? [[String: Any]])
        XCTAssertEqual(Set(calls.compactMap { $0["tag"] as? String }), ["session.me", "reference.get", "groups.directory"])
        // A call that starts after the answer goes in a POST of its own.
        _ = try await client.call(Api.Rpc.SessionMe.self)
        XCTAssertEqual(RecordedServer.requests.count, 2)
    }

    /// A call whose caller stopped waiting ends at once without its answer, as it did with a POST of
    /// its own, so a stale answer cannot later replace a newer one; the other call of its POST still
    /// gets its answer when the server answers.
    func testACancelledCallEndsAtOnceAndItsPostStillAnswers() async throws {
        let gate = DispatchSemaphore(value: 0)
        RecordedServer.gate = gate
        // Without the fix the cancelled call waits for the server, so open the gate later to end the test.
        DispatchQueue.global().asyncAfter(deadline: .now() + 3) { gate.signal() }
        let cancelled = Task { try await client.call(Api.Rpc.SessionMe.self) }
        let sibling = Task { try await client.call(Api.Rpc.ReferenceGet.self) }
        for _ in 0..<300 where RecordedServer.requests.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        let calls = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(RecordedServer.requests.first?.httpBody)) as? [[String: Any]])
        XCTAssertEqual(calls.count, 2, "Both calls share the POST that the server holds")
        let stopped = ContinuousClock.now
        cancelled.cancel()
        let result = await cancelled.result
        XCTAssertLessThan(ContinuousClock.now - stopped, .seconds(1), "The cancelled call waited for the server")
        XCTAssertThrowsError(try result.get())
        gate.signal()
        let read = try await sibling.value
        XCTAssertTrue(read.currencies.contains { $0.code == .usd })
        RecordedServer.gate = nil
    }

    /// A caller that stops waiting gets no answer, also when its answer comes before the cancellation
    /// ends its wait, so a stale answer cannot replace a newer one.
    func testACallCancelledAsItsAnswerComesGetsNoAnswer() async throws {
        var caller: Task<Api.Rpc.SessionMe.Success, any Error>?
        // The client reports the answer's builds just before it gives the answer to its calls.
        client.published = { _ in caller?.cancel() }
        caller = Task { try await client.call(Api.Rpc.SessionMe.self) }
        let result = try await XCTUnwrap(caller).result
        XCTAssertThrowsError(try result.get(), "The cancelled call returned its answer")
    }

    /// A cancelled call that leaves the queue empty ends its batch window, so the next call waits a
    /// full window for others, not only for the rest of the cancelled call's window. The test ends
    /// each window itself.
    func testTheCallAfterACancelledOneGetsAFullWindow() async throws {
        var windows: [@MainActor () -> Void] = []
        // The client holds the windows, and each window holds the client.
        defer { windows.removeAll() }
        let held = Client(base: base, cookie: "better-auth.session_token=test", protocols: [RecordedServer.self], schedule: { windows.append($0) })
        let cancelled = Task { @MainActor in try await held.call(Api.Rpc.SessionMe.self) }
        for _ in 0..<300 where windows.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        guard windows.count == 1 else {
            cancelled.cancel()
            return XCTFail("The first call started no window")
        }
        cancelled.cancel()
        // The call ends only when the client stops waiting for it.
        _ = await cancelled.result
        let first = Task { @MainActor in try await held.call(Api.Rpc.SessionMe.self) }
        for _ in 0..<300 where windows.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        guard windows.count == 2 else {
            first.cancel()
            return XCTFail("The call after the cancelled one started no window")
        }
        // The cancelled call's window ends; it must not send the first call.
        windows[0]()
        let second = Task { @MainActor in try await held.call(Api.Rpc.ReferenceGet.self) }
        // Main-actor tasks start in the order they were made (SE-0431), and a call joins the queue
        // before its first wait, so the second call is queued when this empty task ends.
        await Task { @MainActor in }.value
        XCTAssertEqual(windows.count, 2, "The second call started a window of its own")
        // End every window, so that both calls end also when the test fails.
        for end in windows.dropFirst() { end() }
        _ = try await (first.value, second.value)
        XCTAssertEqual(RecordedServer.requests.count, 1, "The call after the cancelled one went before its own window ended")
    }

    /// Every request names this build, so the server can count it and refuse it once it is too old.
    /// A Debug build, as these tests run, names no build, so no minimum gates it.
    func testRequestsNameThisBuild() async throws {
        _ = try await client.call(Api.Rpc.SessionMe.self)
        let request = try XCTUnwrap(RecordedServer.requests.first)
        XCTAssertEqual(request.value(forHTTPHeaderField: ClientHeaders.platform), "ios")
        XCTAssertEqual(request.value(forHTTPHeaderField: ClientHeaders.version), Config.version)
        XCTAssertNil(Config.build)
        XCTAssertNil(request.value(forHTTPHeaderField: ClientHeaders.build))
    }

    /// The builds that an answer publishes reach the session, and only an https store page is kept.
    func testAnswersPublishTheSupportedBuilds() async throws {
        var published: [PublishedBuilds] = []
        client.published = { published.append($0) }
        for store in ["http://example.com/app", "https:///app", "HTTPS://apps.apple.com/app/id0000000000"] {
            RecordedServer.headers = [BuildHeaders.minimum: "1.261201.1000", BuildHeaders.storeUrl: store]
            _ = try await client.call(Api.Rpc.SessionMe.self)
        }
        XCTAssertEqual(published, [
            PublishedBuilds(minimum: "1.261201.1000", recommended: nil, storeURL: nil),
            PublishedBuilds(minimum: "1.261201.1000", recommended: nil, storeURL: nil),
            PublishedBuilds(minimum: "1.261201.1000", recommended: nil, storeURL: URL(string: "HTTPS://apps.apple.com/app/id0000000000")),
        ])
    }

    /// A build below the published minimum shows only the update screen; a server without a minimum gates nothing.
    func testAMinimumAboveThisBuildRequiresTheUpdate() throws {
        let session = Session(build: "1.261201.1000")
        let store = try XCTUnwrap(URL(string: "https://apps.apple.com/app/id0000000000"))
        session.published(PublishedBuilds(minimum: "999999999", recommended: nil, storeURL: store))
        XCTAssertEqual(session.update.prompt, .required)
        XCTAssertEqual(session.update.storeURL, store)
        session.published(PublishedBuilds(minimum: nil, recommended: nil, storeURL: nil))
        XCTAssertEqual(session.update, .none)
        session.published(PublishedBuilds(minimum: "not a build", recommended: nil, storeURL: nil))
        XCTAssertEqual(session.update, .none)
        // A Debug build names no build, so nothing gates it.
        let debug = Session(build: nil)
        debug.published(PublishedBuilds(minimum: "999999999", recommended: nil, storeURL: store))
        XCTAssertEqual(debug.update, .none)
    }

    /// The offer of a recommended build goes away once dismissed, and comes back for a newer one.
    func testADismissedOfferComesBackForANewerBuild() {
        UserDefaults.standard.removeObject(forKey: Session.dismissedOfferKey)
        defer { UserDefaults.standard.removeObject(forKey: Session.dismissedOfferKey) }
        let session = Session(build: "1.261201.1000")
        session.published(PublishedBuilds(minimum: nil, recommended: "1.261210.1000", storeURL: nil))
        XCTAssertTrue(session.offersUpdate)
        session.dismissUpdateOffer()
        XCTAssertFalse(session.offersUpdate)
        // The dismissal outlives the session, as it outlives a relaunch.
        let relaunched = Session(build: "1.261201.1000")
        relaunched.published(PublishedBuilds(minimum: nil, recommended: "1.261210.1000", storeURL: nil))
        XCTAssertEqual(relaunched.update.prompt, .recommended)
        XCTAssertFalse(relaunched.offersUpdate)
        session.published(PublishedBuilds(minimum: nil, recommended: "1.261220.1000", storeURL: nil))
        XCTAssertTrue(session.offersUpdate)
    }

    /// A receipt loads from the server's downloadUrl; its `url` is a storage pointer that no client can fetch.
    func testAReceiptLoadsFromItsDownloadUrl() async throws {
        RecordedServer.answers["expenses.detail"] = "expenses.detail.receipt"
        let detail = try await client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: "syn-household", expenseId: "syn-2026-12-30-191"))
        let document = try XCTUnwrap(detail.documents.first)
        XCTAssertEqual(Receipt.source(document, base: base)?.absoluteString,
                       "http://localhost:8790/api/receipts?groupId=syn-household&url=r2%3A%2F%2Fagentsplit-receipts%2Fsyn-household%2Fsyn-receipt-1.jpg")
    }

    /// The server may redirect a receipt to presigned storage; the session cookie stays on the server's host.
    func testAReceiptRedirectKeepsTheCookieHome() async throws {
        let task = URLSession.shared.dataTask(with: URL(string: "http://localhost:8790/api/receipts?groupId=g")!)
        let response = try XCTUnwrap(HTTPURLResponse(url: XCTUnwrap(task.originalRequest?.url), statusCode: 307, httpVersion: nil, headerFields: nil))
        var storage = URLRequest(url: URL(string: "https://storage.example/receipt.jpg?signature=s")!)
        storage.setValue("better-auth.session_token=test", forHTTPHeaderField: "Cookie")
        let followed = await ReceiptRedirect().urlSession(.shared, task: task, willPerformHTTPRedirection: response, newRequest: storage)
        XCTAssertEqual(followed?.url, storage.url)
        XCTAssertNil(followed?.value(forHTTPHeaderField: "Cookie"))
        var same = URLRequest(url: URL(string: "http://localhost:8790/api/receipts?groupId=h")!)
        same.setValue("better-auth.session_token=test", forHTTPHeaderField: "Cookie")
        let home = await ReceiptRedirect().urlSession(.shared, task: task, willPerformHTTPRedirection: response, newRequest: same)
        XCTAssertEqual(home?.value(forHTTPHeaderField: "Cookie"), "better-auth.session_token=test")
    }

    /// Each later Log page names the activity the first page started at, as the web's activitiesQuery does.
    func testLogPagesKeepTheFirstPagesBoundary() async throws {
        let first = Api.Rpc.HistoryActivities.Payload(groupId: "syn-household", limit: Limits.logPage)
        var page = try await client.call(Api.Rpc.HistoryActivities.self, first)
        page.hasMore = true
        page.nextCursor = 50
        page.atActivityId = "syn-activity-900"
        let second = try XCTUnwrap(ActivityLog.request(after: page, of: first))
        XCTAssertEqual(second.cursor, 50)
        XCTAssertEqual(second.atActivityId, "syn-activity-900")
        XCTAssertEqual(second.groupId, "syn-household")
        page.hasMore = false
        XCTAssertNil(ActivityLog.request(after: page, of: second))
    }

    /// A write of an earlier session that ends after a new sign-in plays nothing, so its outcome
    /// cannot buzz on the new session's screens.
    func testAnEarlierSessionsOutcomePlaysNothing() async throws {
        let signedIn = try await client.call(Api.Rpc.SessionMe.self)
        let me = try XCTUnwrap(signedIn)
        let reference = try await client.call(Api.Rpc.ReferenceGet.self)
        let feedback = Feedback()
        let earlier = AppState(client: client, me: me, reference: reference, feedback: feedback)
        let current = AppState(client: client, me: me, reference: reference, feedback: feedback)
        earlier.feel(.success)
        XCTAssertNil(feedback.event, "The earlier session's outcome played")
        current.feel(.success)
        XCTAssertEqual(feedback.event?.haptic, .success)
    }

    /// A currency that the server added while the app runs is registered before the answer
    /// that names it reaches a screen, so the bundle can show money in it.
    func testANewCurrencyIsLearnedBeforeTheAnswerReturns() async throws {
        let signedIn = try await client.call(Api.Rpc.SessionMe.self)
        let me = try XCTUnwrap(signedIn)
        let reference = try await client.call(Api.Rpc.ReferenceGet.self)
        let app = AppState(client: client, me: me, reference: reference, feedback: Feedback())
        RecordedServer.answers["expenses.detail"] = "expenses.detail.newcurrency"
        RecordedServer.answers["reference.get"] = "reference.get.newcurrency"
        let detail = try await client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: "syn-household", expenseId: "syn-2026-12-30-191"))
        XCTAssertEqual(detail.expense.currency.rawValue, "XTQ")
        XCTAssertTrue(app.reference.currencies.contains { $0.code.rawValue == "XTQ" })
        XCTAssertEqual(Words.money("12.50", detail.expense.currency), "Q$12.50")
        // reference.get is read once: a known currency asks for nothing more.
        let reads = RecordedServer.requests.count
        _ = try await client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: "syn-household", expenseId: "syn-2026-12-30-191"))
        XCTAssertEqual(RecordedServer.requests.count, reads + 1)
    }

    /// Answers that name a new currency together share one reference read.
    func testAnswersTogetherShareOneReferenceRead() async throws {
        let signedIn = try await client.call(Api.Rpc.SessionMe.self)
        let me = try XCTUnwrap(signedIn)
        let reference = try await client.call(Api.Rpc.ReferenceGet.self)
        let app = AppState(client: client, me: me, reference: reference, feedback: Feedback())
        RecordedServer.requests = []
        RecordedServer.answers["expenses.detail"] = "expenses.detail.newcurrency"
        RecordedServer.answers["reference.get"] = "reference.get.newcurrency"
        let payload = Api.Rpc.ExpensesDetail.Payload(groupId: "syn-household", expenseId: "syn-2026-12-30-191")
        async let first = client.call(Api.Rpc.ExpensesDetail.self, payload)
        async let second = client.call(Api.Rpc.ExpensesDetail.self, payload)
        _ = try await (first, second)
        let tags = try RecordedServer.requests.flatMap { request in
            let calls = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [[String: Any]]
            return (calls ?? []).map { $0["tag"] as? String }
        }
        XCTAssertEqual(tags.filter { $0 == "reference.get" }.count, 1)
        XCTAssertTrue(app.reference.currencies.contains { $0.code.rawValue == "XTQ" })
    }

    /// A currency that the server does not describe fails the read with a message, not the app.
    func testAnUndescribedCurrencyFailsTheRead() async throws {
        let signedIn = try await client.call(Api.Rpc.SessionMe.self)
        let me = try XCTUnwrap(signedIn)
        let reference = try await client.call(Api.Rpc.ReferenceGet.self)
        let app = AppState(client: client, me: me, reference: reference, feedback: Feedback())
        RecordedServer.answers["expenses.detail"] = "expenses.detail.newcurrency"
        do {
            _ = try await client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: "syn-household", expenseId: "syn-2026-12-30-191"))
            XCTFail("The answer returned with a currency the bundle cannot show")
        } catch let failure as Failure {
            XCTAssertTrue(failure.message.contains("XTQ"))
        }
        XCTAssertFalse(app.reference.currencies.contains { $0.code.rawValue == "XTQ" })
    }

    /// A declared error arrives as the web words it, and a conflict is its own kind.
    func testAConflictReadsAsTheWebSaysIt() async throws {
        RecordedServer.answers["expenses.delete"] = "conflict"
        do {
            _ = try await client.call(Api.Rpc.ExpensesDelete.self, .init(groupId: "syn-household", expenseId: "syn-2026-12-30-191", expectedRevision: 99, idempotencyKey: "k"))
            XCTFail("The delete saved")
        } catch let failure as Failure {
            XCTAssertEqual(failure.kind, .conflict)
            XCTAssertEqual(failure.message, "Someone changed this after you opened it. Load the latest version, then make your change again.")
        }
    }
}

@MainActor final class BridgeTests: XCTestCase {
    private let people: [Api.Participant] = [.init(id: "a", name: "Ana"), .init(id: "b", name: "Ben"), .init(id: "c", name: "Cy")]

    private func edit(_ state: Bridge.FormState, _ change: Bridge.FormEdit) throws -> Bridge.FormState {
        try Ledger.run(Bridge.Calls.Edit.self, .init(state: state, people: people, edit: change))
    }

    private func evaluate(_ state: Bridge.FormState, separator: String = ".") throws -> Bridge.Calls.Evaluate.Output {
        try Ledger.run(Bridge.Calls.Evaluate.self, .init(state: state, people: people, viewer: "c", documents: [], separator: separator))
    }

    private func newExpense() throws -> Bridge.FormState {
        try Ledger.run(Bridge.Calls.NewExpense.self, .init(groupId: "bridge-test-\(UUID().uuidString)", people: people, viewer: "c", defaultCurrency: .usd))
    }

    func testChangingGroupsKeepsDetailsButUsesOnlyTheNewGroupsDefaults() throws {
        var original = try newExpense()
        original.title = "Museum"
        original.amount = "24"
        original.payerMode = .several
        original.payerAmounts = ["a": "10", "b": "14"]
        original.splitMode = .amount
        original.weights = ["a": "24"]
        original.saveDefault = true
        let next = [Api.Participant(id: "d", name: "Dee"), Api.Participant(id: "e", name: "Eli")]
        var state = try Ledger.run(Bridge.Calls.NewExpense.self, .init(groupId: "next-\(UUID().uuidString)", people: next, viewer: "e", defaultCurrency: .eur))
        ExpenseDetails(original).apply(to: &state)
        XCTAssertEqual(state.title, "Museum")
        XCTAssertEqual(state.amount, "24")
        XCTAssertEqual(state.currency, .eur)
        XCTAssertEqual(state.payerMode, .one)
        XCTAssertEqual(state.payer, "e")
        XCTAssertTrue(state.payerAmounts.isEmpty)
        XCTAssertEqual(state.splitMode, .evenly)
        XCTAssertEqual(state.selected, ["d": true, "e": true])
        XCTAssertFalse(state.saveDefault)
        let result = try Ledger.run(Bridge.Calls.Evaluate.self, .init(state: state, people: next, viewer: "e", documents: [], separator: "."))
        let input = try XCTUnwrap(result.input)
        XCTAssertEqual(input.payers.map(\.participantId), ["e"])
        XCTAssertEqual(Set(input.shares.map(\.participantId)), ["d", "e"])
    }

    /// Each split mode gives the shares the web form gives, and a payload the server accepts.
    func testEverySplitMode() throws {
        var state = try newExpense()
        state = try edit(state, .fields(.init(fields: .init(title: "Dinner"))))
        state = try edit(state, .amount(.init(amount: "10.00")))
        let even = try evaluate(state)
        XCTAssertEqual(even.issues, [])
        XCTAssertEqual(Set(even.preview?.values.map { $0 } ?? []), ["3.33", "3.34"])
        XCTAssertEqual(even.input?.splitMode, .evenly)

        state = try edit(state, .splitMode(.init(splitMode: .shares)))
        state = try edit(state, .weight(.init(participantId: "a", weight: "2")))
        state = try edit(state, .weight(.init(participantId: "b", weight: "1")))
        state = try edit(state, .weight(.init(participantId: "c", weight: "1")))
        XCTAssertEqual(try evaluate(state).preview, ["a": "5.00", "b": "2.50", "c": "2.50"])

        state = try edit(state, .splitMode(.init(splitMode: .percentage)))
        state = try edit(state, .weight(.init(participantId: "a", weight: "50")))
        state = try edit(state, .weight(.init(participantId: "b", weight: "30")))
        state = try edit(state, .weight(.init(participantId: "c", weight: "20")))
        XCTAssertEqual(try evaluate(state).preview, ["a": "5.00", "b": "3.00", "c": "2.00"])

        state = try edit(state, .splitMode(.init(splitMode: .amount)))
        state = try edit(state, .weight(.init(participantId: "a", weight: "4.00")))
        let amounts = try evaluate(state)
        XCTAssertEqual(amounts.preview?["a"], "4.00")
        // The other people's amounts fill themselves in with the rest.
        XCTAssertEqual(amounts.preview, ["a": "4.00", "b": "3.00", "c": "3.00"])
        XCTAssertEqual(amounts.amounts["b"]?.value, "3.00")
        XCTAssertEqual(amounts.input?.splitMode, .amount)
    }

    /// Several payers must add up; a negative amount is income.
    func testSeveralPayersAndARefund() throws {
        var state = try newExpense()
        state = try edit(state, .fields(.init(fields: .init(title: "Refund"))))
        state = try edit(state, .amount(.init(amount: "-6.00")))
        XCTAssertTrue(try evaluate(state).income)
        state = try edit(state, .payerMode(.init(payerMode: .several)))
        state = try edit(state, .payerAmount(.init(participantId: "a", amount: "-2.00")))
        XCTAssertEqual(try evaluate(state).remainder, "Assigned $2.00 more than the amount")
        XCTAssertFalse(try evaluate(state).issues.isEmpty)
        state = try edit(state, .payerAmount(.init(participantId: "c", amount: "-4.00")))
        let result = try evaluate(state)
        XCTAssertNil(result.remainder)
        XCTAssertEqual(result.issues, [])
        XCTAssertEqual(result.input?.payers.map(\.participantId), ["a", "c"])
    }

    /// A draft the server would refuse shows the web's field messages and builds no payload.
    func testAnInvalidDraftHasIssuesAndNoInput() throws {
        let result = try evaluate(try newExpense())
        XCTAssertNil(result.input)
        XCTAssertTrue(result.issues.contains { $0.field == "title" })
        XCTAssertTrue(result.issues.contains { $0.field == "amount" })
    }

    func testAPaymentChecksItsPeopleAndAmount() throws {
        func payment(from: String, to: String, amount: String) throws -> Bridge.Calls.Payment.Output {
            try Ledger.run(Bridge.Calls.Payment.self, .init(fields: .init(from: from, to: to, amount: amount, currency: .usd, date: "2026-12-13", note: ""), people: people, documents: [], separator: "."))
        }
        XCTAssertEqual(try payment(from: "a", to: "a", amount: "5").message, "Sender and recipient must be different people.")
        XCTAssertEqual(try payment(from: "a", to: "b", amount: "0").message, "Enter an amount greater than zero.")
        let ok = try payment(from: "a", to: "b", amount: "5.00")
        XCTAssertNil(ok.message)
        XCTAssertEqual(ok.input?.kind, .payment)
        XCTAssertEqual(ok.input?.payers.first?.participantId, "a")
        XCTAssertEqual(ok.input?.shares.map(\.participantId), ["b"])
    }

    /// Numeric fields: the keypad, the sign control and the live messages come from the web's rules,
    /// and invalid text stays as typed and builds no payload, so the app never saves a changed amount.
    func testNumericFieldsFollowTheWebsRules() throws {
        var state = try newExpense()
        state = try edit(state, .fields(.init(fields: .init(title: "Rent"))))
        state = try edit(state, .currency(.init(currency: .jpy)))
        state = try edit(state, .amount(.init(amount: "300.0")))
        let yen = try evaluate(state)
        XCTAssertEqual(yen.keypads.amount, .numeric)
        XCTAssertEqual(yen.issues.first { $0.field == "amount" }?.message, "JPY amounts have no decimal places.")
        XCTAssertEqual(yen.issues.first { $0.field == "amount" }?.live, true)
        XCTAssertNil(yen.input)
        XCTAssertEqual(state.amount, "300.0")

        state = try edit(state, .currency(.init(currency: .usd)))
        state = try edit(state, .amount(.init(amount: "12.340")))
        XCTAssertEqual(try evaluate(state).keypads.amount, .decimal)
        XCTAssertEqual(try evaluate(state).issues.first { $0.field == "amount" }?.message, "USD amounts have at most 2 decimal places.")
        // Unfinished text waits for the save.
        state = try edit(state, .amount(.init(amount: "12.")))
        XCTAssertEqual(try evaluate(state).issues.first { $0.field == "amount" }?.live, false)

        // A refund through the sign control, with several payers that each need the same sign.
        state = try edit(state, .amount(.init(amount: "12.30")))
        state = try edit(state, .negate(.init(field: .amount)))
        XCTAssertEqual(state.amount, "-12.30")
        state = try edit(state, .payerMode(.init(payerMode: .several)))
        state = try edit(state, .payerAmount(.init(participantId: "c", amount: "-10.00")))
        state = try edit(state, .payerAmount(.init(participantId: "a", amount: "2.30")))
        let refund = try evaluate(state)
        XCTAssertEqual(refund.signs.payers["a"], true)
        XCTAssertEqual(refund.issues.first { $0.row?.participantId == "a" }?.live, true)
        state = try edit(state, .negate(.init(field: .payers, participantId: "a")))
        XCTAssertEqual(state.payerAmounts["a"], "-2.30")
        XCTAssertEqual(try evaluate(state).issues, [])

        // In a comma locale, a period typed as a thousands separator is refused, not read as a decimal.
        state = try edit(state, .payerAmount(.init(participantId: "a", amount: "2,30")))
        XCTAssertEqual(try evaluate(state, separator: ",").issues.first { $0.row?.participantId == "a" }?.message, "Use “,” for decimals, without thousands separators.")
    }

    /// The field shows the phone's separator and the state keeps a period; the swap is its own inverse.
    func testTheDecimalSeparatorSwapsBothWays() throws {
        func entry(_ text: String, _ separator: String) throws -> String { try Ledger.run(Bridge.Calls.EntryText.self, .init(text: text, separator: separator)) }
        XCTAssertEqual(try entry("12,5", ","), "12.5")
        XCTAssertEqual(try entry("12.5", ","), "12,5")
        XCTAssertEqual(try entry("1.234,5", ","), "1,234.5")
        XCTAssertEqual(try entry("1,5", "."), "1,5")
        XCTAssertEqual(Words.entry(Words.entry("1.5")), "1.5")
    }

    func testAPaymentAmountIsCheckedOnTheField() throws {
        func payment(_ amount: String, _ currency: Api.CurrencyCode) throws -> Bridge.Calls.Payment.Output {
            try Ledger.run(Bridge.Calls.Payment.self, .init(fields: .init(from: "a", to: "b", amount: amount, currency: currency, date: "2026-12-13", note: ""), people: people, documents: [], separator: "."))
        }
        XCTAssertEqual(try payment("5.000", .usd).amount?.message, "USD amounts have at most 2 decimal places.")
        XCTAssertEqual(try payment("-5", .usd).amount?.message, "A payment cannot be negative.")
        XCTAssertEqual(try payment("5", .jpy).keypad, .numeric)
        XCTAssertEqual(try payment("4.5", .usd).input?.amount, "4.50")
    }

    /// The texts the screens show come from the web's own functions.
    func testTexts() throws {
        XCTAssertEqual(Words.money("1234.5", .usd), "$1,234.5")
        let owe = Words.net("-12.30", you: true)
        XCTAssertEqual(owe.tone, .owe)
        XCTAssertEqual(owe.magnitude, "12.30")
        XCTAssertTrue(Words.net("0.00", you: true).zero)
        XCTAssertFalse(Words.day("2026-12-13").isEmpty)
        XCTAssertEqual(Words.title("Dinner", vendor: "Cafe"), try Ledger.run(Bridge.Calls.Title.self, .init(title: "Dinner", vendor: "Cafe")))
        let labels = try Ledger.run(Bridge.Calls.Labels.self, Api.NoPayload())
        XCTAssertEqual(labels.splitModes["evenly"], "Evenly")
        XCTAssertEqual(labels.recurrences["monthly"], "Monthly")
        XCTAssertEqual(try Ledger.run(Bridge.Calls.Headings.self, .init(dates: ["2999-01-01"])), ["Upcoming"])
        XCTAssertFalse(try Ledger.run(Bridge.Calls.Moment.self, .init(time: "2026-12-13T12:00:00.000Z")).isEmpty)
        XCTAssertTrue(try Ledger.run(Bridge.Calls.DeleteConsequences.self, .init(status: .init(rawValue: "joined"), inExpenses: false)).hasPrefix("Their access to the group ends now."))
        let deleted = [Api.Participant(id: "d", name: "Dee", deletedAt: "2026-12-01T00:00:00.000Z")] + people
        XCTAssertEqual(try Ledger.run(Bridge.Calls.Selectable.self, .init(people: deleted, keep: [])), ["a", "b", "c"])
        XCTAssertEqual(try Ledger.run(Bridge.Calls.Selectable.self, .init(people: deleted, keep: ["d"])), ["d", "a", "b", "c"])
        XCTAssertFalse(try Ledger.run(Bridge.Calls.Currencies.self, Api.NoPayload()).isEmpty)
    }

    /// A server newer than the app: its currencies show once registered, and an entry with an unknown rule does not open in the editor.
    func testValuesFromANewerServer() throws {
        XCTAssertEqual(try Ledger.run(Bridge.Calls.Register.self, .init(currencies: [.init(code: "XTS", name: "Test Crown", symbol: "T$", decimals: 3)])), 1)
        XCTAssertEqual(Words.money("1.500", Api.CurrencyCode(rawValue: "XTS")), "T$1.500")
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "expenses.detail", withExtension: "json"))
        struct Message: Decodable { struct Exit: Decodable { let value: Api.ExpenseDetail }; let exit: Exit }
        var expense = try JSONDecoder().decode([Message].self, from: Data(contentsOf: url))[0].exit.value.expense
        XCTAssertTrue(Supported.edits(expense))
        expense.splitMode = Api.SplitMode(rawValue: "byIncome")
        XCTAssertFalse(Supported.edits(expense))
        // The bundle knows the web form's rules, which the generated contract lists too.
        XCTAssertEqual(Supported.rules.splitModes, Api.SplitMode.known)
    }

    /// The editor sheet reads the group again when an entry names someone its people lack,
    /// and picks the payment form only for one sender and one recipient (isSimplePayment).
    func testTheEditorSheetOpensTheFormThatFits() throws {
        func value<Value: Decodable>(_ name: String, _: Value.Type) throws -> Value {
            let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: "json"))
            return try JSONDecoder().decode([Recorded<Value>].self, from: Data(contentsOf: url))[0].exit.value
        }
        let group = try value("groups.get", Api.Group.self)
        let detail = try value("expenses.detail", Api.ExpenseDetail.self)
        XCTAssertTrue(EntryEditor.knowsEveryone(detail, in: group))
        var stale = group
        stale.participants.removeAll { $0.id == "syn-cara-p" }
        XCTAssertFalse(EntryEditor.knowsEveryone(detail, in: stale))

        var payment = detail.expense
        XCTAssertFalse(EntryEditor.isSimplePayment(payment))
        payment.kind = .payment
        payment.shares = [payment.shares[1]]
        XCTAssertTrue(EntryEditor.isSimplePayment(payment))
        payment.shares = Array(detail.expense.shares.prefix(2))
        XCTAssertFalse(EntryEditor.isSimplePayment(payment))
    }

    /// A people change keeps the typed settings, and moves their revision on only when it expected the same one.
    func testAPeopleChangeKeepsTheSettingsDraft() throws {
        struct Message: Decodable { struct Exit: Decodable { let value: Api.GroupDetails }; let exit: Exit }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "groups.details", withExtension: "json"))
        let details = try JSONDecoder().decode([Message].self, from: Data(contentsOf: url))[0].exit.value
        var draft = SettingsDraft(details)
        draft.name = "Typed name"
        draft.peopleSaved(expected: details.revision, revision: details.revision + 1)
        XCTAssertEqual(draft.name, "Typed name")
        XCTAssertEqual(draft.revision, details.revision + 1)
        // Someone else saved in between: the save still names the revision the form opened at, and gets the conflict.
        draft.peopleSaved(expected: details.revision + 5, revision: details.revision + 6)
        XCTAssertEqual(draft.revision, details.revision + 1)

        // After its own save, the form names the saved revision even when the read after it failed.
        let unread = draft.saved(revision: details.revision + 2, fresh: nil)
        XCTAssertEqual(unread.revision, details.revision + 2)
        XCTAssertEqual(unread.name, "Typed name")
        // A read at or after the save reopens the form as the server keeps it.
        var stored = details
        stored.revision = details.revision + 2
        stored.name = "Stored name"
        let reopened = draft.saved(revision: details.revision + 2, fresh: stored)
        XCTAssertEqual(reopened.name, "Stored name")
        XCTAssertEqual(reopened.revision, details.revision + 2)
    }

    /// A group where the account has no person shows that, not "Settled up".
    func testAnUnlinkedGroupIsNotSettledUp() throws {
        struct Message: Decodable { struct Exit: Decodable { let value: Api.AccountBalances }; let exit: Exit }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "feed.balances", withExtension: "json"))
        var account = try JSONDecoder().decode([Message].self, from: Data(contentsOf: url))[0].exit.value
        guard case .open(let lines) = Standing.of("syn-household", in: account) else { return XCTFail("The household has an open balance") }
        XCTAssertFalse(lines.isEmpty)
        XCTAssertEqual(Standing.of("syn-other", in: account), .settled)
        account.unboundGroupIds = ["syn-other"]
        XCTAssertEqual(Standing.of("syn-other", in: account), .unlinked)
    }

    /// The same month of two years makes two bars, which the axis labels alike.
    func testTheStatsChartKeepsEachYearsMonths() throws {
        struct Message: Decodable { struct Exit: Decodable { let value: Api.StatsOverview }; let exit: Exit }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "stats.overview", withExtension: "json"))
        var months = try JSONDecoder().decode([Message].self, from: Data(contentsOf: url))[0].exit.value.months
        var earlier = try XCTUnwrap(months.first)
        earlier.month = "2025-01"
        months.insert(earlier, at: 0)
        let bars = StatsScreen.bars(months)
        XCTAssertEqual(bars.count, months.count)
        XCTAssertEqual(Set(bars.map(\.id)).count, bars.count)
        XCTAssertEqual(Words.month(bars[0].id, style: .short), Words.month(bars[1].id, style: .short))
    }

    /// A create that an earlier attempt saved says so: an expense opens in its editor, a payment leaves.
    func testAnAlreadySavedEntrySaysSo() {
        XCTAssertEqual(EntryEditor.alreadySaved(after: .newExpense).text, "This expense was already saved.")
        XCTAssertFalse(EntryEditor.alreadySaved(after: .newExpense).leave)
        XCTAssertEqual(EntryEditor.alreadySaved(after: .newPayment(nil, nil)).text, "This payment was already saved.")
        XCTAssertTrue(EntryEditor.alreadySaved(after: .newPayment(nil, nil)).leave)
    }

    /// The Log lines read as the web's Log tab.
    func testActivityLines() throws {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "history.activities", withExtension: "json"))
        struct Message: Decodable { struct Exit: Decodable { let value: Api.ActivityPage }; let exit: Exit }
        let page = try JSONDecoder().decode([Message].self, from: Data(contentsOf: url))[0].exit.value
        let lines = try Ledger.run(Bridge.Calls.Activities.self, page.activities.map {
            .init(id: $0.id, time: $0.time, type: $0.type, actorName: $0.actorName, data: $0.data, expenseRevision: $0.expenseRevision, source: $0.source)
        })
        XCTAssertEqual(lines.count, page.activities.count)
        XCTAssertTrue(lines.allSatisfy { !$0.parts.isEmpty && !$0.group.isEmpty })
    }

    /// The editor opens a saved expense as the web editor does, and saving the default split keeps it for the group.
    func testSavedExpenseAndSplitDefaults() throws {
        let groupId = "bridge-defaults-\(UUID().uuidString)"
        var state = try Ledger.run(Bridge.Calls.FromExpense.self, .init(
            expense: .init(kind: .expense, title: "Rent", notes: "", categoryId: 0, expenseDate: "2026-12-01", currency: .usd, amount: "100.00",
                           splitMode: .shares, payers: [.init(participantId: "a", amount: "100.00")],
                           shares: [.init(participantId: "a", weight: "3"), .init(participantId: "b", weight: "1")], recurrence: .monthly),
            people: people, documents: []))
        XCTAssertEqual(state.weights["a"], "3")
        XCTAssertEqual(state.selected["c"], false)
        XCTAssertEqual(try evaluate(state).preview, ["a": "75.00", "b": "25.00"])
        state = try edit(state, .fields(.init(fields: .init(saveDefault: true))))
        XCTAssertTrue(try Ledger.run(Bridge.Calls.SaveDefaults.self, .init(groupId: groupId, state: state, people: people)))
        let next = try Ledger.run(Bridge.Calls.NewExpense.self, .init(groupId: groupId, people: people, viewer: "c", defaultCurrency: .usd))
        XCTAssertEqual(next.splitMode, .shares)
        XCTAssertEqual(next.weights["a"], "3")
    }
}
