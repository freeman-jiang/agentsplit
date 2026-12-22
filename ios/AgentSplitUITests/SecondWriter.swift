import Foundation

/// Someone else on the same group: the web client's RPC with the test session,
/// so a journey can change data while the app has it open. It talks only to the
/// local test server that TEST_RUNNER_AGENTSPLIT_BASE_URL names.
@MainActor struct SecondWriter {
    let base: URL
    let cookie: String

    struct Refused: Error, CustomStringConvertible {
        let description: String
    }

    func call(_ tag: String, _ payload: [String: Any]) async throws -> [String: Any] {
        var request = URLRequest(url: base.appending(path: "api/rpc"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        authorize(&request)
        request.httpBody = try JSONSerialization.data(withJSONObject: [["_tag": "Request", "id": "1", "tag": tag, "payload": payload, "headers": [Any]()]])
        let (data, _) = try await URLSession.shared.data(for: request)
        let messages = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
        let exit = messages.first { $0["_tag"] as? String == "Exit" }?["exit"] as? [String: Any]
        guard exit?["_tag"] as? String == "Success", let value = exit?["value"] as? [String: Any] else {
            throw Refused(description: "\(tag): \(String(decoding: data, as: UTF8.self))")
        }
        return value
    }

    /// Uploads a PDF receipt to a group, as the web's form does, and returns the document that an expense names.
    func upload(_ pdf: Data, groupId: String) async throws -> [String: Any] {
        let boundary = Self.key()
        var request = URLRequest(url: base.appending(path: "api/receipts"))
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        authorize(&request)
        request.httpBody = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"groupId\"\r\n\r\n\(groupId)\r\n".utf8)
            + Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"receipt.pdf\"\r\nContent-Type: application/pdf\r\n\r\n".utf8)
            + pdf + Data("\r\n--\(boundary)--\r\n".utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200, let document = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw Refused(description: "Receipt upload: \(String(decoding: data, as: UTF8.self))")
        }
        return document
    }

    /// The session, from the server's own origin.
    private func authorize(_ request: inout URLRequest) {
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        var origin = URLComponents(url: base, resolvingAgainstBaseURL: false)
        origin?.path = ""
        request.setValue(origin?.string, forHTTPHeaderField: "Origin")
    }

    static func key() -> String { UUID().uuidString.lowercased() }

    static func recordID() -> String { "T" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(20) }
}
