import SwiftUI

/// The settings form's draft and the revision its save names, with the web's
/// rules for that revision (src/client/routes/$group/-settings-revision.ts).
/// A read of the group never replaces the draft.
struct SettingsDraft {
    var name: String
    var information: String
    var currency: Api.CurrencyCode
    private(set) var revision: Double

    init(_ details: Api.GroupDetails) {
        name = details.name
        information = details.information
        currency = details.defaultCurrency
        revision = details.revision
    }

    @MainActor mutating func peopleSaved(expected: Double, revision: Double) {
        self.revision = Ledger.must(Bridge.Calls.AfterPeopleSaved.self, .init(opened: self.revision, expected: expected, revision: revision))
    }

    /// After this form's own save: the settings as read again, or, when that read is older, the draft at the saved revision.
    @MainActor func saved(revision: Double, fresh: Api.GroupDetails?) -> SettingsDraft {
        if let fresh, Ledger.must(Bridge.Calls.ReopensAfterSave.self, .init(fresh: fresh.revision, saved: revision)) { return SettingsDraft(fresh) }
        var kept = self
        kept.revision = revision
        return kept
    }
}

/// A group's settings and people, as the web's group settings page: admins
/// change the name, information and default currency, add, rename, invite and
/// delete people; everyone sees the people and can leave the group.
struct GroupSettings: View {
    let groupId: String
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    /// The group as last read, for the people list.
    @State private var details: Api.GroupDetails?
    /// The settings as the form opened them; nil until the first read.
    @State private var draft: SettingsDraft?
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
                if let details, let draft = Binding($draft) {
                    form(details, draft: draft)
                } else if let loadFailure {
                    Retry(message: loadFailure) { Task { await load() } }
                } else {
                    ProgressView()
                }
            }
            .navigationTitle("Group settings").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() }.disabled(busy) } }
            .task { await load() }
        }
        // A write that runs finishes on this sheet, so its outcome and its haptic have a screen.
        .interactiveDismissDisabled(busy)
    }

    private func form(_ details: Api.GroupDetails, draft: Binding<SettingsDraft>) -> some View {
        let admin = details.role == .admin
        let people = details.people.filter { $0.deletedAt == nil }
        return Form {
            if admin {
                Section("Group") {
                    TextField("Group name", text: draft.name).accessibilityIdentifier("groupName")
                    TextField("Information", text: draft.information, axis: .vertical).lineLimit(2...6)
                    HStack {
                        Text("Default currency")
                        Spacer()
                        CurrencyChoice(currencies: app.reference.currencies, code: draft.currency)
                    }
                    Button(saved ? "Saved" : "Save settings") { Task { await saveSettings(details) } }
                        .disabled(busy || draft.wrappedValue.name.trimmingCharacters(in: .whitespaces).isEmpty).accessibilityIdentifier("saveSettings")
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
        // Each dialog hands its person to the action: closing the dialog clears the
        // state before the action's task runs.
        .alert("Name for \(renaming?.name ?? "")", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { person in
            TextField("Name", text: $rename)
            Button("Save name") { Task { await renamePerson(person, details) } }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Email for \(inviting?.name ?? "")", isPresented: Binding(get: { inviting != nil }, set: { if !$0 { inviting = nil } }), presenting: inviting) { person in
            TextField("name@example.com", text: $email).keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
            Button("Create invitation") { Task { await invite(person, details) } }
            Button("Cancel", role: .cancel) {}
        } message: { person in
            Text("Only the account with this email can join as \(person.name). The link expires in \(Limits.invitationDays) days.")
        }
        .confirmationDialog("Delete \(deleting?.name ?? "")?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible, presenting: deleting) { person in
            Button("Delete person", role: .destructive) { Task { await deletePerson(person, details) } }
        } message: { person in
            Text(Ledger.must(Bridge.Calls.DeleteConsequences.self, .init(status: .init(rawValue: person.status.rawValue), inExpenses: person.inExpenses)))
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
                Text(status).font(.sans(.caption)).foregroundStyle(Color.muted)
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

    /// Reads the group and opens the settings form as it is now.
    private func load() async {
        do {
            let loaded = try await app.client.call(Api.Rpc.GroupsDetails.self, .init(groupId: groupId))
            details = loaded
            draft = SettingsDraft(loaded)
            failure = nil
            loadFailure = nil
        } catch {
            // With the form open (a reload after a conflict), the form shows why the read failed and keeps the
            // conflict's "Load the latest version", so the person can try again; the first read shows Retry.
            if draft != nil {
                let read = (error as? Failure) ?? Failure.describe(nil, write: false)
                failure = failure?.kind == .conflict ? Failure(kind: .conflict, message: read.message, declared: failure?.declared) : read
            } else {
                loadFailure = error.localizedDescription
            }
        }
    }

    /// Reads the group for the people list; the settings draft stays as typed.
    private func refresh() async {
        app.changed()
        do {
            details = try await app.client.call(Api.Rpc.GroupsDetails.self, .init(groupId: groupId))
        } catch {
            failure = Failure.describe(nil, write: false)
        }
    }

    /// One change at a time; afterwards the page and the app read the group again. The haptic is the
    /// write's outcome: a read after a write that went through shows its own failure, and still succeeds.
    private func run(_ work: () async throws -> Void) async {
        busy = true
        failure = nil
        defer { busy = false }
        var thrown: (any Error)?
        do { try await work() } catch { thrown = error }
        if let thrown {
            failure = (thrown as? Failure) ?? Failure.describe(nil, write: false)
            app.changed()
        }
        app.feel(.of(error: thrown))
    }

    private func saveSettings(_ details: Api.GroupDetails) async {
        guard let draft else { return }
        await run {
            let result = try await app.client.call(Api.Rpc.GroupsUpdate.self, .init(groupId: details.id, expectedRevision: draft.revision, idempotencyKey: newIdempotencyKey(),
                changes: .init(name: draft.name, information: draft.information, defaultCurrency: draft.currency)))
            saved = true
            app.changed()
            // The read after the save can fail; the next save still names the revision this one made.
            var fresh: Api.GroupDetails?
            do {
                fresh = try await app.client.call(Api.Rpc.GroupsDetails.self, .init(groupId: groupId))
            } catch let described as Failure {
                failure = described
            }
            if let fresh { self.details = fresh }
            self.draft = draft.saved(revision: result.revision, fresh: fresh)
        }
    }

    /// The people list with one change: a new person or a new name.
    private func savePeople(_ details: Api.GroupDetails, _ people: [Api.GroupChanges.ParticipantItem]) async throws {
        let expected = details.revision
        let result = try await app.client.call(Api.Rpc.GroupsUpdate.self, .init(groupId: details.id, expectedRevision: expected, idempotencyKey: newIdempotencyKey(), changes: .init(participants: people)))
        draft?.peopleSaved(expected: expected, revision: result.revision)
        await refresh()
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

    private func renamePerson(_ person: Api.Person, _ details: Api.GroupDetails) async {
        let changed = rename.trimmingCharacters(in: .whitespaces)
        guard !changed.isEmpty else { return }
        await run { try await savePeople(details, current(details).map { $0.id == person.id ? .init(id: person.id, name: changed) : $0 }) }
    }

    private func deletePerson(_ person: Api.Person, _ details: Api.GroupDetails) async {
        await run {
            let expected = details.revision
            let result = try await app.client.call(Api.Rpc.GroupsDeletePerson.self, .init(groupId: details.id, expectedRevision: expected, idempotencyKey: newIdempotencyKey(), participantId: person.id))
            draft?.peopleSaved(expected: expected, revision: result.revision)
            await refresh()
        }
    }

    private func invite(_ person: Api.Person, _ details: Api.GroupDetails) async {
        await run {
            let result = try await app.client.call(Api.Rpc.GroupsAccess.self, .init(idempotencyKey: newIdempotencyKey(),
                request: .invite(.init(groupId: details.id, email: email.trimmingCharacters(in: .whitespaces), participantId: person.id))))
            link = result.invitation?.url.flatMap(URL.init(string:))
            await refresh()
        }
    }

    private func access(_ request: Api.AccessRequest) async {
        await run {
            _ = try await app.client.call(Api.Rpc.GroupsAccess.self, .init(idempotencyKey: newIdempotencyKey(), request: request))
            link = nil
            await refresh()
        }
    }

    private func leave(_ details: Api.GroupDetails) async {
        await run {
            _ = try await app.client.call(Api.Rpc.GroupsAccess.self, .init(idempotencyKey: newIdempotencyKey(), request: .leave(.init(groupId: details.id))))
            app.changed()
            dismiss()
        }
    }
}
