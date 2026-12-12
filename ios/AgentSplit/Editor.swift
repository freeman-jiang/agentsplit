import SwiftUI

extension Binding where Value == String {
    // The server accepts a period only. Do not reinterpret pasted thousands separators.
    var decimalInput: Binding<String> {
        let separator = Locale.current.decimalSeparator ?? "."
        return Binding(get: { wrappedValue.replacingOccurrences(of: ".", with: separator) }, set: { text in
            var value = text.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: separator, with: ".")
            if value.hasPrefix(".") { value = "0" + value }
            wrappedValue = value
        })
    }
}

struct Editor: View {
    let store: any Store
    let reference: Reference
    let group: Group
    let buckets: [Bucket]
    @State private var entry: Entry
    let saved: () -> Void
    @State private var draft: Draft
    @State private var splitEditor: SelectionMode?
    @State private var busy = false
    @State private var failure: String?
    @State private var checkSaved = false
    @State private var newer: Entry?
    @State private var discard = false
    @State private var advanced = false
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss
    private enum Field { case amount, title, vendor, notes }

    init(store: any Store, reference: Reference, group: Group, buckets: [Bucket], entry: Entry, saved: @escaping () -> Void) {
        self.store = store
        self.reference = reference
        self.group = group
        self.buckets = buckets
        _entry = State(initialValue: entry)
        self.saved = saved
        _draft = State(initialValue: entry.draft)
        _advanced = State(initialValue: !entry.draft.vendor.isEmpty || !entry.draft.notes.isEmpty)
    }

    private var heading: String {
        if entry.revision != nil { return draft.payment ? "Edit payment" : "Edit expense" }
        return draft.payment ? "Record payment" : "Add expense"
    }

