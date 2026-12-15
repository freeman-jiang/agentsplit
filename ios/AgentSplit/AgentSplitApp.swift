import AuthenticationServices
import SwiftUI

@main
struct AgentSplitApp: App {
    @State private var session = Session()

    init() { adoptGeistInUIKit() }

    var body: some Scene {
        WindowGroup {
            // Text without a font of its own, and the controls, take Geist Sans at the Body style.
            Root(session: session).tint(.ink).font(.sans(.body))
                .onReceive(NotificationCenter.default.publisher(for: UIContentSizeCategory.didChangeNotification)) { _ in adoptGeistInUIKit() }
        }
    }
}

/// What every signed-in screen shares: the client, the account and the
/// reference data. A write calls `changed()`, and every screen that shows
/// ledger data reloads: the one rule for what a write makes stale (afterWrite).
@MainActor @Observable final class AppState {
    let client: Client
    let me: Api.Me
    /// The server's categories, currencies, split modes and limits, read at sign-in (Session.start) and again by learn.
    private(set) var reference: Api.Reference
    private(set) var changes = 0
    /// The most recent group in this session, if still in the directory.
    var recentGroup: String?
    /// Where screens report haptics; Root plays them (Haptics.swift).
    let feedback: Feedback
    /// This sign-in's number in `feedback`.
    private let session: Int
    /// The one reference read that learn waits for, shared by answers that arrive together.
    private var learning: Task<Api.Reference, any Error>?

    init(client: Client, me: Api.Me, reference: Api.Reference, feedback: Feedback) {
        self.client = client
        self.feedback = feedback
        session = feedback.begin()
        self.me = me
        self.reference = reference
        client.unknownCurrencies = { [weak self] codes in
            // Without the app state nothing registers the currencies, so the answer must not reach a screen.
            guard let self else { throw Failure(kind: .unknown, message: "The app could not load the currencies of this answer. Try again.", declared: nil) }
            try await self.learn(codes)
        }
    }

    func changed() { changes += 1 }
    /// Reports an outcome for the root view to play, also when the reporting sheet closes.
    func feel(_ haptic: Haptic) { feedback.feel(haptic, session: session) }

    /// Registers currencies that the server added while the app runs: it reads the
    /// reference data again, before the answer that named them reaches a screen.
    private func learn(_ codes: Set<String>) async throws {
        guard !codes.isSubset(of: reference.currencies.map(\.code.rawValue)) else { return }
        let read = learning ?? Task { try await client.call(Api.Rpc.ReferenceGet.self) }
        learning = read
        defer { if learning == read { learning = nil } }
        var latest = try await read.value
        // A currency learned before stays: the bundle keeps every registration, and so does the reference.
        let learned = Set(latest.currencies.map(\.code))
        latest.currencies += reference.currencies.filter { !learned.contains($0.code) }
        Session.register(latest)
        reference = latest
        let missing = codes.subtracting(latest.currencies.map(\.code.rawValue))
        if !missing.isEmpty {
            throw Failure(kind: .unknown, message: "The server sent a currency that it does not describe: \(missing.sorted().joined(separator: ", ")).", declared: nil)
        }
    }

    func category(_ id: Double) -> Api.Category? { reference.categories.first { $0.id == id } }
}

