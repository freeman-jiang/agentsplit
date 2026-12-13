import SwiftUI

/// Adds or edits an expense with the web form's own state and rules
/// (src/client/components/expense-form-state.ts, through the bridge): the same
/// edits, checks, split preview and RPC payload. SwiftUI only draws it.
struct ExpenseEditor: View {
    let group: Api.Group
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var opened: Api.ExpenseDetail?
    @State private var state: Bridge.FormState
    @State private var write: EntryWrite
    @State private var submitted = false
    @State private var confirmDelete = false
    @State private var problem: String?
    @State private var labels: Bridge.Calls.Labels.Output?

    init(group: Api.Group, detail: Api.ExpenseDetail?) {
        self.group = group
        _opened = State(initialValue: detail)
        if let detail {
            _state = State(initialValue: Self.state(from: detail, people: group.participants))
            _write = State(initialValue: EntryWrite(groupId: group.id, entry: .edit(expenseId: detail.expense.id, revision: detail.expense.revision)))
        } else {
            _state = State(initialValue: Ledger.must(Bridge.Calls.NewExpense.self, .init(groupId: group.id, people: group.participants, viewer: group.participantId, defaultCurrency: group.defaultCurrency)))
            _write = State(initialValue: EntryWrite(groupId: group.id, entry: .create(expenseId: newRecordID())))
        }
    }

    /// The people the form offers: everyone now, and deleted people the entry already names.
    private var people: [Api.Participant] {
        let named = opened.map { ($0.expense.payers.map(\.participantId) + $0.expense.shares.map(\.participantId)) } ?? []
        let ids = Set(Ledger.must(Bridge.Calls.Selectable.self, .init(people: group.participants, keep: named)))
        return group.participants.filter { ids.contains($0.id) }
    }

    private var documents: [Bridge.FormDocument] { state.documents }