    private var dirty: Bool { entry.draft != draft }
    private var people: [Person] {
        let keep = entry.draft.selected.union(entry.draft.payerAmounts.keys).union([entry.draft.payer])
        return group.people.filter { person in
            person.deletedAt == nil || keep.contains(person.id) ||
            (draft.payment && buckets.contains { !$0.net(person.id).zero })
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    amount
                    if draft.payment {
                        payment
                    } else {
                        TextField("Description", text: $draft.title, prompt: Text("What was it for?"))
                            .focused($focus, equals: .title).textInputAutocapitalization(.sentences)
                            .font(.title3.weight(.medium)).submitLabel(.done)
                            .accessibilityLabel("Description").accessibilityIdentifier("description")
                            .fieldRow().panel(0)
                        participants
                    }
                    details
                    if checkSaved {
                        Text("Check the saved version before you try again. Your draft is still here.")
                            .font(.callout).foregroundStyle(Color.muted)
                    }
                }.padding(18)
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(heading).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        if dirty { discard = true } else { dismiss() }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if busy { ProgressView() }
                    else {
                        Button(checkSaved ? "Check" : "Save") { Task { await submit() } }
                            .fontWeight(.semibold).accessibilityIdentifier("saveEntry")
                            .disabled(!checkSaved && (draft.amount.isEmpty || draft.title.isEmpty))
                    }
                }
                ToolbarItemGroup(placement: .keyboard) {
                    if focus == .amount && !draft.payment {
                        Button(draft.amount.hasPrefix("-") ? "Expense" : "Income") {
                            if draft.amount.hasPrefix("-") { draft.amount.removeFirst() }
                            else { draft.amount = "-" + draft.amount }
                        }
                    }
                    Spacer()
                    if focus == .amount && !draft.payment {
                        Button("Next") { focus = .title }
                    } else { Button("Done") { focus = nil } }
                }
            }
            .disabled(busy)
            .interactiveDismissDisabled(dirty || busy)
            .confirmationDialog("Discard changes?", isPresented: $discard, titleVisibility: .visible) {
                Button("Discard", role: .destructive) { dismiss() }
            }
            .sheet(item: $splitEditor) { mode in
                SplitEditor(reference: reference, group: group, people: people, mode: mode, draft: draft) { draft = $0 }
            }
            .onChange(of: draft) { _, _ in if !checkSaved { failure = nil } }
            .onAppear {
                if entry.revision == nil && draft.amount.isEmpty { focus = .amount }
            }
            .alert("Could not save", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
                Button("OK") { failure = nil }
            } message: { Text(failure ?? "") }
            .alert("A different version was saved", isPresented: Binding(
                get: { newer != nil }, set: { if !$0 { newer = nil } }
            ), presenting: newer) { current in
                Button("Load latest version", role: .destructive) {
                    entry = current
                    draft = current.draft
                    checkSaved = false
                }
                Button("Keep draft", role: .cancel) {}
            } message: { current in
                Text("The saved entry is “\(current.draft.title)” for \(reference.money(current.draft.amount, current.draft.currency)). Loading it discards your draft.")
            }
        }
    }

    private var amount: some View {
        let currency = reference.currencies.first { $0.code == draft.currency }
        return VStack(alignment: .leading, spacing: 8) {
            Text("Amount").eyebrow()
            HStack {
                TextField("Amount", text: $draft.amount.decimalInput, prompt: Text(currency?.decimalPlaces == 0 ? "0" : "0.00"))
                    .font(.system(.largeTitle, design: .default, weight: .semibold)).monospacedDigit()
                    .minimumScaleFactor(0.5).keyboardType(currency?.decimalPlaces == 0 ? .numberPad : .decimalPad)
                    .focused($focus, equals: .amount).accessibilityIdentifier("amount")
                CurrencyChoice(reference: reference, code: $draft.currency)
            }
        }.padding(.horizontal, 3).padding(.top, 6)
    }

    private var participants: some View {
        let result = try? Ledger.evaluate(draft, group: group)
        let payerName = draft.payer.isEmpty ? "Choose" : group.name(draft.payer)
        let payers = draft.payerAmounts.values.filter { !$0.isEmpty }.count
        return VStack(spacing: 0) {
            selector("Paid by", icon: "creditcard", value: draft.multiple ? "\(payers) people" : payerName, mode: .payers)
            Divider().padding(.leading, 15)
            selector("Paid for", icon: "person.2", value: "\(draft.splitMode.label) · \(draft.selected.count)", mode: .shares)
            if let id = group.viewer, let share = result?.portions[id] {
                HStack {
                    Text("Your share")
                    Spacer()
                    Text(reference.money(share, draft.currency)).fontWeight(.semibold).monospacedDigit()
                }.font(.subheadline).foregroundStyle(Color.muted).padding(.horizontal, 16).padding(.bottom, 14)
            }
        }.panel(0)
    }

    private func selector(_ title: String, icon: String, value: String, mode: SelectionMode) -> some View {
        Button {
            focus = nil
            splitEditor = mode
        } label: {
            HStack {
                Label(title, systemImage: icon)
                Spacer()
                Text(value).foregroundStyle(Color.muted)
                Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(Color.muted)
            }.fieldRow()
        }.buttonStyle(.plain).accessibilityIdentifier(mode.rawValue)
    }

    private var payment: some View {
        let to = Binding(get: { draft.selected.first ?? "" }, set: { draft.selected = [$0] })
        return VStack(alignment: .leading, spacing: 10) {
            VStack(spacing: 0) {
                personMenu("From", $draft.payer)
                Divider().padding(.leading, 15)
                personMenu("To", to)
            }.panel(0)
            Text("Only \(draft.currency) balances change. This records a payment without moving money.")
                .font(.footnote).foregroundStyle(Color.muted).padding(.horizontal, 4)
        }
    }

    private func personMenu(_ label: String, _ id: Binding<String>) -> some View {
        HStack {
            Text(label)
            Spacer()
            Picker(label, selection: id) {
                Text("Choose").tag("")
                ForEach(people) { person in Text(group.name(person.id)).tag(person.id) }
            }.labelsHidden().accessibilityLabel(label)
        }.fieldRow()
    }

    private var details: some View {
        VStack(spacing: 0) {
            DatePicker(draft.payment ? "Payment date" : "Expense date", selection: Binding(
                get: { Day.local.date(from: draft.expenseDate) ?? Date() },
                set: { draft.expenseDate = Day.local.string(from: $0) }), displayedComponents: .date).fieldRow()
            if !draft.payment {
                Divider().padding(.leading, 15)
                HStack {
                    Text("Category")
                    Spacer()
                    Picker("Category", selection: $draft.categoryId) {
                        ForEach(reference.categories) { category in Text(category.name).tag(category.id) }
                    }.labelsHidden().accessibilityLabel("Category")
                }.fieldRow()
            }
            Divider().padding(.leading, 15)
            DisclosureGroup(draft.payment ? "Note" : "Vendor and notes", isExpanded: $advanced) {
                if !draft.payment {
                    TextField("Vendor", text: $draft.vendor).focused($focus, equals: .vendor).frame(minHeight: 44)
                    Divider()
                }
                TextField("Notes", text: $draft.notes, axis: .vertical)
                    .focused($focus, equals: .notes).lineLimit(2...6).padding(.vertical, 10)
            }.fieldRow()
        }.panel(0)
    }

    private func submit() async {
        guard !busy else { return }
        busy = true
        focus = nil
        defer { busy = false }
        do {
            if checkSaved {
                let current = try await store.detail(group: group, id: entry.id)
                if current.revision == entry.revision {
                    checkSaved = false
                    failure = "The saved revision is unchanged. Try saving again."
                } else if try Ledger.evaluate(current.draft, group: group).expense == Ledger.evaluate(draft, group: group).expense {
                    saved()
                } else {
                    newer = current
                }
                return
            }
            let result = try Ledger.evaluate(draft, group: group)
            guard result.issues.isEmpty else {
                failure = result.issues.joined(separator: "\n")
                return
            }
            var edit = entry
            edit.draft = draft
            try await store.save(group: group, entry: edit, expense: result.expense)
            saved()
        } catch {
            let code = (error as? Problem)?.code
            if checkSaved && code == "NOT_FOUND" && entry.revision == nil {
                checkSaved = false
                failure = "The entry wasn’t saved. You can try again."
            } else {
                if code == "UNKNOWN" || code == "CONFLICT" { checkSaved = true }
                failure = error.localizedDescription
            }
        }
    }
}
