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
/// the same JSON protocol, the session cookie, and the app's origin.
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
    private let http: URLSession
    private var next = 0

    /// `protocols`: URL protocols that answer before the network, for tests.
    init(base: URL, cookie: String, protocols: [AnyClass] = []) {
        self.base = base
        self.cookie = cookie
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
        next += 1
        let id = String(next)
        var request = URLRequest(url: base.appending(path: "api/rpc"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        authorize(&request)
        request.httpBody = try JSONEncoder().encode([Request(id: id, tag: P.tag, payload: payload)])
        let data: Data
        do {
            let (body, response) = try await http.data(for: request)
            guard let response = response as? HTTPURLResponse, (200..<300).contains(response.statusCode) else {
                throw Failure.describe(nil, write: write)
            }
            // Only an answer of the RPC handler publishes the builds; a maintenance page or a proxy error says nothing about them.
            published?(PublishedBuilds(response))
            data = body
        } catch let failure as Failure {
            throw failure
        } catch {
            throw Failure.describe(nil, write: write)
        }
        let messages: [Message<P.Success>]
        let seen = OpenValues()
        do {
            let decoder = JSONDecoder()
            decoder.userInfo[OpenValues.key] = seen
            messages = try decoder.decode([Message<P.Success>].self, from: data)
        } catch {
            // A body this version cannot read is a contract break: say so loudly in debug builds.
            assertionFailure("Could not decode \(P.tag): \(error)")
            throw Failure.describe(nil, write: write)
        }
        guard let exit = messages.first(where: { $0._tag == "Exit" && $0.requestId == id })?.exit else {
            throw Failure.describe(nil, write: write)
        }
        switch exit {
        case .success(let value):
            let currencies = seen.values(of: Api.CurrencyCode.self)
            // reference.get is where the app learns currencies, so its own answer is not checked.
            if !currencies.isEmpty, P.tag != Api.Rpc.ReferenceGet.tag { try await unknownCurrencies?(currencies) }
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

    /// A receipt image, read with the session like any other request.
    /// A receipt's bytes from its downloadUrl, which may redirect to storage.
    func image(_ url: URL) async throws -> Data {
        var request = URLRequest(url: url)
        authorize(&request)
        let (data, response) = try await http.data(for: request, delegate: ReceiptRedirect())
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
            throw Failure(kind: .unknown, message: "Could not load the receipt.", declared: nil)
        }
        return data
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
