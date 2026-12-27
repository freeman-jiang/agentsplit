import SwiftUI

/// What an editor sheet opens: a new expense, a new payment (with a suggested
/// transfer), or a saved entry.
enum EditorTarget: Identifiable {
    case newExpense
    case newPayment(Api.Transfer?, Api.CurrencyCode?)
    case edit(Api.ExpenseDetail)

    var id: String {
        switch self {
        case .newExpense: "new-expense"
        case .newPayment(let transfer, _): "new-payment-" + (transfer.map { $0.from + $0.to } ?? "")
        case .edit(let detail): "edit-" + detail.expense.id
        }
    }
}

/// One group: its expenses, payments, balances and Log, as the web's group pages.
struct GroupScreen: View {
    let groupId: String
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var tab = GroupTab.expenses
    @State private var first: Client.FirstPage?
    @State private var group: Api.Group?
    @State private var balances: [Api.CurrencyBalances] = []
    @State private var failure: String?
    @State private var editor: EditorTarget?
    @State private var settings = false
    @State private var stats = false
    private struct Reload: Equatable { let changes: Int; let tab: GroupTab }
    private var current: Reload { Reload(changes: app.changes, tab: tab) }
    /// The number of the newest read, and of the read that the screen shows. Only the newest read's answer
    /// is shown, and a suggestion records only while no newer read runs.
    @State private var started = 0
    @State private var shown = -1

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 17) {
                Picker("View", selection: $tab) {
                    ForEach(GroupTab.allCases, id: \.self) { tab in Text(tab.rawValue).tag(tab) }
                }.pickerStyle(.segmented).accessibilityIdentifier("tabs")
                if let failure {
                    Retry(message: failure) { Task { await load() } }
                } else if let group {
                    personal(group)
                    switch tab {
                    case .expenses:
                        header("Expenses", action: "Add expense") { editor = .newExpense }
                        EntryList(group: group, first: $first, kind: nil, open: open)
                    case .payments:
                        Settlements(group: group, balances: balances, ready: shown == started) { transfer, currency in editor = .newPayment(transfer, currency) }
                        header("Payments", action: "Record payment") { editor = .newPayment(nil, nil) }
                        EntryList(group: group, first: $first, kind: .payment, open: open)
                    case .balances:
                        Settlements(group: group, balances: balances, ready: shown == started) { transfer, currency in editor = .newPayment(transfer, currency) }
                        BalanceTable(group: group, balances: balances)
                    case .log:
                        ActivityLog(group: group, first: $first)
                    }
                } else {
                    ProgressView("Loading group…").frame(maxWidth: .infinity).padding(.top, 50)
                }
            }.padding(.horizontal, 16).padding(.vertical, 12)
        }
        .scrollDismissesKeyboard(.interactively)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text(group?.name ?? "").font(.display(24)).lineLimit(1).minimumScaleFactor(0.7).accessibilityAddTraits(.isHeader)
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button("Stats", systemImage: "chart.bar") { stats = true }.disabled(group == nil).accessibilityIdentifier("stats")
                Button("Settings", systemImage: "gearshape") { settings = true }.disabled(group == nil).accessibilityIdentifier("settings")
            }
        }
        .navigationDestination(for: EntryLink.self) { link in
            if let group { EntryDetail(group: group, expenseId: link.id) { editor = .edit($0) } }
        }
        .haptic(.start, trigger: editor != nil) { _, new in new }
        .sheet(item: $editor) { target in
            if let group { EntryEditor(start: target, group: group, balances: balances, balancesRead: shown == started) }
        }
        .sheet(isPresented: $settings) { if let group { GroupSettings(groupId: group.id) } }
        .sheet(isPresented: $stats) { if let group { StatsScreen(group: group) } }
        // A refresh reads everything again, as after a write: the group, the active tab's list and the Log.
        // The action is a Sendable closure, so the main-actor call is awaited.
        .refreshable { await app.changed() }
        // Opening a tab reads the balances again too, as the web does, so a payment that someone else
        // recorded meanwhile does not leave a suggestion that would reverse the debt.
        .task(id: current) { await load() }
        // Opening an editor reads the balances again, as the web's payment form does when it opens,
        // so its suggested amount comes from the current balances.
        .onChange(of: editor?.id) { _, opened in if opened != nil { Task { await load() } } }
    }

    private func open(_ id: String) -> EntryLink { EntryLink(id: id) }

    private func load() async {
        started += 1
        let read = started
        let key = current
        // Once mounted, the selected list runs its own refresh alongside this read.
        let opening = group == nil || failure != nil
        do {
            let (loaded, totals, page) = try await app.client.group(groupId, opening: opening ? key.tab : nil)
            guard read == started, !Task.isCancelled, key == current else { return }
            group = loaded
            app.recentGroup = loaded.id
            balances = totals
            first = page
            shown = read
            failure = nil
        } catch let described as Failure where described.gone {
            // The account left the group, or someone deleted it; a newer read that succeeded says otherwise.
            guard read == started, !Task.isCancelled else { return }
            dismiss()
        } catch {
            // A newer read replaces this one (a tab switch also cancels it); its failure no longer matters.
            guard read == started, !Task.isCancelled else { return }
            failure = error.localizedDescription
        }
    }

    private func personal(_ group: Api.Group) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let id = group.participantId {
                let nets = balances.compactMap { bucket in bucket.balances.first { $0.participantId == id }.map { (bucket.currency, $0.net) } }
                    .filter { !Words.net($0.1, you: true).zero }
                if nets.isEmpty {
                    Label("Settled up", systemImage: "checkmark.circle").font(.sans(.headline))
                } else {
                    ForEach(nets, id: \.0) { currency, net in NetLine(net: net, currency: currency, large: true) }
                }
            } else {
                Text("Your account isn’t linked to a person here. Ask a group admin to link it.").font(.sans(.callout))
            }
        }.panel()
    }

    private func header(_ title: String, action: String, perform: @escaping () -> Void) -> some View {
        HStack {
            Text(title).font(.sans(.title2, .bold)).accessibilityAddTraits(.isHeader)
            Spacer()
            Button(action, systemImage: "plus", action: perform).buttonStyle(Pill()).accessibilityIdentifier("addEntry")
        }
    }
}