private struct Root: View {
    let session: Session
    @State private var app: AppState?
    @State private var feedback = Feedback()
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        gated
            .plays(feedback.event)
            .task { await session.restore() }
            .task { await session.watchAppleRevocation() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active, session.update.prompt == .required { Task { await session.recheckUpdate() } }
            }
            .onChange(of: session.state) { _, state in
                if case .signedIn(let me) = state, let client = session.client, let reference = session.reference {
                    app = AppState(client: client, me: me, reference: reference, feedback: feedback)
                } else {
                    app = nil
                }
            }
    }

    /// A build below the server's minimum shows only the update screen; one below the recommended build offers the update once.
    @ViewBuilder private var gated: some View {
        if session.update.prompt == .required {
            UpdateRequired(update: session.update) { await session.recheckUpdate() }
        } else {
            content.alert("Update AgentSplit", isPresented: Binding(get: { session.offersUpdate }, set: { if !$0 { session.dismissUpdateOffer() } })) {
                if let url = session.update.storeURL { Button("Update") { openURL(url) } }
                Button("Not now", role: .cancel) {}
            } message: {
                Text(session.update.message ?? "")
            }
        }
    }

    @ViewBuilder private var content: some View {
        switch session.state {
        case .restoring:
            ProgressView().controlSize(.large)
        case .signedOut(let message):
            SignIn(session: session, message: message)
        case .unreachable(let message):
            VStack(spacing: 18) {
                Mark(height: 34)
                Retry(message: message) { Task { await session.restore() } }
            }.padding(30)
        case .signedIn:
            if let app {
                Home(session: session).environment(app)
            } else {
                ProgressView().controlSize(.large)
            }
        }
    }
}

/// The screen of a build that the server no longer supports. It replaces every other screen.
private struct UpdateRequired: View {
    let update: Session.Update
    /// Asks the server again, so a lowered minimum opens the app.
    let recheck: () async -> Void
    @Environment(\.openURL) private var openURL
    @State private var checking = false

    var body: some View {
        VStack(spacing: 18) {
            Mark(height: 34)
            Text(update.message ?? "").multilineTextAlignment(.center).accessibilityIdentifier("updateRequired")
            if let url = update.storeURL {
                Button("Open the App Store") { openURL(url) }.buttonStyle(Pill())
            }
            Button("Check again") {
                checking = true
                Task {
                    await recheck()
                    checking = false
                }
            }.disabled(checking).accessibilityIdentifier("checkUpdateAgain")
        }.padding(30)
    }
}

/// Google's sign-in button, by Google's branding guidelines. A light screen gets
/// Google's Dark theme and a dark screen its Light theme, so the button has the
/// same contrast as Apple's beside it, which is black in light mode and white in dark mode.
/// The iOS padding is 16 pt at each end and 12 pt from the G to the text, and the
/// height is 44 pt, as Apple's button has. Google Sans is not in the app, so the
/// title uses the app's Geist Sans at Google's medium weight, as the web's button does.
private struct GoogleButton: ButtonStyle {
    /// One of Google's button themes: the fill, the 1 pt inside stroke and the text.
    private struct Theme {
        let fill: Color
        let stroke: Color
        let text: Color
        static let dark = Theme(fill: Color(hex: 0x131314), stroke: Color(hex: 0x8E918F), text: Color(hex: 0xE3E3E3))
        static let light = Theme(fill: Color(hex: 0xFFFFFF), stroke: Color(hex: 0x747775), text: Color(hex: 0x1F1F1F))
    }

    func makeBody(configuration: Configuration) -> some View {
        Styled(configuration: configuration)
    }

    /// A view reads the environment of the button: a button style itself may not see a change.
    private struct Styled: View {
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled
        @Environment(\.colorScheme) private var colorScheme

        var body: some View {
            let theme = colorScheme == .dark ? Theme.light : Theme.dark
            configuration.label.font(.sans(.subheadline, .medium))
                .foregroundStyle(theme.text)
                .padding(.horizontal, 16).frame(height: 44)
                .background(theme.fill, in: Capsule())
                .overlay(Capsule().strokeBorder(theme.stroke, lineWidth: 1))
                .opacity(enabled ? (configuration.isPressed ? 0.62 : 1) : 0.4)
        }
    }
}

private extension Color {
    /// A color from its sRGB hex value, as Google's guidelines give it.
    init(hex: UInt32) {
        self.init(red: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }
}

private struct SignIn: View {
    let session: Session
    let message: String?
    @Environment(\.webAuthenticationSession) private var browser
    @Environment(\.colorScheme) private var colorScheme
    @State private var progress = SignInProgress()
    /// The raw nonce of the Apple request in flight; Apple gets its SHA-256.
    @State private var appleNonce = ""

