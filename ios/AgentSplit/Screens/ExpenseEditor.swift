import SwiftUI

/// Adds or edits an expense with the web form's own state and rules
/// (src/client/components/expense-form-state.ts, through the bridge): the same
/// edits, checks, split preview and RPC payload. SwiftUI only draws it.
struct ExpenseEditor: View {
    let group: Api.Group
    /// The saved entry this form edits, or nil for a new one. The sheet opens a new form for another revision.
    let opened: Api.ExpenseDetail?
    let host: EditorHost
    let choice: ((Bridge.FormState?) -> ExpenseGroupChoice)?
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var state: Bridge.FormState
    @State private var write: EntryWrite
    @State private var submitted = false
    @State private var confirmDelete = false
    @State private var choosingReceipt = false
    @State private var problem: String?
    @State private var labels: Bridge.Calls.Labels.Output?

    init(group: Api.Group, detail: Api.ExpenseDetail?, host: EditorHost, expenseId: String? = nil,
         details: ExpenseDetails? = nil, choice: ((Bridge.FormState?) -> ExpenseGroupChoice)? = nil) {
        self.choice = choice
        self.group = group
        self.opened = detail
        self.host = host
        if let detail {
            _state = State(initialValue: Self.state(from: detail, people: group.participants))
            _write = State(initialValue: EntryWrite(groupId: group.id, entry: .edit(expenseId: detail.expense.id, revision: detail.expense.revision)))
        } else {
            var initial = Ledger.must(Bridge.Calls.NewExpense.self, .init(groupId: group.id, people: group.participants, viewer: group.participantId, defaultCurrency: group.defaultCurrency))
            details?.apply(to: &initial)
            _state = State(initialValue: initial)
            _write = State(initialValue: EntryWrite(groupId: group.id, entry: .create(expenseId: expenseId ?? newRecordID())))
        }
    }

    /// The people the form offers: everyone now, and deleted people the entry already names.
    private var people: [Api.Participant] {
        let named = opened.map { ($0.expense.payers.map(\.participantId) + $0.expense.shares.map(\.participantId)) } ?? []
        let ids = Set(Ledger.must(Bridge.Calls.Selectable.self, .init(people: group.participants, keep: named)))
        return group.participants.filter { ids.contains($0.id) }
    }

    private var documents: [Bridge.FormDocument] { state.documents }

    /// While a save, a delete, a receipt upload or a reload of the entry runs, the editor takes no input and stays open:
    /// a change or a second action would race the one that runs, and its outcome needs this screen.
    private var locked: Bool { write.busy || host.reloading }

