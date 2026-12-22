import Foundation

/// A failed call, as the web words it (describeError in src/client/errors.ts).
struct Failure: LocalizedError, Equatable {
    enum Kind: String, Decodable { case conflict, refused, unknown }
    let kind: Kind
    let message: String
    /// The contract's error, when the server answered with one.
    let declared: Api.DeclaredError?
    var errorDescription: String? { message }

    var signedOut: Bool {
        if case .unauthorized = declared { return true }
        return false
    }

    var notFound: Bool {
        if case .notFound = declared { return true }
        return false
    }

    /// The record is gone for this account: deleted, or the account left the group.
    var gone: Bool {
        switch declared {
        case .notFound, .forbidden: true
        default: false
        }
    }

    /// The words of a failure, from the web's own rules (describeError). `write`: a write
    /// that keeps its idempotency key, so the text for no answer says a retry is safe.
    @MainActor static func describe(_ declared: Api.DeclaredError?, write: Bool) -> Failure {
        let error: Api.JSONValue
        do {
            // describeError reads any value without a known tag as "no answer".
            error = try declared.map { try JSONDecoder().decode(Api.JSONValue.self, from: JSONEncoder().encode($0)) } ?? .object(["_tag": .string("RpcFailure")])
        } catch {
            fatalError("A declared error did not encode: \(error)")
        }
        let text = Ledger.must(Bridge.Calls.Failure.self, .init(error: error, write: write))
        return Failure(kind: Kind(rawValue: text.kind.rawValue) ?? .unknown, message: text.message, declared: declared)
    }
}

/// Calls the server's RPC endpoint, as the web client does (src/client/rpc.ts):
/// the same JSON protocol, the session cookie, and the app's origin. Calls made
/// within the same 5 ms share one POST, as the web's do: a screen that starts its
/// reads together waits for one round trip.
@MainActor final class Client {
    let base: URL
    let cookie: String
    /// Called once when the server no longer accepts the session.
    var signedOut: (() -> Void)?
    /// Called before the client returns an answer with currencies that this app's
    /// contract does not list, so the bundle knows them before a screen shows money
    /// in them (AppState.learn). It throws when it cannot learn them.
    var unknownCurrencies: ((Set<String>) async throws -> Void)?
    /// Called with the builds that each RPC answer publishes, so the app learns a new
    /// minimum from any call (Session.published).
    var published: ((PublishedBuilds) -> Void)?
    var firstHome: HomeRead?
    private let http: URLSession
    private var next = 0
    /// The calls that the next POST sends: each one's ID and encoded request.
    private var queue: [(id: String, request: Data)] = []
    /// Where the answer body of each call goes, from its queueing until its POST answers or its caller stops waiting.
    private var waiting: [String: CheckedContinuation<Data, any Error>] = [:]
    /// The number of the current batch window, so a window's timer sends only its own batch.
    private var window = 0
    /// Runs its action when a batch window ends; a test runs each one when it chooses.
    private let schedule: @MainActor (@escaping @MainActor () -> Void) -> Void
    /// How long the first call of a batch waits for others: BATCH_WINDOW_MS in src/client/rpc.ts.
    private static let batchWindow: Duration = .milliseconds(5)
    /// MAX_RPC_BATCH in src/server/main/app.ts: the server refuses a POST with more calls.
    private static let batchLimit = 32

    /// `protocols`: URL protocols that answer before the network, and `schedule`: the end of each batch window, for tests.
    init(base: URL, cookie: String, protocols: [AnyClass] = [], schedule: @escaping @MainActor (@escaping @MainActor () -> Void) -> Void = Client.afterBatchWindow) {
        self.base = base
        self.cookie = cookie
        self.schedule = schedule
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = protocols + (configuration.protocolClasses ?? [])
        // The app sends its one cookie itself and keeps no cookie jar.
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.timeoutIntervalForRequest = 25
        http = URLSession(configuration: configuration)
    }

    private struct Request<Payload: Encodable>: Encodable {
        let _tag = "Request"
        let id: String
        let tag: String
        let payload: Payload
        let headers: [String] = []
    }

    private enum Exit<Success: Decodable>: Decodable {
        case success(Success)
        case failure(Api.DeclaredError?)

        private enum Keys: String, CodingKey { case _tag, value, cause }
        private struct Cause: Decodable {
            let _tag: String
            let error: Api.DeclaredError?
        }

