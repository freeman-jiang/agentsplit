import SwiftUI

/// The caller's standing in one group, for its card.
enum Standing: Equatable {
    /// The account has no person in the group, so the app knows no balance.
    case unlinked
    case settled
    case open([Api.AccountBalances.BalanceItem])

    @MainActor static func of(_ groupId: String, in account: Api.AccountBalances) -> Standing {
        if account.unboundGroupIds.contains(groupId) { return .unlinked }
        let lines = account.balances.filter { $0.kind == .named && $0.groupId == groupId && !Words.net($0.amount, you: true).zero }
        return lines.isEmpty ? .settled : .open(lines)
    }
}

/// The groups directory with the caller's balances: the web's /groups page.
struct Home: View {
    let session: Session
    @Environment(AppState.self) private var app
    @State private var directory: Api.Directory?
    @State private var account: Api.AccountBalances?
    @State private var failure: String?
    @State private var loadingMore = false
    /// Counts the reads of the first page, so a later page that comes back after a refresh is dropped.
    @State private var reads = 0
    /// True while the first page reads again: a next page asked for then would use the older list's offset.
    @State private var refreshing = false
    @State private var creating = false
    @State private var adding = false
    @State private var showAccount = false
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HStack {
                        Text("Groups").font(.display()).accessibilityAddTraits(.isHeader)
                        Spacer()
                        Button("Create group", systemImage: "plus") { creating = true }
                            .buttonStyle(Pill(filled: directory?.groups.isEmpty != false)).accessibilityIdentifier("createGroup")
                    }
                    if let failure {
                        Retry(message: failure) { Task { await load() } }
                    } else if let directory {
                        if !directory.groups.isEmpty {
                            Button { adding = true } label: {
                                Label("Add expense", systemImage: "plus").frame(maxWidth: .infinity)
                            }.buttonStyle(Pill()).accessibilityIdentifier("homeExpense")
                        }
                        totals(directory)
                        if directory.groups.isEmpty {
                            // The view sets the system font on its own texts, so these name their fonts.
                            ContentUnavailableView {
                                Label { Text("No groups yet").font(.sans(.title2, .bold)) } icon: { Image(systemName: "person.2") }
                            } description: {
                                Text("Create a group to start splitting expenses.").font(.sans(.body))
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 12) {
                                Text("Your groups").eyebrow()
                                ForEach(directory.groups) { group in
                                    NavigationLink(value: group.id) { card(group) }
                                        .buttonStyle(.plain).accessibilityIdentifier("group-" + group.id)
                                }
                                // The directory comes in pages, as on the web.
                                if let next = directory.nextOffset {
                                    Button(loadingMore ? "Loading…" : "Show more groups") { Task { await more(from: Int(next)) } }
                                        .buttonStyle(Pill()).disabled(loadingMore || refreshing).frame(maxWidth: .infinity).accessibilityIdentifier("moreGroups")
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
                    Button("Account", systemImage: "person.crop.circle") { showAccount = true }
                        .font(.sans(.title3)).accessibilityIdentifier("account")
                }
            }
            .navigationDestination(for: String.self) { id in GroupScreen(groupId: id) }
            .haptic(.start, trigger: adding) { _, new in new }
            .sheet(isPresented: $adding) {
                if let directory, let id = ExpenseSelection.initial(directory.groups, recent: app.recentGroup) {
                    HomeExpense(directory: directory, loadingMore: loadingMore, more: more, selection: ExpenseSelection(id))
                }
            }
            .haptic(.start, trigger: creating) { _, new in new }
            .sheet(isPresented: $creating) {
                CreateGroup { id in
                    creating = false
                    path.append(id)
                }
            }
            .sheet(isPresented: $showAccount) { AccountScreen(session: session) }
            .refreshable { await load() }
            .task(id: app.changes) { await load() }
        }
    }

    private func load() async {
        reads += 1
        let read = reads
        refreshing = true
        defer { if read == reads { refreshing = false } }
        do {
            let (groups, account) = try await app.client.home(changes: app.changes)
            guard read == reads, !Task.isCancelled else { return }
            self.directory = groups
            self.account = account
            failure = nil
        } catch {
            guard read == reads, !Task.isCancelled else { return }
            failure = error.localizedDescription
        }
    }