    var body: some View {
        let people = people
        let result = Ledger.must(Bridge.Calls.Evaluate.self, .init(state: state, people: people, viewer: group.participantId, documents: documents, separator: Words.separator))
        let noun = result.income ? "income" : "expense"
        NavigationStack {
            Form {
                if let choice {
                    // A receipt belongs to the group it was uploaded to, so the web locks the group then too.
                    choice(state).disabled(write.unconfirmed || !documents.isEmpty)
                    if !documents.isEmpty {
                        Text("Remove the receipts to choose another group.").font(.sans(.footnote)).foregroundStyle(Color.muted)
                    }
                    if people.count == 1, let person = people.first {
                        Text("\(person.label) is the only person in this group. Add others in group settings to split the cost.")
                            .font(.sans(.footnote)).foregroundStyle(Color.muted)
                    }
                }
                if let opened { Section { EntryAttribution(attribution: opened.attribution, createdAt: opened.expense.createdAt) } }
                details(result, people: people)
                split(result, people: people)
                more(result)
                receipts
                Section {
                    WriteFailure(failure: write.failure, reload: opened == nil ? nil : { Task { await host.reload() } })
                        .disabled(host.reloading)
                    if submitted && !result.issues.isEmpty && write.failure == nil {
                        Problem(message: "Fix the fields marked above, then save again.")
                    }
                    if let figures = result.figures {
                        VStack(alignment: .leading, spacing: 3) {
                            // The row's figure for the viewer, such as "you lent" over "$6.50" (expenseRowFigures).
                            Text(figures.personal.label).font(.sans(.caption)).foregroundStyle(Color.muted)
                            if let amount = figures.personal.amount { Text(Words.money(amount, state.currency)).figure(.lead) }
                            Text("Changes go to the group’s log.").font(.sans(.caption)).foregroundStyle(Color.muted)
                        }.accessibilityIdentifier("summary")
                    }
                    if opened != nil {
                        Button("Delete \(noun)", systemImage: "trash", role: .destructive) { confirmDelete = true }
                            .accessibilityIdentifier("deleteEntry")
                    }
                }
            }
            .disabled(locked)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("\(opened == nil ? "Add" : "Edit") \(noun)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(locked) }
                ConfirmItem {
                    // Text that is wrong as typed is marked on its field; the save waits until it is fixed.
                    Button(opened == nil ? "Add" : "Save") { Task { await submit(result, people: people) } }
                        .disabled(locked || result.issues.contains(where: \.live)).accessibilityIdentifier("saveEntry")
                }
            }
            .confirmationDialog("Delete this expense?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete", role: .destructive) { Task { await remove() } }
            } message: {
                Text("It is removed from the list and the balances. The group’s log keeps its history.")
            }
            .alert(problem ?? "", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
                Button("OK") { problem = nil }
            }
            .fileImporter(isPresented: $choosingReceipt, allowedContentTypes: [.pdf]) { choice in Task { await attach(choice) } }
            .task { labels = Ledger.must(Bridge.Calls.Labels.self, Api.NoPayload()) }
        }
        .interactiveDismissDisabled(locked)
        .haptic(.choice, trigger: state.payerMode)
        .haptic(.choice, trigger: state.selected)
    }

    // MARK: Sections

    private func details(_ result: Bridge.Calls.Evaluate.Output, people: [Api.Participant]) -> some View {
        Section {
            field("title", result) {
                TextField("Description", text: binding(\.title) { .init(title: $0) }, prompt: Text(result.income ? "Income title" : "Expense title"))
                    .accessibilityIdentifier("title")
            }
            field("amount", result) {
                HStack {
                    TextField("Amount", text: Binding(get: { state.amount }, set: { apply(.amount(.init(amount: $0))) }).decimalEntry, prompt: Text(result.keypads.amount == .numeric ? "0" : Words.entry("0.00")))
                        .keypad(result.keypads.amount).figure(.field)
                        .accessibilityIdentifier("amount")
                    SignToggle(label: "Amount sign", negative: result.income) { apply(.negate(.init(field: .amount))) }
                        .accessibilityIdentifier("sign-amount")
                    CurrencyChoice(currencies: app.reference.currencies, code: Binding(get: { state.currency }, set: { apply(.currency(.init(currency: $0))) }))
                }
            }
            field("expenseDate", result) {
                DatePicker(result.income ? "Income date" : "Expense date", selection: binding(\.expenseDate) { .init(expenseDate: $0) }.calendarDay, displayedComponents: .date)
                    .environment(\.timeZone, TimeZone(identifier: "UTC") ?? .current).accessibilityIdentifier("date")
            }
            field("vendor", result) {
                TextField("Vendor (optional)", text: binding(\.vendor) { .init(vendor: $0) }, prompt: Text("Vendor (optional)"))
                    .accessibilityIdentifier("vendor")
            }
            payers(result, people: people)
        }
    }

    @ViewBuilder private func payers(_ result: Bridge.Calls.Evaluate.Output, people: [Api.Participant]) -> some View {
        let title = result.income ? "Received by" : "Paid by"
        if state.payerMode == .one {
            Picker(title, selection: binding(\.payer) { .init(payer: $0) }) {
                Text("Choose a person").tag("")
                ForEach(people) { person in Text(person.label).tag(person.id) }
            }.accessibilityIdentifier("payer")
        } else {
            Text(title).font(.sans(.subheadline, .medium))
            ForEach(people) { person in
                VStack(alignment: .trailing, spacing: 3) {
                    HStack {
                        Text(person.label)
                        Spacer()
                        if result.signs.payers[person.id] == true {
                            SignToggle(label: "Payment sign for \(person.name)", negative: (state.payerAmounts[person.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("-")) {
                                apply(.negate(.init(field: .payers, participantId: person.id)))
                            }.accessibilityIdentifier("sign-payer-" + person.id)
                        }
                        TextField("0", text: Binding(get: { state.payerAmounts[person.id] ?? "" }, set: {
                            apply(.payerAmount(.init(participantId: person.id, amount: $0)))
                        }).decimalEntry)
                        .keypad(result.keypads.payers).figure().multilineTextAlignment(.trailing).frame(maxWidth: 110)
                        .accessibilityLabel("\(person.name) paid").accessibilityIdentifier("payer-" + person.id)
                    }
                    rowError("payers", person.id, result)
                }
            }
            if let remainder = result.remainder { Text(remainder).font(.sans(.caption)).figure().foregroundStyle(Color.muted).accessibilityIdentifier("payerRemainder") }
        }
        if submitted, let message = result.issues.first(where: { $0.field == "payers" && $0.row == nil })?.message { Problem(message: message) }
        Button(state.payerMode == .one ? "Several people paid" : "One person paid") {
            apply(.payerMode(.init(payerMode: state.payerMode == .one ? .several : .one)))
        }.accessibilityIdentifier("payerMode")
    }

    private func split(_ result: Bridge.Calls.Evaluate.Output, people: [Api.Participant]) -> some View {
        let all = people.allSatisfy { state.selected[$0.id] == true }
        return Section {
            Picker("Split mode", selection: Binding(get: { state.splitMode }, set: { apply(.splitMode(.init(splitMode: $0))) })) {
                ForEach(app.reference.splitModes.filter(Supported.rules.splitModes.contains), id: \.self) { mode in
                    Text(labels?.splitModes[mode.rawValue] ?? mode.rawValue).tag(mode)
                }
            }.accessibilityIdentifier("splitMode")
            ForEach(people) { person in share(person, result) }
            if submitted, let message = result.issues.first(where: { $0.field == "shares" && $0.row == nil })?.message { Problem(message: message) }
        } header: {
            HStack {
                Text(result.income ? "Received for" : "Paid for")
                Spacer()
                Button(all ? "Select none" : "Select all") { apply(.selectAll(.init(selected: !all))) }
                    .font(.sans(.caption, .semibold)).textCase(nil).accessibilityIdentifier("selectAll")
            }
        }
    }

    private func share(_ person: Api.Participant, _ result: Bridge.Calls.Evaluate.Output) -> some View {
        let selected = state.selected[person.id] == true
        let unit: String? = switch state.splitMode {
        case .shares: "share(s)"
        case .percentage: "%"
        case .amount: app.reference.currencies.first { $0.code == state.currency }?.symbol ?? state.currency.rawValue
        default: nil
        }
        let input = state.splitMode == .amount ? result.amounts[person.id] : nil
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 10) {
                Button {
                    apply(.select(.init(participantId: person.id, selected: !selected)))
                } label: {
                    Label(person.label, systemImage: selected ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(selected ? Color.ink : Color.muted)
                }
                .buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : []).accessibilityIdentifier("share-" + person.id)
                Spacer()
                if selected, state.kind != .payment, let amount = result.preview?[person.id] {
                    Text(Words.money(amount, state.currency)).font(.sans(.subheadline)).figure().foregroundStyle(Color.muted)
                        .accessibilityIdentifier("preview-" + person.id)
                }
                if let unit {
                    if selected, result.signs.shares[person.id] == true {
                        SignToggle(label: "Share sign for \(person.name)", negative: (input?.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("-")) {
                            apply(.negate(.init(field: .shares, participantId: person.id)))
                        }.accessibilityIdentifier("sign-weight-" + person.id)
                    }
                    TextField(Words.entry(input?.placeholder ?? ""), text: Binding(get: { selected ? (input?.value ?? state.weights[person.id] ?? "") : "" }, set: {
                        apply(.weight(.init(participantId: person.id, weight: $0)))
                    }).decimalEntry)
                    .keypad(result.keypads.shares).figure().multilineTextAlignment(.trailing).frame(width: 74)
                    .disabled(!selected)
                    .accessibilityLabel("\(person.name) \(state.splitMode.rawValue)").accessibilityIdentifier("weight-" + person.id)
                    Text(unit).font(.sans(.caption)).foregroundStyle(Color.muted).frame(width: 52, alignment: .leading)
                }
            }
            rowError("shares", person.id, result)
        }
    }

    private func more(_ result: Bridge.Calls.Evaluate.Output) -> some View {
        Section("Notes and more") {
            TextField("Notes", text: binding(\.notes) { .init(notes: $0) }, axis: .vertical).lineLimit(2...6).accessibilityIdentifier("notes")
            let reference = app.reference
            Picker("Category", selection: binding(\.categoryId) { .init(categoryId: $0) }) {
                ForEach(Array(Set(reference.categories.map(\.grouping))).sorted(), id: \.self) { grouping in
                    Section(grouping) {
                        ForEach(reference.categories.filter { $0.grouping == grouping }, id: \.id) { category in Text(category.name).tag(category.id) }
                    }
                }
            }.accessibilityIdentifier("category")
            Picker("Repeat", selection: binding(\.recurrence) { .init(recurrence: $0) }) {
                ForEach(reference.recurrence.filter(Supported.rules.recurrences.contains), id: \.self) { rule in Text(labels?.recurrences[rule.rawValue] ?? rule.rawValue).tag(rule) }
            }.accessibilityIdentifier("recurrence")
            if let next = opened?.nextOccurrence { Text("The next copy is added on \(next). Choose None to stop.").font(.sans(.caption)).foregroundStyle(Color.muted) }
            if !result.income {
                Toggle("This is a payment", isOn: Binding(get: { state.kind == .payment }, set: { apply(.fields(.init(fields: .init(kind: $0 ? .payment : .expense)))) }))
            }
            Toggle("Save this split as the default", isOn: binding(\.saveDefault) { .init(saveDefault: $0) }).accessibilityIdentifier("saveDefault")
        }
    }

    /// The draft's receipts. The server refuses to save a receipt that was deleted for good, so its tile can be removed too.
    private var receipts: some View {
        Section("Receipts") {
            if !documents.isEmpty {
                ScrollView(.horizontal) {
                    HStack(alignment: .top, spacing: 10) {
                        ForEach(documents) { document in
                            VStack(spacing: 0) {
                                Receipt(document: document.shown(groupId: group.id))
                                Button("Remove", role: .destructive) { setReceipts(documents.filter { $0.id != document.id }) }
                                    .buttonStyle(.borderless).frame(minHeight: 44)
                                    .accessibilityLabel("Remove receipt").accessibilityIdentifier("removeReceipt-" + document.id)
                            }
                        }
                    }
                }
            }
            Button { choosingReceipt = true } label: {
                if write.upload == .running {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Uploading…")
                    }
                } else {
                    Label("Attach PDF", systemImage: "paperclip")
                }
            }.accessibilityIdentifier("attachReceipt")
            if case .failed(let message) = write.upload { Problem(message: message) }
        }
    }

    // MARK: Helpers

    private func field<Content: View>(_ name: String, _ result: Bridge.Calls.Evaluate.Output, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            content()
            // A field's text that is wrong as typed shows at once; anything else after a save.
            if let issue = result.issues.first(where: { $0.field == name && $0.row == nil }), submitted || issue.live {
                Text(issue.message).font(.sans(.caption)).foregroundStyle(Color.owe).accessibilityIdentifier("error-" + name)
            }
        }
    }

    @ViewBuilder private func rowError(_ list: String, _ id: String, _ result: Bridge.Calls.Evaluate.Output) -> some View {
        if let issue = result.issues.first(where: { $0.row?.list.rawValue == list && $0.row?.participantId == id }), submitted || issue.live {
            Text(issue.message).font(.sans(.caption)).foregroundStyle(Color.owe).accessibilityIdentifier("error-\(list)-\(id)")
        }
    }

    /// A field of the form state, written as a `fields` edit, as the web form's `set`.
    private func binding<V>(_ key: KeyPath<Bridge.FormState, V>, _ edit: @escaping (V) -> Bridge.FormEdit.Fields.Fields) -> Binding<V> {
        Binding(get: { state[keyPath: key] }, set: { apply(.fields(.init(fields: edit($0)))) })
    }

    private func apply(_ edit: Bridge.FormEdit) {
        state = Ledger.must(Bridge.Calls.Edit.self, .init(state: state, people: people, edit: edit))
    }

    private func setReceipts(_ documents: [Bridge.FormDocument]) { apply(.fields(.init(fields: .init(documents: documents)))) }

    private func attach(_ choice: Result<URL, any Error>) async {
        guard let document = await write.attach(choice, attached: documents.count, client: app.client) else { return }
        setReceipts(documents + [document])
    }

    private func submit(_ result: Bridge.Calls.Evaluate.Output, people: [Api.Participant]) async {
        // A receipt upload can start between the tap on Save and this task, and the draft then lacks the receipt.
        guard !locked else { return }
        submitted = true
        write.clearFailure()
        guard result.issues.isEmpty, let input = result.input else { return app.feel(.failure) }
        let outcome = await write.submit(input, client: app.client)
        app.feel(.of(outcome, failure: write.failure))
        switch outcome {
        case nil:
            break
        case .alreadySaved(let saved):
            app.recentGroup = group.id
            host.alreadySaved(saved)
        case .saved:
            app.recentGroup = group.id
            if state.saveDefault {
                _ = Ledger.must(Bridge.Calls.SaveDefaults.self, .init(groupId: group.id, state: state, people: people))
            }
            app.changed()
            dismiss()
        }
    }

    private func remove() async {
        do {
            try await write.remove(client: app.client)
            app.feel(.success)
            app.changed()
            dismiss()
        } catch {
            app.feel(.of(error: error))
            problem = error.localizedDescription
        }
    }

    private static func state(from detail: Api.ExpenseDetail, people: [Api.Participant]) -> Bridge.FormState {
        let expense = detail.expense
        return Ledger.must(Bridge.Calls.FromExpense.self, .init(
            expense: .init(kind: expense.kind, title: expense.title, vendor: expense.vendor, notes: expense.notes, categoryId: expense.categoryId,
                           expenseDate: expense.expenseDate, currency: expense.currency, amount: expense.amount, splitMode: expense.splitMode,
                           payers: expense.payers, shares: expense.shares.map { .init(participantId: $0.participantId, weight: $0.weight) },
                           recurrence: expense.recurrence),
            people: people, documents: detail.documents.map(\.form)))
    }
}