    var body: some View {
        // The screen as designed when it fits; at the largest text sizes it scrolls, so the agreement stays reachable.
        ViewThatFits(in: .vertical) {
            content
            ScrollView { content }
        }
        // Keep one feedback trigger per provider when the layout changes.
        .haptic(.start, trigger: progress.attempts[.google, default: 0])
        .haptic(.start, trigger: appleNonce)
        .task { await session.loadSignInProviders() }
    }

    private var content: some View {
        VStack(spacing: 24) {
            Spacer()
            Image("Mark").resizable().scaledToFit().frame(width: 82, height: 82).accessibilityHidden(true)
            Text("AgentSplit").font(.display(48))
            Text("Split expenses using your agent.").multilineTextAlignment(.center).foregroundStyle(Color.muted)
            Spacer()
            if let message { Text(message).foregroundStyle(Color.owe).font(.sans(.callout)).multilineTextAlignment(.center) }
            // The two buttons sit 12 pt apart, more than the 1/10 of their height that Apple asks around its button.
            VStack(spacing: 12) {
                // Only a server with Apple sign-in lists Apple, so the button can always work.
                if session.signInProviders.contains(.apple) { apple }
                Button {
                    Task { await progress.run(.google) { await session.signIn(browser: browser) } }
                } label: {
                    HStack(spacing: 12) {
                        // Google's four-color "G", unchanged, on a white disc, as the guidelines require.
                        // Progress takes its place while Google signs in.
                        ZStack {
                            Circle().fill(.white)
                            if progress.pending == .google {
                                ProgressView().controlSize(.small).tint(.black)
                            } else {
                                Image("Google").resizable().scaledToFit().padding(3).accessibilityHidden(true)
                            }
                        }.frame(width: 22, height: 22)
                        // One line in the 44 pt button: a large text size shrinks the title, and the
                        // button stops growing at the largest standard size, as Apple's button does.
                        Text("Continue with Google").lineLimit(1).minimumScaleFactor(0.7)
                    }.frame(maxWidth: .infinity)
                }.buttonStyle(GoogleButton()).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .disabled(progress.pending != nil).accessibilityIdentifier("signIn")
            }
            Text("Use the account that you use for AgentSplit.")
                .font(.sans(.footnote)).foregroundStyle(Color.muted).multilineTextAlignment(.center)
            // Sign-in creates the account, so the agreement sits next to the only way in, as on the web.
            Text(Config.PublicPage.agreement).font(.sans(.footnote)).foregroundStyle(Color.muted).multilineTextAlignment(.center)
                .accessibilityIdentifier("agreement")
        }
        .padding(30)
    }

    private var apple: some View {
        SignInWithAppleButton(.continue) { request in
            let nonce = GoogleSignIn.random()
            appleNonce = nonce
            request.requestedScopes = [.fullName, .email]
            request.nonce = nonce.sha256Hex
        } onCompletion: { result in
            let nonce = appleNonce
            Task { await progress.run(.apple) { await session.signIn(apple: result, nonce: nonce) } }
        }
        .signInWithAppleButtonStyle(colorScheme == .dark ? .white : .black)
        // Apple's button keeps the style it was made with, so a change of color scheme makes a new
        // button: a black button on a dark screen breaks Apple's guidelines and cannot be seen.
        .id(colorScheme)
        .frame(height: 44).clipShape(Capsule())
        // Apple's button draws itself, so progress covers it while Apple signs in.
        .overlay {
            if progress.pending == .apple {
                Capsule().fill(colorScheme == .dark ? Color.white : .black)
                    .overlay { ProgressView().tint(colorScheme == .dark ? .black : .white) }
                    .accessibilityIdentifier("signInAppleProgress")
            }
        }
        .disabled(progress.pending != nil).accessibilityIdentifier("signInApple")
    }
}
