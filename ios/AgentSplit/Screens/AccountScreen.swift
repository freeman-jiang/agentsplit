import SwiftUI

/// The account, as the web's settings page: the display name, signing out,
/// and deleting the account.
struct AccountScreen: View {
    let session: Session
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var account: Api.Account?
    @State private var name = ""
    @State private var saved = false
    @State private var busy = false
    @State private var problem: String?
    @State private var confirmDelete = false

    var body: some View {
        NavigationStack {
            Form {
                if let account {
                    Section {
                        TextField("Display name", text: $name).textContentType(.name).accessibilityIdentifier("displayName")
                        Button(saved ? "Saved" : "Save name") { Task { await saveName() } }
                            .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty || name == account.profile.name)
                            .accessibilityIdentifier("saveName")
                    } header: {
                        Text("Profile")
                    } footer: {
                        Text("Signed in as \(account.profile.email). Your name shows in groups and expenses.")
                    }
                } else if problem == nil {
                    ProgressView()
                }
                if let problem { Section { Problem(message: problem) } }
                Section {
                    ForEach(Config.PublicPage.allCases, id: \.self) { page in
                        Link(page.title, destination: page.url).accessibilityIdentifier(page.rawValue)
                    }
                    NavigationLink("Acknowledgements") { Acknowledgements() }
                }
                Section {
                    Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right") { Task { await signOut() } }
                        .disabled(busy).accessibilityIdentifier("signOut")
                }
                Section {
                    Button("Delete account", role: .destructive) { confirmDelete = true }.disabled(busy).accessibilityIdentifier("deleteAccount")
                } footer: {
                    Text("You leave every group and your agents lose access. Expenses, receipts and history stay. Balances show you as “Deleted person”. Some records can still contain your name or email address. You cannot undo this.")
                }
            }
            .navigationTitle("Account").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() }.disabled(busy) } }
            .confirmationDialog("Delete your account?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete account", role: .destructive) { Task { await deleteAccount() } }
            } message: {
                Text("You leave every group and your agents lose access. Shared records stay. You cannot undo this.")
            }
            .task { await load() }
        }
        // A write that runs finishes on this sheet, so its outcome and its haptic have a screen.
        .interactiveDismissDisabled(busy)
    }

    private func load() async {
        do {
            let loaded = try await app.client.call(Api.Rpc.AccountGet.self)
            account = loaded
            name = loaded.profile.name
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }

    private func saveName() async {
        busy = true
        defer { busy = false }
        do {
            let result = try await app.client.call(Api.Rpc.AccountUpdateProfile.self, .init(name: name.trimmingCharacters(in: .whitespaces)))
            account?.profile = result.profile
            name = result.profile.name
            saved = true
            problem = nil
            app.feel(.success)
            app.changed()
        } catch {
            app.feel(.of(error: error))
            problem = error.localizedDescription
        }
    }

    private func signOut() async {
        busy = true
        defer { busy = false }
        // A sign-out that could not clear the Keychain keeps the session, and says why here.
        problem = await session.signOut()
    }

    private func deleteAccount() async {
        busy = true
        defer { busy = false }
        do {
            let deleted = try await app.client.call(Api.Rpc.AccountDelete.self)
            // Root plays it after the sign-out below: the feedback outlives this screen.
            app.feel(.success)
            // When Apple did not confirm that it stopped Sign in with Apple, the sign-in screen says how to stop it.
            session.forget(notice: Ledger.must(Bridge.Calls.AppleNotice.self, .init(appleSignIn: deleted.appleSignIn.map { .init(rawValue: $0.rawValue) })))
        } catch {
            app.feel(.of(error: error))
            problem = error.localizedDescription
        }
    }
}

private struct Acknowledgements: View {
    var body: some View {
        ScrollView {
            if let url = Bundle.main.url(forResource: "LICENSE", withExtension: "txt"),
               let license = try? String(contentsOf: url, encoding: .utf8) {
                Text(verbatim: license)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
            } else {
                Problem(message: "The license could not be loaded.")
            }
        }
        .navigationTitle("Acknowledgements")
        .navigationBarTitleDisplayMode(.inline)
    }
}
