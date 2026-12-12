import SwiftUI

struct GroupScreen: View {
    let store: any Store
    let reference: Reference
    let summary: GroupSummary
    let changed: () -> Void
    private enum Tab: String, CaseIterable { case expenses = "Expenses", payments = "Payments", balances = "Balances" }
    @State private var tab = Tab.expenses
    @State private var group: Group?
    @State private var buckets: [Bucket] = []
    @State private var rows: [Entry] = []
    @State private var next: Int?
    @State private var search = ""
    @State private var adding: Entry?
    @State private var people = false
    @State private var failure: String?
    @State private var loading = true
    @State private var refresh = UUID()
    @State private var request = UUID()
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 17) {
                Picker("View", selection: $tab) {
                    ForEach(Tab.allCases, id: \.self) { tab in Text(tab.rawValue).tag(tab) }
                }.pickerStyle(.segmented)
                if let failure {
                    Retry(message: failure) { reload() }
                } else if let group {
                    personal(group)
                    if tab != .balances {
                        sectionHeader(group)
                    }
                    if tab != .expenses {
                        suggestions(group)
                    }
                    if tab == .balances {
                        chart(group)
                    } else {
                        entries(group)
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
                Text(group?.name ?? summary.name).font(.display(24)).lineLimit(1).minimumScaleFactor(0.7)
                    .accessibilityAddTraits(.isHeader)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("People", systemImage: "person.2") { people = true }.disabled(group == nil)
            }
        }
        .sheet(isPresented: $people) {
            if let group {
                NavigationStack {
                    List(group.active) { person in
                        HStack {
                            Initial(person: person)
                            Text(person.label)
                            if person.id == group.viewer { Text("(you)").foregroundStyle(Color.muted) }
                        }
                    }
                    .navigationTitle("People").navigationBarTitleDisplayMode(.inline)
                    .toolbar { Button("Done") { people = false } }
                }.presentationDetents([.medium, .large])
            }
        }
        .sheet(item: $adding) { entry in
            if let group {
                Editor(store: store, reference: reference, group: group, buckets: buckets, entry: entry) {
                    adding = nil
                    afterChange()
                }
            }
        }
        .task(id: refresh) { await load() }
        .onChange(of: tab) { _, _ in
            search = ""
            rows = []
            next = nil
            loading = true
            reload()
        }
        .task(id: search) {
            guard group != nil, tab == .expenses else { return }
            do {
                if !search.isEmpty { try await Task.sleep(for: .milliseconds(300)) }
                try Task.checkCancellation()
                await load(listOnly: true)
            } catch is CancellationError { return } catch { failure = error.localizedDescription }
        }
        .refreshable { await load() }
    }

    private func reload() { refresh = UUID() }

    private func afterChange() {
        changed()
        search = ""
        group = nil
        rows = []
        reload()
    }

    private func load(listOnly: Bool = false, cursor: Int = 0) async {
        let token = UUID()
        request = token
        loading = true
        defer { if token == request { loading = false } }
        do {
            let current: Group
            if listOnly, let group { current = group }
            else { current = try await store.group(summary.id) }
            let balances = listOnly ? buckets : try await store.balances(current.id)
            let page = tab == .balances ? Page(entries: [], next: nil) :
                try await store.list(group: current, cursor: cursor, search: search, payments: tab == .payments)
            guard token == request, !Task.isCancelled else { return }
            group = current
            buckets = balances
            let prior = cursor == 0 ? [] : rows
            let seen = Set(prior.map(\.id))
            rows = prior + page.entries.filter { !seen.contains($0.id) }
            next = page.next
            failure = nil
        } catch {
            if request == token && !Task.isCancelled { failure = error.localizedDescription }
        }
    }

    private func create(_ group: Group, transfer: Transfer? = nil, currency: String? = nil) {
        let payment = tab != .expenses
        let draft = Draft(group: group, day: store.today(payment: payment), payment: payment, transfer: transfer, currency: currency)
        adding = Entry(id: newID(), revision: nil, draft: draft)
    }

    private func personal(_ group: Group) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let id = group.viewer {
                let amounts = buckets.map { $0.net(id) }.filter { !$0.zero }
                if amounts.isEmpty {
                    Label("Settled up", systemImage: "checkmark.circle").font(.headline)
                } else {
                    ForEach(amounts) { net in NetLine(net: net, reference: reference, large: true) }
                }
            } else {
                Text("Your account isn’t linked to a person here. Ask a group admin to link it.").font(.callout)
            }
        }.panel()
    }

    private func sectionHeader(_ group: Group) -> some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
        return layout {
            Text(tab.rawValue).font(.title2.bold()).accessibilityAddTraits(.isHeader)
            if !size.isAccessibilitySize { Spacer() }
            Button(tab == .expenses ? "Add expense" : "Record payment", systemImage: "plus") { create(group) }
                .buttonStyle(Pill()).disabled(!store.canWrite).accessibilityIdentifier("addEntry")
        }
    }

    @ViewBuilder private func entries(_ group: Group) -> some View {
        if tab == .expenses {
            HStack {
                Image(systemName: "magnifyingglass").foregroundStyle(Color.muted)
                TextField("Search expenses", text: $search).submitLabel(.search)
                    .autocorrectionDisabled().textInputAutocapitalization(.never)
                if !search.isEmpty {
                    Button("Clear search", systemImage: "xmark.circle.fill") { search = "" }
                        .labelStyle(.iconOnly).foregroundStyle(Color.muted).frame(width: 44, height: 44)
                }
            }.padding(.horizontal, 13).frame(minHeight: 44).background(Color.wash, in: RoundedRectangle(cornerRadius: 13))
        }
        if loading && rows.isEmpty {
            ProgressView().frame(maxWidth: .infinity)
        } else if rows.isEmpty {
            Text(!search.isEmpty ? "No expenses match your search." : tab == .expenses ? "No expenses yet." : "No payments yet.")
                .font(.callout).foregroundStyle(Color.muted).frame(maxWidth: .infinity).padding()
        } else {
            ForEach(sections, id: \.label) { section in
                let items = section.rows
                VStack(alignment: .leading, spacing: 9) {
                    Text(section.label).eyebrow()
                    LazyVStack(spacing: 0) {
                        ForEach(items) { entry in
                            if entry.id != items.first?.id { Divider() }
                            NavigationLink {
                                EntryDetail(store: store, reference: reference, group: group, buckets: buckets,
                                            id: entry.id, changed: afterChange)
                            } label: {
                                ExpenseRow(reference: reference, group: group, entry: entry)
                            }.buttonStyle(.plain).accessibilityIdentifier("entry-" + entry.id)
                        }
                    }.panel(0)
                }
            }
        }
        if let next {
            Button("Load more") { Task { await load(listOnly: true, cursor: next) } }
                .buttonStyle(Pill(filled: false)).disabled(loading)
        }
    }

    private struct Period {
        let label: String
        var rows: [Entry]
    }

    private var sections: [Period] {
        var result: [Period] = []
        for row in rows {
            let label = heading(row)
            if result.last?.label != label { result.append(Period(label: label, rows: [])) }
            result[result.count - 1].rows.append(row)
        }
        return result
    }

    private func heading(_ entry: Entry) -> String {
        if tab == .payments { return "Payment history" }
        let day = entry.draft.expenseDate
        let now = store.today(payment: true)
        if day > now { return "Upcoming" }
        guard let date = Day.local.date(from: day), let today = Day.local.date(from: now) else { return day }
        let cal = Calendar(identifier: .gregorian)
        if cal.isDate(date, equalTo: today, toGranularity: .weekOfYear) { return "This week" }
        if day.prefix(7) == now.prefix(7) { return "Earlier this month" }
        return date.formatted(.dateTime.month(.wide).year())
    }

    private func suggestions(_ group: Group) -> some View {
        VStack(alignment: .leading, spacing: 13) {
            Text("Suggested payments").font(.headline).accessibilityAddTraits(.isHeader)
            if buckets.allSatisfy({ $0.reimbursements.isEmpty }) {
                Text("No payments needed.").foregroundStyle(Color.muted)
            }
            ForEach(buckets) { bucket in
                ForEach(bucket.reimbursements) { transfer in
                    Divider()
                    let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                    layout {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("\(group.name(transfer.from)) \(group.viewer == transfer.from ? "owe" : "owes") \(group.viewer == transfer.to ? "you" : group.name(transfer.to))")
                                .font(.subheadline)
                            Text(reference.money(transfer.amount, bucket.id) + " · " + bucket.id)
                                .font(.headline).monospacedDigit()
                                .foregroundStyle(transfer.from == group.viewer ? Color.owe : .ink)
                        }
                        if !size.isAccessibilitySize { Spacer() }
                        Button("Record payment") { create(group, transfer: transfer, currency: bucket.id) }
                            .buttonStyle(Pill(filled: transfer.from == group.viewer))
                            .disabled(!store.canWrite)
                            .accessibilityHint("From \(group.name(transfer.from)) to \(group.name(transfer.to))")
                            .accessibilityIdentifier("pay-" + transfer.from)
                    }
                }
            }
        }.panel()
    }

    private func chart(_ group: Group) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Balances").font(.headline).accessibilityAddTraits(.isHeader)
            if buckets.isEmpty { Text("No expenses yet.").foregroundStyle(Color.muted) }
            ForEach(buckets) { bucket in
                BalanceChart(reference: reference, group: group, bucket: bucket)
            }
        }.panel()
    }
}

