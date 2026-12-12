import SwiftUI

struct Groups: View {
    let store: any Store
    let disconnect: () -> Void
    @State private var directory: Directory?
    @State private var totals: [Net] = []
    @State private var reference: Reference?
    @State private var failure: String?
    @State private var creating = false
    @State private var confirming = false
    @State private var refresh = UUID()
    @State private var request = UUID()
    @State private var path: [GroupSummary] = []

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HStack {
                        Text("Groups").font(.display()).accessibilityAddTraits(.isHeader)
                        Spacer()
                        Button("Create group", systemImage: "plus") { creating = true }
                            .buttonStyle(Pill()).disabled(reference == nil || !store.canWrite).accessibilityIdentifier("createGroup")
                    }
                    if let failure {
                        Retry(message: failure) { refresh = UUID() }
                    } else if let directory, let reference {
                        if !store.canWrite {
                            Text("Read-only access. To make changes, disconnect in Account and sign in with Allow changes.")
                                .font(.callout).foregroundStyle(Color.muted)
                        }
                        summary(directory, reference)
                        if directory.groups.isEmpty {
                            ContentUnavailableView("No groups yet", systemImage: "person.2", description: Text("Create a group to start splitting expenses."))
                        } else {
                            VStack(alignment: .leading, spacing: 12) {
                                Text("Recent groups").eyebrow()
                                ForEach(directory.groups) { group in
                                    NavigationLink(value: group) {
                                        groupCard(group, directory, reference)
                                    }.buttonStyle(.plain).accessibilityIdentifier("group-" + group.id)
                                }
                            }
                        }
                    } else {
                        ProgressView("Loading groups…").frame(maxWidth: .infinity).padding(.top, 80)
                    }
                }.padding(18)
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) { Mark(height: 30) }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if store.fixedDay != nil {
                            Button("Reset sample data", systemImage: "arrow.counterclockwise", action: disconnect)
                        } else {
                            Button("Disconnect", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { confirming = true }
                        }
                    } label: {
                        Image(systemName: "person.crop.circle").font(.title2)
                    }.accessibilityLabel("Account")
                }
            }
            .confirmationDialog("Disconnect this iPhone?", isPresented: $confirming, titleVisibility: .visible) {
                Button("Disconnect", role: .destructive, action: disconnect)
            } message: {
                Text("This removes saved access from this iPhone. Manage connections on agentsplit.net.")
            }
            .navigationDestination(for: GroupSummary.self) { summary in
                if let reference {
                    GroupScreen(store: store, reference: reference, summary: summary) { refresh = UUID() }
                }
            }
            .sheet(isPresented: $creating) {
                if let reference {
                    CreateGroup(store: store, reference: reference) { group in
                        creating = false
                        refresh = UUID()
                        path.append(group)
                    }
                }
            }
            .refreshable { await load() }
            .task(id: refresh) { await load() }
        }
    }

    private func load() async {
        let token = UUID()
        request = token
        do {
            if reference == nil { reference = try await store.reference() }
            let data = try await store.directory()
            guard request == token, !Task.isCancelled else { return }
            totals = try data.totals().filter { !$0.zero }
            directory = data
            failure = nil
        } catch {
            if request == token && !Task.isCancelled { failure = error.localizedDescription }
        }
    }

    private func summary(_ data: Directory, _ ref: Reference) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Your balance in groups").font(.headline)
            if totals.isEmpty && data.unbound.isEmpty {
                Text("Settled up").font(.title2.weight(.medium))
            }
            ForEach(totals) { net in NetLine(net: net, reference: ref, large: true) }
            if !data.unbound.isEmpty {
                Text("Partial balance. An admin needs to link you to a person in each missing group.")
                    .font(.footnote).foregroundStyle(Color.muted)
            }
        }.panel(18)
    }

    private func groupCard(_ group: GroupSummary, _ data: Directory, _ ref: Reference) -> some View {
        let nets = data.nets[group.id, default: []].filter { !$0.zero }
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(group.name).font(.headline)
                Spacer()
                Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(Color.muted)
            }
            Label("\(group.count) \(group.count == 1 ? "person" : "people")", systemImage: "person.2")
                .font(.subheadline).foregroundStyle(Color.muted)
            if data.unbound.contains(group.id) {
                Text("Not linked").foregroundStyle(Color.muted)
            } else if nets.isEmpty {
                Text("Settled up").font(.subheadline.weight(.medium))
            } else {
                ForEach(nets) { net in NetLine(net: net, reference: ref) }
            }
        }.panel().contentShape(Rectangle()).accessibilityElement(children: .combine)
    }
}

private struct CreateGroup: View {
    let store: any Store
    let reference: Reference
    let created: (GroupSummary) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var id = newID()
    @State private var name = ""
    @State private var currency = "USD"
    @State private var people = [""]
    @State private var busy = false
    @State private var failure: String?
    @State private var uncertain = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Group name", text: $name).accessibilityIdentifier("groupName")
                    HStack {
                        Text("Default currency")
                        Spacer()
                        CurrencyChoice(reference: reference, code: $currency)
                    }
                }
                Section {
                    ForEach(people.indices, id: \.self) { index in
                        TextField("Name", text: $people[index]).accessibilityLabel("Person \(index + 1)")
                    }.onDelete { people.remove(atOffsets: $0) }
                    Button("Add person", systemImage: "plus") { people.append("") }
                } header: { Text("Other people") } footer: {
                    Text("You’re included automatically. Adding names doesn’t send invitations.")
                }
                if let failure { Text(failure).foregroundStyle(Color.owe) }
            }
            .navigationTitle("Create group").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(uncertain ? "Check" : "Create") { Task { await submit() } }
                        .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).count < 2)
                }
            }.disabled(busy).interactiveDismissDisabled(busy)
        }
    }

    private func submit() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            if uncertain {
                let data = try await store.directory()
                if let group = data.groups.first(where: { $0.id == id }) { created(group); return }
                uncertain = false
                failure = "The group isn’t in your list. You can try again."
                return
            }
            let names = people.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let value = NewGroup(name: name.trimmingCharacters(in: .whitespacesAndNewlines), code: currency, people: names)
            try await store.create(id: id, group: value)
            created(GroupSummary(id: id, name: value.name, count: names.count + 1))
        } catch {
            if (error as? Problem)?.code == "UNKNOWN" { uncertain = true }
            failure = error.localizedDescription
        }
    }
}
