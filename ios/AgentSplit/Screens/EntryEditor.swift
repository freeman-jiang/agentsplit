import SwiftUI

/// What the editor sheet does for its form: load the latest saved version, and
/// open an entry that an earlier attempt of a create saved.
struct EditorHost {
    /// True while the latest version loads; the form disables its reload button.
    let reloading: Bool
    let reload: () async -> Void
    let alreadySaved: (_ saved: Api.ExpenseDetail) -> Void
}

/// The sheet that adds or edits one entry, as the web's editor routes do. A
/// simple payment opens in the payment form and every other entry in the
/// expense form (isSimplePayment). The sheet owns the opened entry and the
/// group's people, and each version it opens takes the same path: an entry with
/// a rule this app does not know stays read-only, and an entry that names
/// someone the loaded people lack reads the group first. "Load the latest
/// version" opens a new form at the new revision (useOpenedEntry's key). A
/// create that an earlier attempt saved opens the saved expense, or leaves
/// after a payment (useEntryWrite).
struct EntryEditor: View {
    let start: EditorTarget
    let balances: [Api.CurrencyBalances]
    /// False while the group reads the balances again, and after that failed.
    let balancesRead: Bool
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var group: Api.Group
    @State private var opened: Api.ExpenseDetail?
    @State private var missing = false
    /// The version whose people are being read; one read at a time.
    @State private var reading: String?
    /// One "Load the latest version" at a time, so an older answer cannot replace a newer one.
    @State private var reloading = false
    @State private var notice: Notice?
    @State private var problem: String?

    private struct Notice {
        let text: String
        let leave: Bool
    }

    init(start: EditorTarget, group: Api.Group, balances: [Api.CurrencyBalances], balancesRead: Bool) {
        self.start = start
        self.balances = balances
        self.balancesRead = balancesRead
        _group = State(initialValue: group)
        if case .edit(let detail) = start { _opened = State(initialValue: detail) }
    }

    /// Whether the group's people include everyone the entry names. A person
    /// added after the group loaded must be read first, or the form drops their share.
    static func knowsEveryone(_ detail: Api.ExpenseDetail, in group: Api.Group) -> Bool {
        let ids = Set(group.participants.map(\.id))
        return (detail.expense.payers.map(\.participantId) + detail.expense.shares.map(\.participantId)).allSatisfy(ids.contains)
    }

    static func isSimplePayment(_ expense: Api.Expense) -> Bool {
        Ledger.must(Bridge.Calls.SimplePayment.self, .init(
            kind: expense.kind,
            payers: expense.payers.map { .init(participantId: $0.participantId) },
            shares: expense.shares.map { .init(participantId: $0.participantId) }))
    }

    /// What the sheet says when a create was saved by an earlier attempt, and whether it then leaves.
    /// A payment leaves, as the web returns to the list; an expense opens in its editor.
    static func alreadySaved(after start: EditorTarget) -> (text: String, leave: Bool) {
        let payment = if case .newPayment = start { true } else { false }
        return (Ledger.must(Bridge.Calls.AlreadySaved.self, .init(noun: payment ? .payment : .expense)), payment)
    }

    static func version(_ detail: Api.ExpenseDetail) -> String { "\(detail.expense.id):\(detail.expense.revision)" }

    var body: some View {
        form
            // Each opened version: the first, a reloaded one, or one an earlier attempt saved.
            .task(id: opened.map(Self.version)) { await readPeopleIfNeeded() }
            .alert(notice?.text ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } }), presenting: notice) { shown in
                // The alert hands over its notice: closing it clears `notice` before this runs.
                Button("OK") { if shown.leave { dismiss() } }
            }
            .alert(problem ?? "", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
                Button("OK") { problem = nil }
            }
    }

    @ViewBuilder private var form: some View {
        let host = EditorHost(reloading: reloading, reload: reload, alreadySaved: alreadySaved)
        if let opened {
            let key = Self.version(opened)
            if !Supported.edits(opened.expense) {
                notEditable("This entry uses a rule that this version of the app does not know. Update the app to edit it.")
            } else if missing {
                notEditable("This entry names someone the app could not load.", retry: true)
            } else if !Self.knowsEveryone(opened, in: group) {
                ProgressView("Loading…")
            } else if Self.isSimplePayment(opened.expense) {
                PaymentEditor(group: group, balances: balances, balancesRead: balancesRead, detail: opened, transfer: nil, currency: nil, host: host).id(key)
            } else {
                ExpenseEditor(group: group, detail: opened, host: host).id(key)
            }
        } else {
            switch start {
            case .newPayment(let transfer, let currency):
                PaymentEditor(group: group, balances: balances, balancesRead: balancesRead, detail: nil, transfer: transfer, currency: currency, host: host)
            case .newExpense, .edit:
                ExpenseEditor(group: group, detail: nil, host: host)
            }
        }
    }

    private func notEditable(_ message: String, retry: Bool = false) -> some View {
        NavigationStack {
            VStack(spacing: 14) {
                Problem(message: message)
                if retry { Button("Try again") { Task { await readPeopleIfNeeded() } }.buttonStyle(Pill(filled: false)) }
            }
            .padding()
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }

    /// Opens a version of the entry; the task above checks its people.
    private func open(_ detail: Api.ExpenseDetail) {
        missing = false
        opened = detail
    }

    /// Reads the group when the opened version names someone its people lack. Only
    /// the read for the version still open publishes its result.
    private func readPeopleIfNeeded() async {
        guard let opened else { return }
        if Self.knowsEveryone(opened, in: group) {
            missing = false
            return
        }
        let version = Self.version(opened)
        guard reading != version else { return }
        reading = version
        defer { if reading == version { reading = nil } }
        do {
            let current = try await app.client.call(Api.Rpc.GroupsGet.self, .init(groupId: group.id))
            guard let now = self.opened, Self.version(now) == version else { return }
            group = current
            missing = !Self.knowsEveryone(now, in: current)
        } catch {
            guard let now = self.opened, Self.version(now) == version, !Self.knowsEveryone(now, in: group) else { return }
            missing = true
            problem = error.localizedDescription
        }
    }

    /// Reads the saved entry and the group's people again, then opens a new form at the latest revision.
    private func reload() async {
        guard !reloading, let id = opened?.expense.id else { return }
        reloading = true
        defer { reloading = false }
        do {
            // Refresh the screens under the sheet in the same batch, so Cancel shows the latest version.
            app.changed()
            async let latest = app.client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: group.id, expenseId: id))
            async let current = app.client.call(Api.Rpc.GroupsGet.self, .init(groupId: group.id))
            let (detail, people) = try await (latest, current)
            group = people
            open(detail)
        } catch {
            problem = error.localizedDescription
        }
    }

    private func alreadySaved(_ saved: Api.ExpenseDetail) {
        app.changed()
        let next = Self.alreadySaved(after: start)
        notice = Notice(text: next.text, leave: next.leave)
        if !next.leave { open(saved) }
    }
}