private struct BalanceChart: View {
    let reference: Reference
    let group: Group
    let bucket: Bucket
    @Environment(\.dynamicTypeSize) private var size

    // The chart's geometry uses ratios. Labels always use the server's decimal strings.
    private func fraction(_ net: Net) -> CGFloat {
        let largest = bucket.balances.values.compactMap { Double($0.total).map(abs) }.max() ?? 0
        guard largest > 0, let value = Double(net.amount) else { return 0 }
        return CGFloat(abs(value) / largest)
    }

    var body: some View {
        let people = group.people.filter { $0.deletedAt == nil || !bucket.net($0.id).zero }
        VStack(spacing: 8) {
            HStack {
                Text(bucket.id).eyebrow().frame(width: 88, alignment: .leading)
                if !size.isAccessibilitySize {
                    Text("Owes").frame(maxWidth: .infinity, alignment: .trailing)
                    Text("Gets back").frame(maxWidth: .infinity, alignment: .leading)
                } else { Spacer() }
            }.font(.caption).foregroundStyle(Color.muted)
            ForEach(people) { person in
                let net = bucket.net(person.id)
                let amount = net.zero ? "Settled up" : reference.money(net.amount, bucket.id, absolute: true)
                let meaning = net.zero ? "" : net.negative ? "Owes" : "Gets back"
                if size.isAccessibilitySize || amount.count > 11 {
                    VStack(alignment: .leading) {
                        Text(group.name(person.id))
                        Text(meaning + " " + amount).foregroundStyle(net.color)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    HStack(spacing: 0) {
                        Text(group.name(person.id)).frame(width: 92, alignment: .leading)
                        bar(net, amount, left: true)
                        Divider()
                        bar(net, amount, left: false)
                    }
                    .frame(minHeight: 30)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(group.name(person.id)), \(meaning) \(amount) \(bucket.id)")
                }
            }
        }.font(.subheadline)
    }

    private func bar(_ net: Net, _ amount: String, left: Bool) -> some View {
        let show = left == net.negative
        let edge: Alignment = left ? .trailing : .leading
        return Text(show ? amount : "").fontWeight(.medium).monospacedDigit().foregroundStyle(net.color)
            .lineLimit(1).minimumScaleFactor(0.7).padding(.horizontal, 7)
            .frame(maxWidth: .infinity, minHeight: 30, alignment: edge)
            .background {
                if show && !net.zero {
                    GeometryReader { proxy in
                        RoundedRectangle(cornerRadius: 5).fill(net.color.opacity(0.13))
                            .frame(width: proxy.size.width * fraction(net))
                            .frame(maxWidth: .infinity, alignment: edge)
                    }
                }
            }
    }
}

private struct ExpenseRow: View {
    let reference: Reference
    let group: Group
    let entry: Entry
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let draft = entry.draft
        let date = Day.local.date(from: draft.expenseDate)
        let figures = try? Ledger.evaluate(draft, group: group).figures
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .top, spacing: 10))
        layout {
            if let date, !size.isAccessibilitySize {
                VStack(spacing: 1) {
                    Text(Day.month.string(from: date).uppercased()).font(.caption2.weight(.medium)).foregroundStyle(Color.muted)
                    Text(date.formatted(.dateTime.day())).font(.title3.weight(.medium)).monospacedDigit()
                }.frame(minWidth: 33).accessibilityLabel(Day.label(draft.expenseDate))
            } else { Text(Day.label(draft.expenseDate)).font(.caption) }
            VStack(alignment: .leading, spacing: 4) {
                if !draft.vendor.isEmpty { Text(draft.vendor).font(.caption).foregroundStyle(Color.muted) }
                Text(draft.title).font(.body.weight(.medium)).lineLimit(2)
                if let paid = figures?.paid, let amount = paid.amount {
                    Text(paid.label + " " + reference.money(amount, draft.currency)).font(.subheadline).foregroundStyle(Color.muted)
                } else { Text(reference.money(draft.amount, draft.currency)) }
            }.frame(maxWidth: .infinity, alignment: .leading)
            if let figure = figures?.personal {
                VStack(alignment: size.isAccessibilitySize ? .leading : .trailing, spacing: 4) {
                    Text(figure.label).font(.caption).foregroundStyle(Color.muted)
                    if let amount = figure.amount {
                        Text(reference.money(amount, draft.currency)).font(.body.weight(.semibold)).monospacedDigit()
                            .foregroundStyle(figure.tone == "positive" ? Color.owed : figure.tone == "negative" ? .owe : .ink)
                    }
                }.layoutPriority(1)
            } else { Text("Split unavailable").font(.caption).foregroundStyle(Color.muted) }
        }
        .padding(.horizontal, 12).padding(.vertical, 15).contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
