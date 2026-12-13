import SwiftUI

/// A group's settings and people, as the web's group settings page: admins
/// change the name, information and default currency, add, rename, invite and
/// delete people; everyone sees the people and can leave the group.
struct GroupSettings: View {
    let groupId: String
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var details: Api.GroupDetails?
    /// The revision the settings form opened at; a people change moves it on.
    @State private var revision: Double = 0
    @State private var name = ""
    @State private var information = ""
    @State private var currency = Api.CurrencyCode(rawValue: "USD")
    @State private var newName = ""
    @State private var renaming: Api.Person?
    @State private var rename = ""
    @State private var inviting: Api.Person?
    @State private var email = ""
    @State private var link: URL?
    @State private var deleting: Api.Person?
    @State private var leaving = false
    @State private var busy = false
    @State private var failure: Failure?
    @State private var loadFailure: String?
    @State private var saved = false

    var body: some View {
        NavigationStack {
            Group {
                if let details {
                    form(details)
                } else if let loadFailure {
                    Retry(message: loadFailure) { Task { await load() } }
                } else {
                    ProgressView()
                }
            }
            .navigationTitle("Group settings").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
            .task { await load() }
        }
    }

    private func form(_ details: Api.GroupDetails) -> some View {
        let admin = details.role == .admin
        let people = details.people.filter { $0.deletedAt == nil }
        return Form {
            if admin {
                Section("Group") {
                    TextField("Group name", text: $name).accessibilityIdentifier("groupName")
                    TextField("Information", text: $information, axis: .vertical).lineLimit(2...6)
                    if let reference = app.reference {
                        HStack {
                            Text("Default currency")
                            Spacer()
                            CurrencyChoice(currencies: reference.currencies, code: $currency)
                        }
                    }
                    Button(saved ? "Saved" : "Save settings") { Task { await saveSettings(details) } }
                        .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty).accessibilityIdentifier("saveSettings")
                }
            }
            Section("People") {
                ForEach(people) { person in row(person, details: details, admin: admin) }
                if admin {
                    HStack {
                        TextField("New person’s name", text: $newName).accessibilityIdentifier("newPerson")
                        Button("Add person") { Task { await addPerson(details) } }
                            .disabled(busy || newName.trimmingCharacters(in: .whitespaces).isEmpty).accessibilityIdentifier("addPerson")
                    }
                }
                if let link {
                    ShareLink(item: link) { Label("Share the invitation link", systemImage: "square.and.arrow.up") }
                }
            }
            if let failure {
                Section { WriteFailure(failure: failure, reload: { Task { await load() } }) }
            }
            Section {
                Button("Leave group", role: .destructive) { leaving = true }.accessibilityIdentifier("leaveGroup")
            }
        }
        .disabled(busy)
        .alert("Name for \(renaming?.name ?? "")", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $rename)
            Button("Save name") { Task { await renamePerson(details) } }
            Button("Cancel", role: .cancel) { renaming = nil }
        }
        .alert("Google email for \(inviting?.name ?? "")", isPresented: Binding(get: { inviting != nil }, set: { if !$0 { inviting = nil } })) {
            TextField("name@gmail.com", text: $email).keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
            Button("Create invitation") { Task { await invite(details) } }
            Button("Cancel", role: .cancel) { inviting = nil }
        } message: {
            Text("Only this Google account can join as \(inviting?.name ?? ""). The link expires in \(Limits.invitationDays) days.")
        }
        .confirmationDialog("Delete \(deleting?.name ?? "")?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible) {
            Button("Delete person", role: .destructive) { Task { await deletePerson(details) } }
        } message: {
            if let deleting {
                Text(Ledger.must(Bridge.Calls.DeleteConsequences.self, .init(status: .init(rawValue: deleting.status.rawValue), inExpenses: deleting.inExpenses)))
            }
        }
        .confirmationDialog("Leave this group?", isPresented: $leaving, titleVisibility: .visible) {
            Button("Leave group", role: .destructive) { Task { await leave(details) } }
        } message: { Text("You will need a new invitation to return.") }
    }

    private func row(_ person: Api.Person, details: Api.GroupDetails, admin: Bool) -> some View {
        let pending = details.invitations.first { $0.participantId == person.id }
        let status = person.status == .joined ? "Joined · \(person.role == .admin ? "Admin" : "Member")" : person.status == .invited ? "Invited" : "Not joined"
        return HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(person.name)
                Text(status).font(.caption).foregroundStyle(Color.muted)
            }
            Spacer()
            if admin {
                Menu {
                    if person.status != .joined {
                        if let pending {
                            Button("Revoke invitation") { Task { await access(.revokeInvitation(.init(groupId: details.id, invitationId: pending.id))) } }
                        } else {
                            Button("Invite") { email = ""; inviting = person }
                        }
                    }
                    if !person.reserved { Button("Edit name") { rename = person.name; renaming = person } }
                    if person.id != details.participantId {
                        Button("Delete person", role: .destructive) { deleting = person }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle").frame(width: 44, height: 44)
                }
                .accessibilityLabel("Actions for \(person.name)").accessibilityIdentifier("person-" + person.id)
            }
        }
    }

    // MARK: Writes

    private func load() async {
        do {
            _ = try await app.loadReference()
            let loaded = try await app.client.call(Api.Rpc.GroupsDetails.self, .init(groupId: groupId))
            details = loaded
            revision = loaded.revision
            name = loaded.name
            information = loaded.information
            currency = loaded.defaultCurrency
            failure = nil
            loadFailure = nil
        } catch {
            loadFailure = error.localizedDescription
        }
    }

    /// One change at a time; afterwards the page and the app read the group again.
    private func run(_ work: () async throws -> Void) async {
        busy = true
        failure = nil
        defer { busy = false }
        do { try await work() } catch let described as Failure { failure = described } catch { failure = Failure.describe(nil, write: false) }
        app.changed()
    }

    private func saveSettings(_ details: Api.GroupDetails) async {
        await run {
            let result = try await app.client.call(Api.Rpc.GroupsUpdate.self, .init(groupId: details.id, expectedRevision: revision, idempotencyKey: newIdempotencyKey(),
                changes: .init(name: name, information: information, defaultCurrency: currency)))
            revision = result.revision
            saved = true
            await load()
        }
    }

    /// The people list with one change: a new person or a new name.
    private func savePeople(_ details: Api.GroupDetails, _ people: [Api.GroupChanges.ParticipantItem]) async throws {
        let expected = details.revision
        let result = try await app.client.call(Api.Rpc.GroupsUpdate.self, .init(groupId: details.id, expectedRevision: expected, idempotencyKey: newIdempotencyKey(), changes: .init(participants: people)))
        if revision == expected { revision = result.revision }
        await load()
    }

    private func current(_ details: Api.GroupDetails) -> [Api.GroupChanges.ParticipantItem] {
        details.people.filter { $0.deletedAt == nil }.map { .init(id: $0.id, name: $0.name) }
    }

    private func addPerson(_ details: Api.GroupDetails) async {
        let added = newName.trimmingCharacters(in: .whitespaces)
        await run {
            try await savePeople(details, current(details) + [.init(name: added)])
            newName = ""
        }
    }

    private func renamePerson(_ details: Api.GroupDetails) async {
        guard let person = renaming else { return }
        let changed = rename.trimmingCharacters(in: .whitespaces)
        renaming = nil
        guard !changed.isEmpty else { return }
        await run { try await savePeople(details, current(details).map { $0.id == person.id ? .init(id: person.id, name: changed) : $0 }) }
    }

    private func deletePerson(_ details: Api.GroupDetails) async {
        guard let person = deleting else { return }
        deleting = nil
        await run {
            _ = try await app.client.call(Api.Rpc.GroupsDeletePerson.self, .init(groupId: details.id, expectedRevision: details.revision, idempotencyKey: newIdempotencyKey(), participantId: person.id))
            await load()
        }
    }

    private func invite(_ details: Api.GroupDetails) async {
        guard let person = inviting else { return }
        inviting = nil
        await run {
            let result = try await app.client.call(Api.Rpc.GroupsAccess.self, .init(idempotencyKey: newIdempotencyKey(),
                request: .invite(.init(groupId: details.id, email: email.trimmingCharacters(in: .whitespaces), participantId: person.id))))
            link = result.invitation?.url.flatMap(URL.init(string:))
            await load()
        }
    }

    private func access(_ request: Api.AccessRequest) async {
        await run {
            _ = try await app.client.call(Api.Rpc.GroupsAccess.self, .init(idempotencyKey: newIdempotencyKey(), request: request))
            link = nil
            await load()
        }
    }

    private func leave(_ details: Api.GroupDetails) async {
        await run {
            _ = try await app.client.call(Api.Rpc.GroupsAccess.self, .init(idempotencyKey: newIdempotencyKey(), request: .leave(.init(groupId: details.id))))
            dismiss()
        }
    }
}
