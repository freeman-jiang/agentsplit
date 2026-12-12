import SwiftUI
import AuthenticationServices

@main
struct AgentSplitApp: App {
    var body: some Scene {
        WindowGroup { Root().tint(.ink) }
    }
}

private struct Root: View {
    @Environment(\.webAuthenticationSession) private var browser
    @State private var connection = Connection()
    @State private var store: (any Store)?
    @State private var working = false
    @State private var failure: String?
    @State private var generation = UUID()

    var body: some View {
        GroupContent()
            .task { restore() }
    }

    @ViewBuilder private func GroupContent() -> some View {
        if let store {
            Groups(store: store, disconnect: disconnect)
                .id(generation)
                .alert("Could not disconnect", isPresented: .init(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
                    Button("OK") { failure = nil }
                } message: { Text(failure ?? "") }
        } else {
            VStack(spacing: 24) {
                Spacer()
                Image("Mark").resizable().scaledToFit().frame(width: 82, height: 82).accessibilityHidden(true)
                Text("AgentSplit").font(.display(48))
                Text("Split expenses and see who owes whom.").multilineTextAlignment(.center).foregroundStyle(Color.muted)
                Spacer()
                if let failure { Text(failure).foregroundStyle(Color.owe).font(.callout) }
                Button {
                    Task {
                        working = true
                        failure = nil
                        defer { working = false }
                        do {
                            try await connection.connect(browser: browser)
                            store = Server(connection: connection)
                        } catch ASWebAuthenticationSessionError.canceledLogin {
                            return
                        } catch { failure = error.localizedDescription }
                    }
                } label: {
                    HStack {
                        if working { ProgressView().tint(.paper) }
                        Text("Continue with Google")
                    }.frame(maxWidth: .infinity, minHeight: 12).padding(.vertical, 9)
                }.buttonStyle(Pill()).disabled(working)
                Text("Sign in on agentsplit.net and allow access to your groups.")
                    .font(.footnote).foregroundStyle(Color.muted).multilineTextAlignment(.center)
            }.padding(30)
        }
    }

    private func restore() {
        guard store == nil else { return }
#if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("-sample") || ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil {
            let sample = SampleStore()
            sample.failNextSave = arguments.contains("-fail-save")
            store = sample
            return
        }
#endif
        do {
            try connection.restore()
            if connection.connected { store = Server(connection: connection) }
        } catch { failure = error.localizedDescription }
    }

    private func disconnect() {
#if DEBUG
        if store is SampleStore {
            store = SampleStore()
            generation = UUID()
            return
        }
#endif
        do {
            try connection.forget()
            store = nil
            connection = Connection()
            generation = UUID()
        } catch { failure = error.localizedDescription }
    }
}