    /// Adds the next page of groups; the totals and the balances stay as the first page read them.
    private func more(from offset: Int) async {
        guard !loadingMore, !refreshing, directory != nil else { return }
        loadingMore = true
        defer { loadingMore = false }
        let read = reads
        do {
            let page = try await app.client.call(Api.Rpc.GroupsDirectory.self, .init(offset: offset))
            guard read == reads, var current = directory else { return }
            let known = Set(current.groups.map(\.id))
            current.groups += page.groups.filter { !known.contains($0.id) }
            current.nextOffset = page.nextOffset
            directory = current
        } catch {
            guard read == reads else { return }
            failure = error.localizedDescription
        }
    }

    private func totals(_ directory: Api.Directory) -> some View {
        let open = directory.totals.filter { !Words.net($0.net, you: true).zero }
        return VStack(alignment: .leading, spacing: 12) {
            Text("Your balance in groups").font(.sans(.headline))
            let notes = Ledger.must(Bridge.Calls.TotalNotes.self, .init(unboundGroupCount: directory.unboundGroupCount))
            if let partial = notes.partial { Text(partial).font(.sans(.footnote)).foregroundStyle(Color.muted) }
            if open.isEmpty { Text(notes.settled).font(.sans(.title3, .medium)) }
            ForEach(open, id: \.currency) { total in NetLine(net: total.net, currency: total.currency, large: true) }
        }.panel(18)
    }

    private func card(_ group: Api.DirectoryGroup) -> some View {
        let count = group.participantCount.whole
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(group.name).font(.sans(.headline))
                Spacer()
                Image(systemName: "chevron.right").font(.sans(.caption, .bold)).foregroundStyle(Color.muted)
            }
            Label("\(count) \(count == 1 ? "person" : "people")", systemImage: "person.2")
                .font(.sans(.subheadline)).foregroundStyle(Color.muted)
            if let account {
                switch Standing.of(group.id, in: account) {
                case .unlinked:
                    Text("Your account isn’t linked to a person here.").font(.sans(.subheadline)).foregroundStyle(Color.muted)
                case .settled:
                    Text("Settled up").font(.sans(.subheadline, .medium))
                case .open(let lines):
                    ForEach(lines, id: \.currency) { line in NetLine(net: line.amount, currency: line.currency) }
                }
            }
        }.panel().contentShape(Rectangle()).accessibilityElement(children: .combine)
    }
}

/// A new group: its name, currency and people, as the web's create form.
struct CreateGroup: View {
    let created: (String) -> Void
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var key = newIdempotencyKey()
    @State private var name = ""
    @State private var currency = Api.CurrencyCode.usd
    @State private var people: [String] = [""]
    @State private var busy = false
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Group name", text: $name).accessibilityIdentifier("groupName")
                    HStack {
                        Text("Default currency")
                        Spacer()
                        CurrencyChoice(currencies: app.reference.currencies, code: $currency)
                    }
                }
                Section {
                    ForEach(people.indices, id: \.self) { index in
                        TextField("Name", text: $people[index]).accessibilityLabel("Person \(index + 1)").accessibilityIdentifier("person\(index + 1)")
                    }.onDelete { people.remove(atOffsets: $0) }
                    Button("Add person", systemImage: "plus") { people.append("") }
                } header: { Text("Other people") } footer: {
                    Text("You’re included automatically. Invite people by email from the group’s settings.")
                }
                Problem(message: failure)
            }
            .navigationTitle("Create group").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ConfirmItem {
                    if busy { ProgressView() } else {
                        Button("Create") { Task { await submit() } }.accessibilityIdentifier("saveGroup")
                            .disabled(name.trimmingCharacters(in: .whitespaces).count < Limits.groupNameMin)
                    }
                }
            }
            .disabled(busy).interactiveDismissDisabled(busy)
        }
    }

    private func submit() async {
        busy = true
        defer { busy = false }
        let others = people.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let input = Api.GroupCreateInput(
            name: name.trimmingCharacters(in: .whitespaces), slug: nil, information: "", defaultCurrency: currency,
            participants: others.map { .init(name: $0) })
        do {
            // The key stays with this draft, so a retry after no answer cannot create a second group.
            let result = try await app.client.call(Api.Rpc.GroupsCreate.self, .init(idempotencyKey: key, group: input))
            app.feel(.success)
            app.changed()
            created(result.id)
        } catch {
            app.feel(.failure)
            failure = error.localizedDescription
        }
    }
}