struct EntryLink: Hashable { let id: String }

/// A page-by-page list of a group's expenses, newest first, with search.
private struct EntryList: View {
    let group: Api.Group
    @Binding var first: Client.FirstPage?
    let kind: Api.ExpenseKind?
    let open: (String) -> EntryLink
    @Environment(AppState.self) private var app
    @State private var rows: [Api.Expense] = []
    /// The request for the next page, with the search of the first page, or nil after the last one.
    @State private var next: Api.Rpc.ExpensesList.Payload?
    /// A first page moves it on, so a later page of an earlier list is dropped.
    @State private var generation = 0
    @State private var search = ""
    @State private var loading = true
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if kind == nil {
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(Color.muted)
                    TextField("Search expenses", text: $search).submitLabel(.search).autocorrectionDisabled()
                        .textInputAutocapitalization(.never).accessibilityIdentifier("search")
                    if !search.isEmpty {
                        Button("Clear search", systemImage: "xmark.circle.fill") { search = "" }
                            .labelStyle(.iconOnly).foregroundStyle(Color.muted).frame(width: 44, height: 44)
                    }
                }.padding(.horizontal, 13).frame(minHeight: 44).background(Color.wash, in: RoundedRectangle(cornerRadius: 13))
            }
            if let failure {
                Retry(message: failure) { Task { await load(reset: true) } }
            } else if loading && rows.isEmpty {
                ProgressView().frame(maxWidth: .infinity)
            } else if rows.isEmpty {
                Text(!search.isEmpty ? "No expenses match your search." : kind == .payment ? "No payments yet." : "No expenses yet.")
                    .font(.sans(.callout)).foregroundStyle(Color.muted).frame(maxWidth: .infinity).padding()
            } else {
                ForEach(sections, id: \.label) { section in
                    VStack(alignment: .leading, spacing: 9) {
                        Text(section.label).eyebrow()
                        LazyVStack(spacing: 0) {
                            ForEach(section.rows) { expense in
                                if expense.id != section.rows.first?.id { Divider() }
                                NavigationLink(value: open(expense.id)) { ExpenseRow(group: group, expense: expense) }
                                    .buttonStyle(.plain).accessibilityIdentifier("entry-" + expense.id)
                            }
                        }.panel(0)
                    }
                }
                if next != nil {
                    Button("Load more") { Task { await load(reset: false) } }.buttonStyle(Pill(filled: false)).disabled(loading)
                        .frame(maxWidth: .infinity)
                }
            }
        }
        .task(id: Key(search: search, changes: app.changes)) {
            if !search.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            guard !Task.isCancelled else { return }
            await load(reset: true)
        }
    }

    private struct Key: Equatable { let search: String; let changes: Int }

    private func load(reset: Bool) async {
        // A later page waits for the load before it, and a reset drops the page after the old list at once.
        guard let request = reset ? Api.Rpc.ExpensesList.Payload.first(groupId: group.id, kind: kind, search: search) : loading ? nil : next else { return }
        if reset {
            generation += 1
            next = nil
        }
        let mine = generation
        loading = true
        defer { if mine == generation { loading = false } }
        do {
            let opening = first
            first = nil
            let page = try await app.client.entries(request, first: opening)
            guard mine == generation, !Task.isCancelled else { return }
            let prior = reset ? [] : rows
            let seen = Set(prior.map(\.id))
            rows = prior + page.expenses.filter { !seen.contains($0.id) }
            next = page.nextCursor.map { cursor in
                var following = request
                following.cursor = cursor
                return following
            }
            failure = nil
        } catch {
            if mine == generation, !Task.isCancelled { failure = error.localizedDescription }
        }
    }

    private struct Period {
        let label: String
        var rows: [Api.Expense]
    }

    private var sections: [Period] {
        if kind == .payment { return [Period(label: "Payment history", rows: rows)] }
        // The web's headings (groupByDate): Upcoming, This week, Last month, and so on.
        let labels = Ledger.must(Bridge.Calls.Headings.self, .init(dates: rows.map(\.expenseDate)))
        var result: [Period] = []
        for (row, label) in zip(rows, labels) {
            if result.last?.label != label { result.append(Period(label: label, rows: [])) }
            result[result.count - 1].rows.append(row)
        }
        return result
    }
}

