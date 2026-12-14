import AuthenticationServices
import CryptoKit
import Foundation
import Security
import SwiftUI

/// The signed-in web session of this iPhone: Better Auth's session cookie, as a
/// browser holds it, kept in the Keychain. Signing in uses Better Auth's native
/// Google sign-in: the app gets a Google ID token, and the server checks it and
/// starts a session (POST /api/auth/sign-in/social with `idToken`).
@MainActor @Observable final class Session {
    enum State: Equatable {
        case restoring
        case signedOut(String?)
        /// A saved session that the server could not check now.
        case unreachable(String)
        case signedIn(Api.Me)
    }

    private(set) var state = State.restoring
    private(set) var client: Client?
    private(set) var reference: Api.Reference?
    private let http: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.timeoutIntervalForRequest = 25
        return URLSession(configuration: configuration)
    }()

    /// Reads the saved session and checks it with the server.
    func restore() async {
        do {
            var cookie = try Keychain.read()
#if DEBUG
            if let test = Config.testSession { cookie = test }
#endif
            guard let cookie else { state = .signedOut(nil); return }
            try await start(cookie: cookie)
        } catch {
            state = .unreachable(error.localizedDescription)
        }
    }

    private func start(cookie: String) async throws {
        let client = Client(base: Config.baseURL, cookie: cookie)
        let me = try await client.call(Api.Rpc.SessionMe.self)
        guard let me else {
            try Keychain.clear()
            state = .signedOut("Your session ended. Sign in again.")
            return
        }
        let reference = try await client.call(Api.Rpc.ReferenceGet.self)
        Self.register(reference)
        client.signedOut = { [weak self] in self?.ended() }
        self.client = client
        self.reference = reference
        state = .signedIn(me)
        await refresh(client)
    }

    /// Better Auth extends a session when its client reads it, as the web app does once per load.
    private func refresh(_ client: Client) async {
        var request = URLRequest(url: Config.baseURL.appending(path: "api/auth/get-session"))
        client.authorize(&request)
        guard let (_, response) = try? await http.data(for: request), let response = response as? HTTPURLResponse else { return }
        if let renewed = Self.sessionCookie(response), renewed != client.cookie { try? Keychain.store(renewed) }
    }

    private func ended() {
        try? Keychain.clear()
        client = nil
        state = .signedOut("Your session ended. Sign in again.")
    }

    /// The `name=value` of Better Auth's session cookie in a response.
    static func sessionCookie(_ response: HTTPURLResponse) -> String? {
        let headers = response.allHeaderFields.reduce(into: [String: String]()) { result, item in
            if let key = item.key as? String, let value = item.value as? String { result[key] = value }
        }
        guard let url = response.url else { return nil }
        let cookie = HTTPCookie.cookies(withResponseHeaderFields: headers, for: url)
            .first { $0.name.hasSuffix("better-auth.session_token") && !$0.value.isEmpty }
        return cookie.map { "\($0.name)=\($0.value)" }
    }

    func signIn(browser: WebAuthenticationSession) async {
        guard let clientID = Config.googleClientID else {
            state = .signedOut("Google sign-in is not set up in this build of the app.")
            return
        }
        do {
            let google = try await GoogleSignIn(clientID: clientID).idToken(browser: browser)
            var request = URLRequest(url: Config.baseURL.appending(path: "api/auth/sign-in/social"))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(Config.origin, forHTTPHeaderField: "Origin")
            struct Body: Encodable {
                struct Token: Encodable { let token, nonce: String }
                let provider = "google"
                let idToken: Token
            }
            request.httpBody = try JSONEncoder().encode(Body(idToken: .init(token: google.token, nonce: google.nonce)))
            let (data, response) = try await http.data(for: request)
            guard let response = response as? HTTPURLResponse else { throw SignInFailure.noAnswer }
            guard (200..<300).contains(response.statusCode), let cookie = Self.sessionCookie(response) else {
                struct Refusal: Decodable { let message: String? }
                let message = (try? JSONDecoder().decode(Refusal.self, from: data))?.message
                throw SignInFailure.refused(message ?? "AgentSplit did not accept the sign-in (HTTP \(response.statusCode)).")
            }
            try Keychain.store(cookie)
            try await start(cookie: cookie)
        } catch ASWebAuthenticationSessionError.canceledLogin {
            state = .signedOut(nil)
        } catch {
            state = .signedOut(error.localizedDescription)
        }
    }

    /// Ends the session on the server, then forgets it here.
    func signOut() async -> String? {
        var problem: String?
        if let client {
            var request = URLRequest(url: Config.baseURL.appending(path: "api/auth/sign-out"))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = Data("{}".utf8)
            client.authorize(&request)
            let answer = try? await http.data(for: request)
            if (answer?.1 as? HTTPURLResponse)?.statusCode != 200 {
                problem = "The server did not confirm the sign-out. This iPhone no longer keeps the session."
            }
        }
        do { try Keychain.clear() } catch { return error.localizedDescription }
        client = nil
        state = .signedOut(problem)
        return problem
    }

    /// The server's currencies, so money in a currency newer than this app still shows (the bridge's register call).
    static func register(_ reference: Api.Reference) {
        _ = Ledger.must(Bridge.Calls.Register.self, .init(currencies: reference.currencies.map {
            .init(code: $0.code.rawValue, name: $0.name, symbol: $0.symbol, decimals: $0.decimals)
        }))
    }

    /// After the account is deleted, the server has ended every session.
    func forget() {
        try? Keychain.clear()
        client = nil
        state = .signedOut(nil)
    }
}

