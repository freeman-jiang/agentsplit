import AuthenticationServices
import CryptoKit
import Foundation
import Security
import SwiftUI

private enum Keychain {
    static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "net.agentsplit.ios",
        kSecAttrAccount as String: "connection"
    ]

    static func read() throws -> Data? {
        var request = query
        request[kSecReturnData as String] = true
        var item: CFTypeRef?
        let result = SecItemCopyMatching(request as CFDictionary, &item)
        if result == errSecItemNotFound { return nil }
        guard result == errSecSuccess, let data = item as? Data else { throw failure(result) }
        return data
    }

    static func store(_ data: Data) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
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

    static func failure(_ result: OSStatus) -> Problem {
        Problem(message: "Could not access the iPhone Keychain (\(result)). Unlock the device and try again.")
    }
}

@MainActor final class Connection: Transport {
    static let resource = URL(string: "https://agentsplit.net/api/mcp")!
    nonisolated static let redirect = "net.agentsplit.ios:/oauth/callback"
    private static let issuer = URL(string: "https://agentsplit.net/api/auth/oauth2/")!
    private let session = URLSession(configuration: .ephemeral)
    private struct Credentials: Codable {
        let client, refresh: String
    }
    private struct Tokens: Decodable {
        let access_token, refresh_token, scope: String
        let expires_in: Int
    }
    private var credentials: Credentials?
    private var token = ""
    private var expiry = Date.distantPast
    private var rotating: Task<String, Error>?
    private var closed = false
    var connected: Bool { credentials != nil }
    private(set) var writable = false

    func restore() throws {
        if let data = try Keychain.read() {
            credentials = try JSONDecoder().decode(Credentials.self, from: data)
        }
    }

    func forget() throws {
        try Keychain.clear()
        closed = true
        rotating?.cancel()
        session.invalidateAndCancel()
        credentials = nil
        token = ""
    }

    private func post(_ path: String, body: Data, type: String) async throws -> Data {
        var request = URLRequest(url: Self.issuer.appendingPathComponent(path), timeoutInterval: 25)
        request.httpMethod = "POST"
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw Problem.invalidResponse }
        if http.statusCode == 429 { throw Problem(message: "Too many sign-in attempts. Try again later.") }
        if http.statusCode == 400 && path == "token" { throw Problem.expired }
        guard (200..<300).contains(http.statusCode) else {
            throw Problem(message: "AgentSplit could not connect (HTTP \(http.statusCode)). Please try again.")
        }
        return data
    }

    private func exchange(client: String, fields: [String: String]) async throws -> String {
        var parts = URLComponents()
        let params = fields.merging(["client_id": client, "resource": Self.resource.absoluteString]) { _, new in new }
        parts.queryItems = params.map { URLQueryItem(name: $0.key, value: $0.value) }
        guard let body = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B") else { throw Problem.invalidResponse }
        let data = try await post("token", body: Data(body.utf8), type: "application/x-www-form-urlencoded")
        let result = try JSONDecoder().decode(Tokens.self, from: data)
        guard !closed else { throw CancellationError() }
        let next = Credentials(client: client, refresh: result.refresh_token)
        try Keychain.store(JSONEncoder().encode(next))
        credentials = next
        writable = result.scope.split(separator: " ").contains("agentsplit:write")
        expiry = Date().addingTimeInterval(TimeInterval(result.expires_in - 30))
        token = result.access_token
        return token
    }

    func send(_ request: URLRequest, write: Bool) async throws -> (Data, URLResponse) {
        guard request.url == Self.resource else { throw Problem.invalidResponse }
        let token = try await bearer()
        if write && !writable { throw Problem(message: "Reconnect and allow changes to save.", code: "AUTH") }
        var authorized = request
        authorized.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        return try await session.data(for: authorized)
    }

    private func bearer() async throws -> String {
        guard let credentials, !closed else { throw Problem.expired }
        if expiry > Date() { return token }
        // The server rotates refresh tokens. Concurrent reads must share one exchange.
        if let rotating { return try await rotating.value }
        let task = Task {
            try await exchange(client: credentials.client, fields: [
                "grant_type": "refresh_token", "refresh_token": credentials.refresh
            ])
        }
        rotating = task
        defer { rotating = nil }
        return try await task.value
    }

    static func callbackCode(_ url: URL, state: String) throws -> String {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard url.scheme == "net.agentsplit.ios", url.host == nil, url.path == "/oauth/callback",
              items.filter({ $0.name == "state" }).map(\.value) == [state],
              let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty else {
            throw Problem(message: "Sign-in did not finish. Try again and allow access to your groups.")
        }
        return code
    }

    func connect(browser: WebAuthenticationSession) async throws {
        struct Registration: Encodable {
            let client_name = "AgentSplit for iOS"
            let redirect_uris = [Connection.redirect]
            let token_endpoint_auth_method = "none"
            let grant_types = ["authorization_code", "refresh_token"]
            let response_types = ["code"]
            let application_type = "native"
        }
        struct Client: Decodable { let client_id: String }
        let body = try JSONEncoder().encode(Registration())
        let data = try await post("register", body: body, type: "application/json")
        let client = try JSONDecoder().decode(Client.self, from: data).client_id
        let verifier = newID() + newID() + newID()
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let state = newID()
        let fields = [
            "client_id": client, "redirect_uri": Self.redirect, "response_type": "code", "state": state,
            "scope": "agentsplit:read agentsplit:write offline_access", "resource": Self.resource.absoluteString,
            "code_challenge": challenge, "code_challenge_method": "S256"
        ]
        let url = Self.issuer.appendingPathComponent("authorize")
            .appending(queryItems: fields.map { URLQueryItem(name: $0.key, value: $0.value) })
        let result = try await browser.authenticate(using: url, callback: .customScheme("net.agentsplit.ios"), additionalHeaderFields: [:])
        let code = try Self.callbackCode(result, state: state)
        _ = try await exchange(client: client, fields: [
            "grant_type": "authorization_code", "redirect_uri": Self.redirect, "code": code, "code_verifier": verifier
        ])
    }
}