        init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: Keys.self)
            if try container.decode(String.self, forKey: ._tag) == "Success" {
                self = .success(try container.decode(Success.self, forKey: .value))
            } else {
                let causes = try container.decodeIfPresent([Cause].self, forKey: .cause) ?? []
                self = .failure(causes.first { $0._tag == "Fail" }?.error)
            }
        }
    }

    private struct Message<Success: Decodable>: Decodable {
        let _tag: String
        let requestId: String?
        let exit: Exit<Success>?
    }

    /// The tag and the request of a message, read without its exit.
    private struct Header: Decodable {
        let _tag: String
        let requestId: String?
    }

    /// The exit of one call in the messages of its POST, or nil when none came. Only that call's
    /// exit decodes as its success type, so another call's answer is no contract break, and only
    /// its own currencies count.
    private struct Answer<Success: Decodable>: Decodable {
        static var request: CodingUserInfoKey { CodingUserInfoKey(rawValue: "agentsplit.request")! }
        let exit: Exit<Success>?

        init(from decoder: any Decoder) throws {
            let id = decoder.userInfo[Self.request] as? String
            var messages = try decoder.unkeyedContainer()
            var found: Exit<Success>?
            while !messages.isAtEnd {
                let message = try messages.superDecoder()
                let header = try Header(from: message)
                if found == nil, header._tag == "Exit", header.requestId == id { found = try Message<Success>(from: message).exit }
            }
            exit = found
        }
    }

    /// Plain HTTP headers of every request to the server: the session, the origin, and
    /// this build, so the server can count the builds in use and refuse one it no longer supports.
    func authorize(_ request: inout URLRequest) {
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        request.setValue(Config.origin(of: base), forHTTPHeaderField: "Origin")
        // The server's name for this platform (CLIENT_PLATFORMS in src/shared/vocabulary.ts).
        request.setValue("ios", forHTTPHeaderField: ClientHeaders.platform)
        request.setValue(Config.version, forHTTPHeaderField: ClientHeaders.version)
        if let build = Config.build { request.setValue(build, forHTTPHeaderField: ClientHeaders.build) }
    }

    /// Runs one procedure. Throws a Failure; `write` picks the text when no answer came back.
    func call<P: RpcProcedure>(_ procedure: P.Type, _ payload: P.Payload, write: Bool = false) async throws -> P.Success {
        try await decode(prepare(procedure, payload), write: write)
    }

    /// Keep the wire reply until the screen can check its currencies and session.
    struct Reply<P: RpcProcedure>: Sendable {
        let payload: P.Payload
        fileprivate let id: String
        fileprivate let data: Data?
    }

    func prepare<P: RpcProcedure>(_ procedure: P.Type, _ payload: P.Payload) async -> Reply<P> {
        next += 1
        let id = String(next)
        let data = try? await send(id: id, request: JSONEncoder().encode(Request(id: id, tag: P.tag, payload: payload)))
        return Reply(payload: payload, id: id, data: data)
    }

    func decode<P: RpcProcedure>(_ reply: Reply<P>, write: Bool = false) async throws -> P.Success {
        guard let data = reply.data else { throw Failure.describe(nil, write: write) }
        let id = reply.id
        // The answer can come before the cancellation ends the wait; a caller that stopped waiting still gets no answer.
        if Task.isCancelled { throw Failure.describe(nil, write: write) }
        let answer: Answer<P.Success>
        let seen = OpenValues()
        do {
            let decoder = JSONDecoder()
            decoder.userInfo[OpenValues.key] = seen
            decoder.userInfo[Answer<P.Success>.request] = id
            answer = try decoder.decode(Answer<P.Success>.self, from: data)
        } catch {
            // A body this version cannot read is a contract break: say so loudly in debug builds.
            assertionFailure("Could not decode \(P.tag): \(error)")
            throw Failure.describe(nil, write: write)
        }
        guard let exit = answer.exit else { throw Failure.describe(nil, write: write) }
        switch exit {
        case .success(let value):
            let currencies = seen.values(of: Api.CurrencyCode.self)
            // reference.get is where the app learns currencies, so its own answer is not checked.
            if !currencies.isEmpty, P.tag != Api.Rpc.ReferenceGet.tag {
                try await unknownCurrencies?(currencies)
                // Learning waits for another read; a caller that stopped waiting meanwhile gets no answer.
                if Task.isCancelled { throw Failure.describe(nil, write: write) }
            }
            return value
        case .failure(let declared):
            let failure = Failure.describe(declared, write: write)
            if failure.signedOut { signedOut?() }
            throw failure
        }
    }

    func call<P: RpcProcedure>(_ procedure: P.Type, write: Bool = false) async throws -> P.Success where P.Payload == Api.NoPayload {
        try await call(procedure, Api.NoPayload(), write: write)
    }

    /// Queues one encoded call for the next POST and returns that POST's answer body. The first call
    /// of a batch starts the batch window; a full batch goes at once. A caller that stops waiting gets
    /// no answer at once, as with a POST of its own, so a stale answer cannot replace a newer one.
    private func send(id: String, request: Data) async throws -> Data {
        try Task.checkCancellation()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { answer in
                waiting[id] = answer
                queue.append((id: id, request: request))
                if queue.count == Self.batchLimit {
                    flush()
                } else if queue.count == 1 {
                    let mine = window
                    schedule { if self.window == mine { self.flush() } }
                }
            }
        } onCancel: {
            Task { @MainActor in self.stopWaiting(id) }
        }
    }

    /// Runs `send` when the batch window ends.
    static func afterBatchWindow(_ send: @escaping @MainActor () -> Void) {
        Task {
            try? await Task.sleep(for: batchWindow)
            send()
        }
    }

    /// Ends call `id` without its answer. A call already in a POST stays in it; its answer is dropped.
    /// A queue that it leaves empty ends its window, so the next call starts a full window of its own.
    private func stopWaiting(_ id: String) {
        queue.removeAll { $0.id == id }
        if queue.isEmpty { window += 1 }
        waiting.removeValue(forKey: id)?.resume(throwing: CancellationError())
    }

    /// Sends the queued calls as one POST, and gives each call that still waits the answer body, or the error when no answer came.
    private func flush() {
        window += 1
        let batch = queue
        queue = []
        guard !batch.isEmpty else { return }
        Task {
            var request = URLRequest(url: base.appending(path: "api/rpc"))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            authorize(&request)
            request.httpBody = Data("[".utf8) + Data(batch.map(\.request).joined(separator: Data(",".utf8))) + Data("]".utf8)
            do {
                let (body, response) = try await http.data(for: request)
                guard let response = response as? HTTPURLResponse, (200..<300).contains(response.statusCode) else { throw URLError(.badServerResponse) }
                // Only an answer of the RPC handler publishes the builds; a maintenance page or a proxy error says nothing about them.
                published?(PublishedBuilds(response))
                for call in batch { waiting.removeValue(forKey: call.id)?.resume(returning: body) }
            } catch {
                for call in batch { waiting.removeValue(forKey: call.id)?.resume(throwing: error) }
            }
        }
    }

    /// A receipt's bytes from its downloadUrl, read with the session. The server may redirect to storage.
    func receipt(_ url: URL) async throws -> Data {
        var request = URLRequest(url: url)
        authorize(&request)
        let (data, response) = try await http.data(for: request, delegate: ReceiptRedirect())
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
            throw Failure(kind: .unknown, message: "Could not load the receipt.", declared: nil)
        }
        return data
    }

    /// Uploads a PDF receipt to a group, as the web's form does (POST /api/receipts), and returns it for a draft.
    /// Throws a Failure with the server's own text when the server refuses the file.
    func uploadReceipt(_ pdf: Data, groupId: String) async throws -> Bridge.FormDocument {
        let boundary = "agentsplit-" + UUID().uuidString
        var request = URLRequest(url: base.appending(path: "api/receipts"))
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        authorize(&request)
        request.httpBody = ReceiptFile.form(pdf, groupId: groupId, boundary: boundary)
        // An upload has no idempotency key, so its lost answer reads as that of a read.
        guard let (data, response) = try? await http.data(for: request), let status = (response as? HTTPURLResponse)?.statusCode else {
            throw Failure.describe(nil, write: false)
        }
        guard (200..<300).contains(status) else {
            // HttpErrorBody in src/shared/errors.ts. A proxy in front of the server answers without one.
            struct Refusal: Decodable { let error: String }
            let message = (try? JSONDecoder().decode(Refusal.self, from: data))?.error ?? "Upload failed (\(status))"
            let failure = Failure(kind: status < 500 ? .refused : .unknown, message: message, declared: status == 401 ? .unauthorized(.init()) : nil)
            if failure.signedOut { signedOut?() }
            throw failure
        }
        do {
            return try JSONDecoder().decode(Bridge.FormDocument.self, from: data)
        } catch {
            assertionFailure("Could not decode the uploaded receipt: \(error)")
            throw Failure.describe(nil, write: false)
        }
    }
}