    var body: some View {
        let people = people
        let result = Ledger.must(Bridge.Calls.Evaluate.self, .init(state: state, people: people, viewer: group.participantId, documents: documents))
        let noun = result.income ? "income" : "expense"
        NavigationStack {
            Form {
                if let opened { Section { EntryAttribution(attribution: opened.attribution, createdAt: opened.expense.createdAt) } }
                details(result, people: people)
                split(result, people: people)
                more(result)
                Section {
                    WriteFailure(failure: write.failure, reload: opened == nil ? nil : { Task { await reload() } })
                    if submitted && !result.issues.isEmpty && write.failure == nil {
                        Problem(message: "Fix the fields marked above, then save again.")
                    }
                    if let figures = result.figures {
                        VStack(alignment: .leading, spacing: 3) {
                            // The row's figure for the viewer, such as "you lent" over "$6.50" (expenseRowFigures).
                            Text(figures.personal.label).font(.caption).foregroundStyle(Color.muted)
                            if let amount = figures.personal.amount { Text(Words.money(amount, state.currency)).font(.headline).monospacedDigit() }
                            Text("Changes go to the group’s log.").font(.caption).foregroundStyle(Color.muted)
                        }.accessibilityIdentifier("summary")
                    }
                    if opened != nil {
                        Button("Delete \(noun)", systemImage: "trash", role: .destructive) { confirmDelete = true }
                            .accessibilityIdentifier("deleteEntry")
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("\(opened == nil ? "Add" : "Edit") \(noun)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(opened == nil ? "Add" : "Save") { Task { await submit(result, people: people) } }
                        .disabled(write.busy).accessibilityIdentifier("saveEntry")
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
            .task {
                labels = Ledger.must(Bridge.Calls.Labels.self, Api.NoPayload())
                _ = try? await app.loadReference()
            }
        }
        .interactiveDismissDisabled(write.busy)
    }

    // MARK: Sections

    private func details(_ result: Bridge.Calls.Evaluate.Output, people: [Api.Participant]) -> some View {
        Section(result.income ? "Income details" : "Expense details") {
            field("title", result) {
                TextField("Description", text: binding(\.title) { .init(title: $0) }, prompt: Text("Monday evening restaurant"))
                    .accessibilityIdentifier("title")
            }
            field("amount", result) {
                HStack {
                    TextField("Amount", text: Binding(get: { state.amount }, set: { apply(.amount(.init(amount: $0))) }).decimalInput, prompt: Text("0.00"))
                        .keyboardType(.numbersAndPunctuation).font(.title3.weight(.semibold)).monospacedDigit()
                        .accessibilityIdentifier("amount")
                    if let reference = app.reference {
                        CurrencyChoice(currencies: reference.currencies, code: Binding(get: { state.currency }, set: { apply(.currency(.init(currency: $0))) }))
                    }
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
            Text(title).font(.subheadline.weight(.medium))
            ForEach(people) { person in
                VStack(alignment: .trailing, spacing: 3) {
                    HStack {
                        Text(person.label)
                        Spacer()
                        TextField("0", text: Binding(get: { state.payerAmounts[person.id] ?? "" }, set: {
                            apply(.payerAmount(.init(participantId: person.id, amount: $0)))
                        }).decimalInput)
                        .keyboardType(.numbersAndPunctuation).multilineTextAlignment(.trailing).frame(maxWidth: 110)
                        .accessibilityLabel("\(person.name) paid").accessibilityIdentifier("payer-" + person.id)
                    }
                    rowError("payers", person.id, result)
                }
            }
            if let remainder = result.remainder { Text(remainder).font(.caption).foregroundStyle(Color.muted).accessibilityIdentifier("payerRemainder") }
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
                ForEach(app.reference?.splitModes ?? [state.splitMode], id: \.self) { mode in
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
                    .font(.caption.weight(.semibold)).textCase(nil).accessibilityIdentifier("selectAll")
            }
        }
    }

    private func share(_ person: Api.Participant, _ result: Bridge.Calls.Evaluate.Output) -> some View {
        let selected = state.selected[person.id] == true
        let unit: String? = switch state.splitMode {
        case .shares: "share(s)"
        case .percentage: "%"
        case .amount: app.reference?.currencies.first { $0.code == state.currency }?.symbol ?? state.currency.rawValue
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
                    Text(Words.money(amount, state.currency)).font(.subheadline).monospacedDigit().foregroundStyle(Color.muted)
                        .accessibilityIdentifier("preview-" + person.id)
                }
                if let unit {
                    TextField(input?.placeholder ?? "", text: Binding(get: { selected ? (input?.value ?? state.weights[person.id] ?? "") : "" }, set: {
                        apply(.weight(.init(participantId: person.id, weight: $0)))
                    }).decimalInput)
                    .keyboardType(.numbersAndPunctuation).multilineTextAlignment(.trailing).frame(width: 74)
                    .disabled(!selected)
                    .accessibilityLabel("\(person.name) \(state.splitMode.rawValue)").accessibilityIdentifier("weight-" + person.id)
                    Text(unit).font(.caption).foregroundStyle(Color.muted).frame(width: 52, alignment: .leading)
                }
            }
            rowError("shares", person.id, result)
        }
    }

    private func more(_ result: Bridge.Calls.Evaluate.Output) -> some View {
        Section("Notes and more") {
            TextField("Notes", text: binding(\.notes) { .init(notes: $0) }, axis: .vertical).lineLimit(2...6).accessibilityIdentifier("notes")
            if let reference = app.reference {
                Picker("Category", selection: binding(\.categoryId) { .init(categoryId: $0) }) {
                    ForEach(Array(Set(reference.categories.map(\.grouping))).sorted(), id: \.self) { grouping in
                        Section(grouping) {
                            ForEach(reference.categories.filter { $0.grouping == grouping }, id: \.id) { category in Text(category.name).tag(category.id) }
                        }
                    }
                }.accessibilityIdentifier("category")
                Picker("Repeat", selection: binding(\.recurrence) { .init(recurrence: $0) }) {
                    ForEach(reference.recurrence, id: \.self) { rule in Text(labels?.recurrences[rule.rawValue] ?? rule.rawValue).tag(rule) }
                }.accessibilityIdentifier("recurrence")
            }
            if let next = opened?.nextOccurrence { Text("The next copy is added on \(next). Choose None to stop.").font(.caption).foregroundStyle(Color.muted) }
            if !result.income {
                Toggle("This is a payment", isOn: Binding(get: { state.kind == .payment }, set: { apply(.fields(.init(fields: .init(kind: $0 ? .payment : .expense)))) }))
            }
            Toggle("Save this split as the default", isOn: binding(\.saveDefault) { .init(saveDefault: $0) }).accessibilityIdentifier("saveDefault")
            if !state.documents.isEmpty {
                Label("\(state.documents.filter { $0.deleted == nil }.count) receipt(s) stay attached", systemImage: "paperclip").font(.caption).foregroundStyle(Color.muted)
            }
        }
    }

    // MARK: Helpers

    private func field<Content: View>(_ name: String, _ result: Bridge.Calls.Evaluate.Output, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            content()
            if submitted, let message = result.issues.first(where: { $0.field == name && $0.row == nil })?.message {
                Text(message).font(.caption).foregroundStyle(Color.owe).accessibilityIdentifier("error-" + name)
            }
        }
    }

    @ViewBuilder private func rowError(_ list: String, _ id: String, _ result: Bridge.Calls.Evaluate.Output) -> some View {
        if submitted, let message = result.issues.first(where: { $0.row?.list.rawValue == list && $0.row?.participantId == id })?.message {
            Text(message).font(.caption).foregroundStyle(Color.owe)
        }
    }

    /// A field of the form state, written as a `fields` edit, as the web form's `set`.
    private func binding<V>(_ key: KeyPath<Bridge.FormState, V>, _ edit: @escaping (V) -> Bridge.FormEdit.Fields.Fields) -> Binding<V> {
        Binding(get: { state[keyPath: key] }, set: { apply(.fields(.init(fields: edit($0)))) })
    }

    private func apply(_ edit: Bridge.FormEdit) {
        state = Ledger.must(Bridge.Calls.Edit.self, .init(state: state, people: people, edit: edit))
    }

    private func submit(_ result: Bridge.Calls.Evaluate.Output, people: [Api.Participant]) async {
        submitted = true
        write.clearFailure()
        guard result.issues.isEmpty, let input = result.input else { return }
        guard let outcome = await write.submit(input, client: app.client) else { return }
        if outcome == .saved && state.saveDefault {
            _ = Ledger.must(Bridge.Calls.SaveDefaults.self, .init(groupId: group.id, state: state, people: people))
        }
        app.changed()
        dismiss()
    }

    private func remove() async {
        do {
            try await write.remove(client: app.client)
            app.changed()
            dismiss()
        } catch {
            problem = error.localizedDescription
        }
    }

    /// Opens the latest saved version after a conflict (useOpenedEntry's reload).
    private func reload() async {
        guard let id = opened?.expense.id else { return }
        do {
            let latest = try await app.client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: group.id, expenseId: id))
            opened = latest
            state = Self.state(from: latest, people: group.participants)
            write.reopened(at: latest.expense.revision)
            submitted = false
        } catch {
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
