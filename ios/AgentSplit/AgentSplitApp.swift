import AuthenticationServices
import SwiftUI

@main
struct AgentSplitApp: App {
    @State private var session = Session()

    var body: some Scene {
        WindowGroup {
            Root(session: session).tint(.ink)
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
    /// The one reference read that learn waits for, shared by answers that arrive together.
    private var learning: Task<Api.Reference, any Error>?

    init(client: Client, me: Api.Me, reference: Api.Reference) {
        self.client = client
        self.me = me
        self.reference = reference
        client.unknownCurrencies = { [weak self] codes in
            // Without the app state nothing registers the currencies, so the answer must not reach a screen.
            guard let self else { throw Failure(kind: .unknown, message: "The app could not load the currencies of this answer. Try again.", declared: nil) }
            try await self.learn(codes)
        }
    }

    func changed() { changes += 1 }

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
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        gated
            .task { await session.restore() }
            .task { await session.watchAppleRevocation() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active, session.update.prompt == .required { Task { await session.recheckUpdate() } }
            }
            .onChange(of: session.state) { _, state in
                if case .signedIn(let me) = state, let client = session.client, let reference = session.reference {
                    app = AppState(client: client, me: me, reference: reference)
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

private struct SignIn: View {
    let session: Session
    let message: String?
    @Environment(\.webAuthenticationSession) private var browser
    @Environment(\.colorScheme) private var colorScheme
    /// The provider whose sign-in runs. Only its button shows progress, and no button starts another.
    @State private var pending: Api.SignInProvider?
    /// The raw nonce of the Apple request in flight; Apple gets its SHA-256.
    @State private var appleNonce = ""

    private func run(_ provider: Api.SignInProvider, _ signIn: @escaping () async -> Void) {
        Task {
            pending = provider
            defer { pending = nil }
            await signIn()
        }
    }

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            Image("Mark").resizable().scaledToFit().frame(width: 82, height: 82).accessibilityHidden(true)
            Text("AgentSplit").font(.display(48))
            Text("Split expenses and see who owes whom.").multilineTextAlignment(.center).foregroundStyle(Color.muted)
            Spacer()
            if let message { Text(message).foregroundStyle(Color.owe).font(.callout).multilineTextAlignment(.center) }
            // Only a server with Apple sign-in lists Apple, so the button can always work.
            if session.signInProviders.contains(.apple) { apple }
            Button {
                run(.google) { await session.signIn(browser: browser) }
            } label: {
                HStack(spacing: 8) {
                    // Google's four-color "G", unchanged, on a white disc: the branding guidelines allow
                    // the app's own button around it. Progress takes its place while Google signs in.
                    ZStack {
                        Circle().fill(.white)
                        if pending == .google {
                            ProgressView().controlSize(.small).tint(.black)
                        } else {
                            Image("Google").resizable().scaledToFit().padding(3).accessibilityHidden(true)
                        }
                    }.frame(width: 22, height: 22)
                    Text("Continue with Google")
                }.frame(maxWidth: .infinity, minHeight: 12).padding(.vertical, 9)
            }.buttonStyle(Pill()).disabled(pending != nil).accessibilityIdentifier("signIn")
            Text("Use the account that you use for AgentSplit.")
                .font(.footnote).foregroundStyle(Color.muted).multilineTextAlignment(.center)
        }
        .padding(30)
        .task { await session.loadSignInProviders() }
    }

    private var apple: some View {
        SignInWithAppleButton(.continue) { request in
            let nonce = GoogleSignIn.random()
            appleNonce = nonce
            request.requestedScopes = [.fullName, .email]
            request.nonce = nonce.sha256Hex
        } onCompletion: { result in
            let nonce = appleNonce
            run(.apple) { await session.signIn(apple: result, nonce: nonce) }
        }
        .signInWithAppleButtonStyle(colorScheme == .dark ? .white : .black)
        .frame(height: 44).clipShape(Capsule())
        // Apple's button draws itself, so progress covers it while Apple signs in.
        .overlay {
            if pending == .apple {
                Capsule().fill(colorScheme == .dark ? Color.white : .black)
                    .overlay { ProgressView().tint(colorScheme == .dark ? .black : .white) }
                    .accessibilityIdentifier("signInAppleProgress")
            }
        }
        .disabled(pending != nil).accessibilityIdentifier("signInApple")
    }
}
