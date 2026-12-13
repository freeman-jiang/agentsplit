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
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        var origin = URLComponents(url: base, resolvingAgainstBaseURL: false)
        origin?.path = ""
        request.setValue(origin?.string, forHTTPHeaderField: "Origin")
        request.httpBody = try JSONSerialization.data(withJSONObject: [["_tag": "Request", "id": "1", "tag": tag, "payload": payload, "headers": [Any]()]])
        let (data, _) = try await URLSession.shared.data(for: request)
        let messages = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
        let exit = messages.first { $0["_tag"] as? String == "Exit" }?["exit"] as? [String: Any]
        guard exit?["_tag"] as? String == "Success", let value = exit?["value"] as? [String: Any] else {
            throw Refused(description: "\(tag): \(String(decoding: data, as: UTF8.self))")
        }
        return value
    }

    static func key() -> String { UUID().uuidString.lowercased() }

    static func recordID() -> String { "T" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(20) }
}