/// One expense in a list: its date, title, who paid, and what it means for the viewer (expenseRowFigures).
struct ExpenseRow: View {
    let group: Api.Group
    let expense: Api.Expense
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let row = try? Ledger.run(Bridge.Calls.Row.self, .init(
            expense: .init(kind: expense.kind, currency: expense.currency, amount: expense.amount,
                           payers: expense.payers.map { .init(participantId: $0.participantId, amount: $0.amount) },
                           shares: expense.shares.map { .init(participantId: $0.participantId, amount: $0.amount) }),
            people: group.participants, viewer: group.participantId, addedBy: expense.addedBy, editedBy: expense.editedBy))
        let day = String(expense.expenseDate.suffix(2))
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .top, spacing: 10))
        layout {
            if !size.isAccessibilitySize {
                VStack(spacing: 1) {
                    Text(Words.month(expense.expenseDate, style: .short).uppercased()).font(.sans(.caption2, .medium)).foregroundStyle(Color.muted)
                    Text(day).font(.sans(.title3, .medium)).figure()
                }.frame(minWidth: 33).accessibilityLabel(Words.day(expense.expenseDate))
            } else { Text(Words.day(expense.expenseDate)).font(.sans(.caption)) }
            VStack(alignment: .leading, spacing: 4) {
                if let vendor = expense.vendor, !vendor.isEmpty { Text(vendor).font(.sans(.caption)).foregroundStyle(Color.muted) }
                Text(expense.title).font(.sans(.body, .medium)).lineLimit(2)
                if let paid = row?.paid, let amount = paid.amount {
                    Text(paid.label + " " + Words.money(amount, expense.currency)).font(.sans(.subheadline)).figure().foregroundStyle(Color.muted)
                } else { Text(Words.money(expense.amount, expense.currency)).figure() }
                if let line = row?.attribution, !line.isEmpty { Text(line).font(.sans(.caption)).foregroundStyle(Color.muted) }
            }.frame(maxWidth: .infinity, alignment: .leading)
            if let figure = row?.personal {
                VStack(alignment: size.isAccessibilitySize ? .leading : .trailing, spacing: 4) {
                    Text(figure.label).font(.sans(.caption)).foregroundStyle(Color.muted)
                    if let amount = figure.amount {
                        Text(Words.money(amount, expense.currency)).figure(.lead)
                            .foregroundStyle(figure.tone == .positive ? Color.owed : figure.tone == .negative ? .owe : .ink)
                    }
                }.layoutPriority(1)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 15).contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

extension Api.Group {
    /// "You" for the viewer, the person's label otherwise (personLabel).
    func name(_ id: String) -> String {
        if id == participantId { return "You" }
        guard let person = participants.first(where: { $0.id == id }) else { return "Unknown" }
        return person.deletedAt == nil ? person.name : "\(person.name) (deleted)"
    }
}

/// The suggested payments that settle each currency, each with a button that records it.
private struct Settlements: View {
    let group: Api.Group
    let balances: [Api.CurrencyBalances]
    /// False while the tab reads the balances again: an older suggestion could reverse a debt that someone settled meanwhile.
    let ready: Bool
    let record: (Api.Transfer, Api.CurrencyCode) -> Void
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            Text("Suggested payments").font(.sans(.headline)).accessibilityAddTraits(.isHeader)
            if balances.allSatisfy({ $0.settlements.isEmpty }) {
                Text("No payments needed.").foregroundStyle(Color.muted)
            }
            ForEach(balances, id: \.currency) { bucket in
                ForEach(bucket.settlements, id: \.self) { transfer in
                    Divider()
                    let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                    layout {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("\(group.name(transfer.from)) \(group.participantId == transfer.from ? "owe" : "owes") \(group.participantId == transfer.to ? "you" : group.name(transfer.to))")
                                .font(.sans(.subheadline))
                            Text(Words.money(transfer.amount, bucket.currency) + " · " + bucket.currency.rawValue)
                                .figure(.lead)
                                .foregroundStyle(transfer.from == group.participantId ? Color.owe : .ink)
                        }
                        if !size.isAccessibilitySize { Spacer() }
                        Button("Record payment") { record(transfer, bucket.currency) }
                            .buttonStyle(Pill(filled: transfer.from == group.participantId)).disabled(!ready)
                            .accessibilityHint("From \(group.name(transfer.from)) to \(group.name(transfer.to))")
                            .accessibilityIdentifier("pay-" + transfer.from + "-" + transfer.to)
                    }
                }
            }
        }.panel()
    }
}