/// The builds that an RPC answer published (BuildHeaders in Contract.swift): the minimum that the
/// server supports, the one it recommends, and the App Store page. Each is nil when the answer names none.
struct PublishedBuilds: Equatable, Sendable {
    let minimum: String?
    let recommended: String?
    let storeURL: URL?

    init(minimum: String?, recommended: String?, storeURL: URL?) {
        self.minimum = minimum
        self.recommended = recommended
        self.storeURL = storeURL
    }

    init(_ response: HTTPURLResponse) {
        minimum = response.value(forHTTPHeaderField: BuildHeaders.minimum)
        recommended = response.value(forHTTPHeaderField: BuildHeaders.recommended)
        // Only an https page with a host opens, so a bad value shows no button rather than a broken one.
        storeURL = response.value(forHTTPHeaderField: BuildHeaders.storeUrl).flatMap(URL.init(string:)).flatMap { url in
            url.scheme?.lowercased() == "https" && url.host()?.isEmpty == false ? url : nil
        }
    }
}

/// A fresh key for one write; a retry of the same draft reuses it (newIdempotencyKey).
func newIdempotencyKey() -> String { UUID().uuidString.lowercased() }

/// A caller-chosen ID for a new record: 21 URL-safe characters (randomId).
func newRecordID() -> String {
    let alphabet = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
    var generator = SystemRandomNumberGenerator()
    return String((0..<21).map { _ in alphabet[Int.random(in: 0..<alphabet.count, using: &generator)] })
}

/// Follows a receipt's redirect to storage without the session cookie: the
/// presigned storage URL needs none, and the cookie must not leave the server's host.
final class ReceiptRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? {
        var next = request
        if next.url?.host != task.originalRequest?.url?.host { next.setValue(nil, forHTTPHeaderField: "Cookie") }
        return next
    }
}