enum SignInFailure: LocalizedError {
    case noAnswer, refused(String), google(String)
    var errorDescription: String? {
        switch self {
        case .noAnswer: "The server did not answer. Try again."
        case .refused(let message), .google(let message): message
        }
    }
}

/// Google's OAuth flow for an installed app: PKCE, the reversed client ID as
/// the redirect scheme, and a nonce that ties the ID token to this sign-in.
struct GoogleSignIn {
    let clientID: String

    /// "123-abc.apps.googleusercontent.com" redirects to "com.googleusercontent.apps.123-abc".
    var scheme: String { clientID.split(separator: ".").reversed().joined(separator: ".") }
    var redirect: String { scheme + ":/oauth2redirect" }

    static func random() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Data(bytes).base64URL
    }

    @MainActor func idToken(browser: WebAuthenticationSession) async throws -> (token: String, nonce: String) {
        let verifier = Self.random()
        let state = Self.random()
        let nonce = Self.random()
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
        var authorize = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")!
        authorize.queryItems = [
            .init(name: "client_id", value: clientID), .init(name: "redirect_uri", value: redirect),
            .init(name: "response_type", value: "code"), .init(name: "scope", value: "openid email profile"),
            .init(name: "code_challenge", value: challenge), .init(name: "code_challenge_method", value: "S256"),
            .init(name: "state", value: state), .init(name: "nonce", value: nonce), .init(name: "prompt", value: "select_account"),
        ]
        let callback = try await browser.authenticate(using: authorize.url!, callback: .customScheme(scheme), additionalHeaderFields: [:])
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard items.first(where: { $0.name == "state" })?.value == state else { throw SignInFailure.google("Sign-in did not finish. Try again.") }
        guard let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty else {
            throw SignInFailure.google(items.first(where: { $0.name == "error" })?.value == "access_denied" ? "Google sign-in was cancelled." : "Google did not finish the sign-in. Try again.")
        }
        var exchange = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
        exchange.httpMethod = "POST"
        exchange.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var form = URLComponents()
        form.queryItems = [
            .init(name: "client_id", value: clientID), .init(name: "code", value: code), .init(name: "code_verifier", value: verifier),
            .init(name: "grant_type", value: "authorization_code"), .init(name: "redirect_uri", value: redirect),
        ]
        exchange.httpBody = Data((form.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
        let (data, response) = try await URLSession.shared.data(for: exchange)
        struct Tokens: Decodable { let id_token: String? }
        guard (response as? HTTPURLResponse)?.statusCode == 200, let token = try JSONDecoder().decode(Tokens.self, from: data).id_token else {
            throw SignInFailure.google("Google did not finish the sign-in. Try again.")
        }
        return (token, nonce)
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

/// The session cookie in the Keychain, for this device only.
enum Keychain {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "net.agentsplit.ios",
        kSecAttrAccount as String: "session",
    ]

    static func read() throws -> String? {
        var request = query
        request[kSecReturnData as String] = true
        var item: CFTypeRef?
        let result = SecItemCopyMatching(request as CFDictionary, &item)
        if result == errSecItemNotFound { return nil }
        guard result == errSecSuccess, let data = item as? Data else { throw failure(result) }
        return String(decoding: data, as: UTF8.self)
    }

    static func store(_ cookie: String) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: Data(cookie.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var result = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if result == errSecItemNotFound {
            result = SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil)
        }
        guard result == errSecSuccess else { throw failure(result) }
    }

    static func clear() throws {
        let result = SecItemDelete(query as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else { throw failure(result) }
    }

    private static func failure(_ result: OSStatus) -> Failure {
        Failure(kind: .unknown, message: "Could not use the iPhone Keychain (\(result)). Unlock the iPhone and try again.", declared: nil)
    }
}