/// Each person's net per currency, as bars: who owes, and who gets back.
private struct BalanceTable: View {
    let group: Api.Group
    let balances: [Api.CurrencyBalances]
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Balances").font(.sans(.headline)).accessibilityAddTraits(.isHeader)
            if balances.isEmpty { Text("No expenses yet.").foregroundStyle(Color.muted) }
            ForEach(balances, id: \.currency) { bucket in currency(bucket) }
        }.panel()
    }

    // The bars' widths use ratios; every label is the server's decimal string.
    private func currency(_ bucket: Api.CurrencyBalances) -> some View {
        let largest = bucket.balances.compactMap { Double($0.net).map(abs) }.max() ?? 0
        let rows = bucket.balances.filter { row in
            group.participants.first { $0.id == row.participantId }?.deletedAt == nil || !Words.net(row.net, you: false).zero
        }
        return VStack(spacing: 8) {
            HStack {
                Text(bucket.currency.rawValue).eyebrow().frame(width: 88, alignment: .leading)
                if !size.isAccessibilitySize {
                    Text("Owes").frame(maxWidth: .infinity, alignment: .trailing)
                    Text("Gets back").frame(maxWidth: .infinity, alignment: .leading)
                } else { Spacer() }
            }.font(.sans(.caption)).foregroundStyle(Color.muted)
            ForEach(rows, id: \.participantId) { row in
                let words = Words.net(row.net, you: false)
                let amount = words.zero ? "Settled up" : Words.money(words.magnitude, bucket.currency)
                let meaning = words.zero ? "" : words.label
                let fraction = largest > 0 ? CGFloat(abs(Double(row.net) ?? 0) / largest) : 0
                if size.isAccessibilitySize || amount.count > 11 {
                    VStack(alignment: .leading) {
                        Text(group.name(row.participantId))
                        Text(meaning + " " + amount).figure().foregroundStyle(Color.tone(words.tone))
                    }.frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    HStack(spacing: 0) {
                        Text(group.name(row.participantId)).frame(width: 92, alignment: .leading).lineLimit(1)
                        bar(words, amount, fraction: fraction, left: true)
                        Divider()
                        bar(words, amount, fraction: fraction, left: false)
                    }
                    .frame(minHeight: 30)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(group.name(row.participantId)), \(meaning) \(amount) \(bucket.currency.rawValue)")
                }
            }
        }.font(.sans(.subheadline))
    }

    private func bar(_ words: Bridge.Calls.Net.Output, _ amount: String, fraction: CGFloat, left: Bool) -> some View {
        let show = left == (words.tone == .owe)
        let edge: Alignment = left ? .trailing : .leading
        let color = Color.tone(words.tone)
        return Text(show ? amount : "").font(.sans(.subheadline, .medium)).figure().foregroundStyle(color)
            .lineLimit(1).minimumScaleFactor(0.7).padding(.horizontal, 7)
            .frame(maxWidth: .infinity, minHeight: 30, alignment: edge)
            .background {
                if show && !words.zero {
                    GeometryReader { proxy in
                        RoundedRectangle(cornerRadius: 5).fill(color.opacity(0.13))
                            .frame(width: proxy.size.width * fraction)
                            .frame(maxWidth: .infinity, alignment: edge)
                    }
                }
            }
    }
}

