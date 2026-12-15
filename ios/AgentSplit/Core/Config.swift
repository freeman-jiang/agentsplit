import Foundation

/// Where the app finds AgentSplit and Google. Release builds read Info.plist only.
/// Debug builds also read two launch variables, so tests can run against a local
/// server with a test session: `AGENTSPLIT_BASE_URL` and `AGENTSPLIT_SESSION_COOKIE`.
enum Config {
    static let baseURL: URL = {
#if DEBUG
        if let text = ProcessInfo.processInfo.environment["AGENTSPLIT_BASE_URL"], !text.isEmpty {
            guard let url = URL(string: text), url.host() != nil else { fatalError("AGENTSPLIT_BASE_URL is not a URL: \(text)") }
            return url
        }
#endif
        guard let text = Bundle.main.object(forInfoDictionaryKey: "AgentSplitBaseURL") as? String,
              let url = URL(string: text), url.host() != nil else { fatalError("Set AgentSplitBaseURL in Info.plist") }
        return url
    }()

    /// This build's version, which every request to the server names (Client.authorize).
    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    /// This build's number, or nil in a Debug build. Xcode builds are all build 1, so a Debug
    /// build names none: the server's minimum then never locks out a developer or the UI tests.
    static let build: String? = {
#if DEBUG
        return nil
#else
        return Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
#endif
    }()

    /// A public page of the web app, which a person reads without signing in.
    enum PublicPage: String, CaseIterable {
        case terms, privacy
        var url: URL { Config.baseURL.appending(path: rawValue) }
        var title: String {
            switch self {
            case .terms: "Terms of use"
            case .privacy: "Privacy page"
            }
        }

        /// "By continuing, you agree to the Terms of use and the Privacy page.", with both pages as links.
        static var agreement: AttributedString {
            func link(_ page: PublicPage) -> AttributedString {
                var text = AttributedString(page.title)
                text.link = page.url
                text.underlineStyle = .single
                return text
            }
            return AttributedString("By continuing, you agree to the ") + link(.terms) + AttributedString(" and the ") + link(.privacy) + AttributedString(".")
        }
    }

    /// The Origin header of every request. The server refuses a cookie-authorized
    /// write from any other origin (src/server/auth/origin.ts).
    static var origin: String { origin(of: baseURL) }

    static func origin(of url: URL) -> String {
        let port = url.port.map { ":\($0)" } ?? ""
        return "\(url.scheme ?? "https")://\(url.host() ?? "")\(port)"
    }

    /// The iOS OAuth client of the Google project that signs in to AgentSplit.
    /// Empty until that client exists; sign-in then says so.
    static let googleClientID: String? = {
        guard let text = Bundle.main.object(forInfoDictionaryKey: "GoogleIOSClientID") as? String,
              !text.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        return text
    }()

#if DEBUG
    /// A session cookie (`name=value`) to start with, instead of the Keychain.
    static let testSession: String? = ProcessInfo.processInfo.environment["AGENTSPLIT_SESSION_COOKIE"].flatMap { $0.isEmpty ? nil : $0 }
#endif
}
