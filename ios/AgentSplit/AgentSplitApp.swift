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
    /// The server's categories, currencies, split modes and limits, read at sign-in (Session.start) and again by refreshReference.
    private(set) var reference: Api.Reference
    private(set) var changes = 0

    init(client: Client, me: Api.Me, reference: Api.Reference) {
        self.client = client
        self.me = me
        self.reference = reference
    }

    func changed() { changes += 1 }

    /// Reads the reference data again and registers its currencies. The server can
    /// add a currency while the app runs; the bundle must know it before a screen
    /// shows money in it. A failed read changes nothing: the screens' own reads
    /// report a server that does not answer.
    func refreshReference() async {
        guard let latest = try? await client.call(Api.Rpc.ReferenceGet.self) else { return }
        Session.register(latest)
        reference = latest
    }

    func category(_ id: Double) -> Api.Category? { reference.categories.first { $0.id == id } }
}

private struct Root: View {
    let session: Session
    @Environment(\.scenePhase) private var phase
    @State private var app: AppState?

    var body: some View {
        content
            .task { await session.restore() }
            .onChange(of: phase) { _, now in
                if now == .active, let app { Task { await app.refreshReference() } }
            }
            .onChange(of: session.state) { _, state in
                if case .signedIn(let me) = state, let client = session.client, let reference = session.reference {
                    app = AppState(client: client, me: me, reference: reference)
                } else {
                    app = nil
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

private struct SignIn: View {
    let session: Session
    let message: String?
    @Environment(\.webAuthenticationSession) private var browser
    @State private var working = false

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            Image("Mark").resizable().scaledToFit().frame(width: 82, height: 82).accessibilityHidden(true)
            Text("AgentSplit").font(.display(48))
            Text("Split expenses and see who owes whom.").multilineTextAlignment(.center).foregroundStyle(Color.muted)
            Spacer()
            if let message { Text(message).foregroundStyle(Color.owe).font(.callout).multilineTextAlignment(.center) }
            Button {
                Task {
                    working = true
                    defer { working = false }
                    await session.signIn(browser: browser)
                }
            } label: {
                HStack {
                    if working { ProgressView().tint(.paper) }
                    Text("Continue with Google")
                }.frame(maxWidth: .infinity, minHeight: 12).padding(.vertical, 9)
            }.buttonStyle(Pill()).disabled(working).accessibilityIdentifier("signIn")
            Text("Use the Google account of your AgentSplit account.")
                .font(.footnote).foregroundStyle(Color.muted).multilineTextAlignment(.center)
        }.padding(30)
    }
}