/// The group Log: every change, newest first, in date groups (the web's Log tab).
struct ActivityLog: View {
    let group: Api.Group
    @Binding var first: Client.FirstPage?
    @Environment(AppState.self) private var app
    @State private var activities: [Api.Activity] = []
    @State private var lines: [Bridge.Calls.Activities.OutputItem] = []
    /// The request for the next page, or nil after the last one.
    @State private var next: Api.Rpc.HistoryActivities.Payload?
    /// A first page moves it on, so a later page of an earlier Log is dropped.
    @State private var generation = 0
    @State private var failure: String?
    @State private var loading = true

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Log").font(.sans(.title2, .bold)).accessibilityAddTraits(.isHeader)
            Text("All changes in this group.").font(.sans(.subheadline)).foregroundStyle(Color.muted)
            if let failure {
                Retry(message: failure) { Task { await load(reset: true) } }
            } else if loading && lines.isEmpty {
                ProgressView().frame(maxWidth: .infinity)
            } else {
                ForEach(groups, id: \.0) { label, items in
                    VStack(alignment: .leading, spacing: 9) {
                        Text(label).eyebrow()
                        VStack(spacing: 0) {
                            ForEach(items, id: \.id) { line in
                                if line.id != items.first?.id { Divider() }
                                HStack(alignment: .firstTextBaseline, spacing: 10) {
                                    Text(line.time).font(.sans(.caption)).figure().foregroundStyle(Color.muted).frame(width: 64, alignment: .leading)
                                    line.parts.reduce(Text("")) { text, part in
                                        text + Text(part.text).font(.sans(.subheadline, part.strong ? .semibold : .regular)).foregroundColor(part.strong ? .ink : .muted)
                                    }.font(.sans(.subheadline)).frame(maxWidth: .infinity, alignment: .leading)
                                }.padding(.horizontal, 12).padding(.vertical, 11)
                            }
                        }.panel(0)
                    }
                }
                if next != nil {
                    Button("Load more") { Task { await load(reset: false) } }.buttonStyle(Pill(filled: false)).disabled(loading)
                        .frame(maxWidth: .infinity)
                }
            }
        }
        .task(id: app.changes) { await load(reset: true) }
    }

    private var groups: [(String, [Bridge.Calls.Activities.OutputItem])] {
        var result: [(String, [Bridge.Calls.Activities.OutputItem])] = []
        for line in lines {
            if result.last?.0 != line.group { result.append((line.group, [])) }
            result[result.count - 1].1.append(line)
        }
        return result
    }

    /// The page after `page`. It names the activity that the first page started at,
    /// so changes made meanwhile do not shift the pages (activitiesQuery).
    static func request(after page: Api.ActivityPage, of request: Api.Rpc.HistoryActivities.Payload) -> Api.Rpc.HistoryActivities.Payload? {
        guard page.hasMore else { return nil }
        var next = request
        next.cursor = page.nextCursor.whole
        next.atActivityId = page.atActivityId
        return next
    }

    private func load(reset: Bool) async {
        // A later page waits for the load before it, and a reset drops the page after the old Log at once.
        let request = reset ? Api.Rpc.HistoryActivities.Payload(groupId: group.id, limit: Limits.logPage) : loading ? nil : next
        guard let request else { return }
        if reset {
            generation += 1
            next = nil
        }
        let mine = generation
        loading = true
        defer { if mine == generation { loading = false } }
        do {
            let opening = first
            first = nil
            let page = try await app.client.activities(request, first: opening)
            guard mine == generation, !Task.isCancelled else { return }
            activities = (reset ? [] : activities) + page.activities
            lines = try Ledger.run(Bridge.Calls.Activities.self, activities.map {
                .init(id: $0.id, time: $0.time, type: $0.type, actorName: $0.actorName, data: $0.data,
                      expenseRevision: $0.expenseRevision, source: $0.source)
            })
            next = Self.request(after: page, of: request)
            failure = nil
        } catch {
            if mine == generation, !Task.isCancelled { failure = error.localizedDescription }
        }
    }
}
