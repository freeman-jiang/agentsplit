import AuthenticationServices
import CryptoKit
import Foundation
import os
import Security
import SwiftUI

/// The signed-in web session of this iPhone: Better Auth's session cookie, as a
/// browser holds it, kept in the Keychain. Signing in uses Better Auth's native
/// sign-in: the app gets a Google or Apple ID token, and the server checks it and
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
    /// The sign-in providers that the server offers, read on the sign-in screen. It is empty
    /// until the server answers, so the Apple button never shows for a server without Apple.
    private(set) var signInProviders: [Api.SignInProvider] = []
    /// What the builds that the server published ask of this build. Nothing until an answer names them.
    private(set) var update = Update.none
    /// The builds of the last answer, so an answer that changes nothing skips the bridge call.
    private var lastPublished: PublishedBuilds?
    /// The recommended build whose offer the person dismissed; the offer comes back for a newer one.
    private var dismissedOffer = UserDefaults.standard.string(forKey: Session.dismissedOfferKey)
    static let dismissedOfferKey = "agentsplit.dismissedUpdateOffer"
    /// This build's number (Config.build), or nil in a Debug build, which no published build gates.
    private let build: String?
    private let http: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.timeoutIntervalForRequest = 25
        return URLSession(configuration: configuration)
    }()
    private let log = Logger(subsystem: "net.agentsplit.ios", category: "session")

    init(build: String? = Config.build) {
        self.build = build
    }

    /// Reads the saved session and checks it with the server.
    func restore() async {
        do {
            var cookie = try Keychain.read(.session)
#if DEBUG
            if let test = Config.testSession { cookie = test }
#endif
            guard let cookie else { state = .signedOut(nil); return }
            if try await appleRevoked() {
                await appleEnded(Client(base: Config.baseURL, cookie: cookie))
                return
            }
            try await start(cookie: cookie)
        } catch {
            state = .unreachable(error.localizedDescription)
        }
    }

    /// A client of the server whose answers update the version gate.
    private func makeClient(cookie: String) -> Client {
        let client = Client(base: Config.baseURL, cookie: cookie)
        client.published = { [weak self] builds in self?.published(builds) }
        return client
    }

    /// The update that the server asks of this build, from the builds that an answer published.
    struct Update: Equatable {
        typealias Prompt = Bridge.Calls.UpdatePrompt.Output.Prompt
        var prompt: Prompt
        var message: String?
        var storeURL: URL?
        var recommended: String?
        static let none = Update(prompt: Prompt.none, message: nil, storeURL: nil, recommended: nil)
    }

    /// Applies the builds that an RPC answer published. The web's rule decides (updatePrompt), and a
    /// failed bridge call gates nothing, so the gate can never lock the app out by mistake.
    func published(_ builds: PublishedBuilds) {
        guard builds != lastPublished else { return }
        lastPublished = builds
        guard let build else { return }
        let answer = try? Ledger.run(Bridge.Calls.UpdatePrompt.self, .init(build: build, minimum: builds.minimum, recommended: builds.recommended))
        update = Update(prompt: answer?.prompt ?? Update.Prompt.none, message: answer?.message, storeURL: builds.storeURL, recommended: builds.recommended)
    }

    /// Asks the server again while the update screen shows, so a lowered minimum opens the app
    /// without a relaunch. A public read publishes the builds like every other answer.
    func recheckUpdate() async {
        _ = try? await makeClient(cookie: "").call(Api.Rpc.ReferenceGet.self)
    }

    /// True while the server recommends a newer build and the person has not dismissed its offer.
    var offersUpdate: Bool { update.prompt == .recommended && update.recommended != dismissedOffer }

    func dismissUpdateOffer() {
        dismissedOffer = update.recommended
        UserDefaults.standard.set(update.recommended, forKey: Self.dismissedOfferKey)
    }

    private func start(cookie: String) async throws {
        let client = makeClient(cookie: cookie)
        let me = try await client.call(Api.Rpc.SessionMe.self)
        guard let me else {
            try clearSaved()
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
        if let renewed = Self.sessionCookie(response), renewed != client.cookie { try? Keychain.store(renewed, as: .session) }
    }

    private func ended() {
        try? clearSaved()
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

    /// Reads the sign-in providers of the server. reference.get needs no session. Without an
    /// answer, or from a server older than the field, only Google shows (signInProviders).
    func loadSignInProviders() async {
        var offered: [Api.SignInProvider]?
        do {
            offered = try await makeClient(cookie: "").call(Api.Rpc.ReferenceGet.self).signInProviders
        } catch {
            log.error("Could not read the sign-in providers: \(error.localizedDescription, privacy: .public)")
        }
        signInProviders = Ledger.must(Bridge.Calls.SignInProviders.self, .init(signInProviders: offered))
    }

    func signIn(browser: WebAuthenticationSession) async {
        guard let clientID = Config.googleClientID else {
            state = .signedOut("Google sign-in is not set up in this build of the app.")
            return
        }
        do {
            let google = try await GoogleSignIn(clientID: clientID).idToken(browser: browser)
            struct Body: Encodable {
                struct Token: Encodable { let token, nonce: String }
                let provider = "google"
                let idToken: Token
            }
            let cookie = try await signIn(Body(idToken: .init(token: google.token, nonce: google.nonce)))
            try Keychain.clear(.appleUser)
            try await start(cookie: cookie)
        } catch ASWebAuthenticationSessionError.canceledLogin {
            state = .signedOut(nil)
        } catch {
            state = .signedOut(error.localizedDescription)
        }
    }

    /// Signs in with the ID token of Sign in with Apple. `nonce` is the raw nonce:
    /// the request to Apple carried its SHA-256, and the server hashes it to compare.
    /// Apple sends the name only at the first sign-in, so the body carries it then.
    /// The Keychain keeps that name until the server accepts a sign-in, so a failed
    /// first try does not lose it.
    func signIn(apple result: Result<ASAuthorization, any Error>, nonce: String) async {
        do {
            guard let credential = try result.get().credential as? ASAuthorizationAppleIDCredential,
                  let token = credential.identityToken.flatMap({ String(data: $0, encoding: .utf8) }) else {
                throw SignInFailure.apple("Apple did not finish the sign-in. Try again.")
            }
            struct Body: Encodable {
                struct User: Encodable { let name: AppleName }
                struct Token: Encodable {
                    let token, nonce: String
                    let user: User?
                }
                let provider = "apple"
                let idToken: Token
            }
            let name = try AppleName.keep(credential.fullName, user: credential.user)
            let cookie = try await signIn(Body(idToken: .init(token: token, nonce: nonce, user: name.map { .init(name: $0) })))
            try Keychain.clear(.appleName)
            try Keychain.store(credential.user, as: .appleUser)
            // The code goes to the server in its own task, so its retries never hold up the sign-in,
            // and a failed start below does not lose it: the saved session already stands.
            if let code = credential.authorizationCode.flatMap({ String(data: $0, encoding: .utf8) }) {
                Task { await sendAppleCode(code, cookie: cookie) }
            }
            try await start(cookie: cookie)
        } catch ASAuthorizationError.canceled {
            state = .signedOut(nil)
        } catch {
            state = .signedOut(error.localizedDescription)
        }
    }

    /// Posts a sign-in body and keeps the session cookie of the answer.
    private func signIn(_ body: any Encodable) async throws -> String {
        var request = URLRequest(url: Config.baseURL.appending(path: "api/auth/sign-in/social"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(Config.origin, forHTTPHeaderField: "Origin")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await http.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw SignInFailure.noAnswer }
        guard (200..<300).contains(response.statusCode), let cookie = Self.sessionCookie(response) else {
            struct Refusal: Decodable { let message: String? }
            let message = (try? JSONDecoder().decode(Refusal.self, from: data))?.message
            throw SignInFailure.refused(message ?? "AgentSplit did not accept the sign-in (HTTP \(response.statusCode)).")
        }
        try Keychain.store(cookie, as: .session)
        return cookie
    }

    /// The waits before each new try of the code exchange. Apple's code lasts five minutes.
    static let appleCodeRetries: [Duration] = [.seconds(3), .seconds(10)]

    /// True when a failed code exchange is worth another try: no answer, or a server error
    /// (the server answers 502 for an outage at Apple). A refusal (4xx) is final.
    static func retriesAppleCode(status: Int?) -> Bool {
        guard let status else { return true }
        return status >= 500
    }

    /// Gives the server the authorization code of an Apple sign-in. The server trades it
    /// at Apple for a refresh token, which it revokes when the account is deleted. The
    /// sign-in stands without it: the server then tells the person at deletion how to
    /// stop Sign in with Apple. So a failure is only logged; the server logs Apple's answer.
    private func sendAppleCode(_ code: String, cookie: String) async {
        var request = URLRequest(url: Config.baseURL.appending(path: "api/auth/apple/authorization-code"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(Config.origin, forHTTPHeaderField: "Origin")
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        request.httpBody = try? JSONEncoder().encode(["code": code])
        var waits = Self.appleCodeRetries[...]
        while true {
            var status: Int?
            do {
                let (_, response) = try await http.data(for: request)
                status = (response as? HTTPURLResponse)?.statusCode
                if status == 200 { return }
                log.error("The server did not take the Apple authorization code (HTTP \(status ?? 0, privacy: .public))")
            } catch {
                log.error("Could not send the Apple authorization code: \(error.localizedDescription, privacy: .public)")
            }
            guard Self.retriesAppleCode(status: status), let wait = waits.popFirst() else { return }
            try? await Task.sleep(for: wait)
        }
    }

    /// True when the saved session started with Sign in with Apple and Apple no longer
    /// authorizes it: the user stopped using Apple sign-in for AgentSplit, or signed out of the Apple ID.
    private func appleRevoked() async throws -> Bool {
        guard let user = try Keychain.read(.appleUser) else { return false }
        do {
            let credential = try await ASAuthorizationAppleIDProvider().credentialState(forUserID: user)
            return credential == .revoked || credential == .notFound
        } catch {
            // Without an answer from Apple the session stays; the next launch asks again.
            log.error("Could not read the Sign in with Apple state: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    /// Apple posts this notification when the user stops using Sign in with Apple for the app while it runs.
    func watchAppleRevocation() async {
        // Notification is not Sendable, so only the fact that one came crosses to the main actor.
        for await _ in NotificationCenter.default.notifications(named: ASAuthorizationAppleIDProvider.credentialRevokedNotification).map({ _ in () }) {
            guard let client, (try? Keychain.read(.appleUser)) != nil else { continue }
            await appleEnded(client)
        }
    }

    private func appleEnded(_ client: Client) async {
        do {
            let problem = try await endSession(client)
            state = .signedOut(problem ?? "Sign in with Apple is off for AgentSplit on this iPhone. Sign in again.")
        } catch {
            state = .signedOut(error.localizedDescription)
        }
    }

    /// Ends the session on the server, then forgets it here.
    func signOut() async -> String? {
        do {
            let problem = try await endSession(client)
            state = .signedOut(problem)
            return problem
        } catch {
            return error.localizedDescription
        }
    }

    /// Ends the session of `client` on the server and forgets the saved session. It returns
    /// a problem to show when the server did not confirm, and throws when the Keychain fails.
    private func endSession(_ client: Client?) async throws -> String? {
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
        try clearSaved()
        self.client = nil
        return problem
    }

    private func clearSaved() throws {
        try Keychain.clear(.session)
        try Keychain.clear(.appleUser)
    }

    /// The server's currencies, so money in a currency newer than this app still shows (the bridge's register call).
    static func register(_ reference: Api.Reference) {
        _ = Ledger.must(Bridge.Calls.Register.self, .init(currencies: reference.currencies.map {
            .init(code: $0.code.rawValue, name: $0.name, symbol: $0.symbol, decimals: $0.decimals)
        }))
    }

    /// After the account is deleted, the server has ended every session. `notice` is what
    /// the sign-in screen says next, such as how to stop Sign in with Apple.
    func forget(notice: String?) {
        try? clearSaved()
        client = nil
        state = .signedOut(notice)
    }
}

enum SignInFailure: LocalizedError {
    case noAnswer, refused(String), google(String), apple(String)
    var errorDescription: String? {
        switch self {
        case .noAnswer: "The server did not answer. Try again."
        case .refused(let message), .google(let message), .apple(let message): message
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

/// The name that Apple gives at the first sign-in, in the shape that Better Auth reads.
struct AppleName: Codable, Equatable {
    let firstName, lastName: String?

    /// A name that the server has not accepted yet, with the Apple user ID it came with.
    struct Pending: Codable, Equatable {
        let user: String
        let name: AppleName
    }

    /// The name of this sign-in, saved for a retry, or the name that a failed try of the
    /// same Apple user saved before. A name saved for another Apple user is never sent.
    static func keep(_ components: PersonNameComponents?, user: String) throws -> AppleName? {
        let name = of(components)
        if name.firstName != nil || name.lastName != nil {
            try Keychain.store(String(decoding: try JSONEncoder().encode(Pending(user: user, name: name)), as: UTF8.self), as: .appleName)
            return name
        }
        let saved = try Keychain.read(.appleName).flatMap { try? JSONDecoder().decode(Pending.self, from: Data($0.utf8)) }
        return pending(saved, for: user)
    }

    /// The parts of Apple's name, trimmed. An empty or blank part counts as missing.
    static func of(_ components: PersonNameComponents?) -> AppleName {
        func part(_ text: String?) -> String? {
            guard let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
            return trimmed
        }
        return AppleName(firstName: part(components?.givenName), lastName: part(components?.familyName))
    }

    /// The saved name, only when it came with this Apple user.
    static func pending(_ saved: Pending?, for user: String) -> AppleName? {
        guard let saved, saved.user == user else { return nil }
        return saved.name
    }
}

extension String {
    /// The SHA-256 of the UTF-8 bytes, in lowercase hex: the form of the nonce in an Apple ID token.
    var sha256Hex: String { SHA256.hash(data: Data(utf8)).map { String(format: "%02x", $0) }.joined() }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

/// The session cookie, the Apple user ID of an Apple sign-in, and an Apple name that the
/// server has not accepted yet, in the Keychain, for this device only.
enum Keychain {
    enum Item: String {
        case session
        case appleUser = "apple-user"
        case appleName = "apple-name"
    }

    private static func query(_ item: Item) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "net.agentsplit.ios",
            kSecAttrAccount as String: item.rawValue,
        ]
    }

    static func read(_ item: Item) throws -> String? {
        var request = query(item)
        request[kSecReturnData as String] = true
        var item: CFTypeRef?
        let result = SecItemCopyMatching(request as CFDictionary, &item)
        if result == errSecItemNotFound { return nil }
        guard result == errSecSuccess, let data = item as? Data else { throw failure(result) }
        return String(decoding: data, as: UTF8.self)
    }

    static func store(_ value: String, as item: Item) throws {
        let base = query(item)
        let attributes: [String: Any] = [
            kSecValueData as String: Data(value.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var result = SecItemUpdate(base as CFDictionary, attributes as CFDictionary)
        if result == errSecItemNotFound {
            result = SecItemAdd(base.merging(attributes) { _, new in new } as CFDictionary, nil)
        }
        guard result == errSecSuccess else { throw failure(result) }
    }

    static func clear(_ item: Item) throws {
        let result = SecItemDelete(query(item) as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else { throw failure(result) }
    }

    private static func failure(_ result: OSStatus) -> Failure {
        Failure(kind: .unknown, message: "Could not use the iPhone Keychain (\(result)). Unlock the iPhone and try again.", declared: nil)
    }
}
