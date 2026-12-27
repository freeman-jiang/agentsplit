import SwiftUI

/// Records or edits a payment between two people, as the web's PaymentForm:
/// the sender pays and the recipient is the only share. paymentDraft checks
/// the fields and builds the RPC payload through the bridge.
struct PaymentEditor: View {
    let group: Api.Group
    let balances: [Api.CurrencyBalances]
    /// False while the group reads the balances again, and after that failed.
    let balancesRead: Bool
    /// The saved payment this form edits, or nil for a new one. The sheet opens a new form for another revision.
    let opened: Api.ExpenseDetail?
    let host: EditorHost
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var write: EntryWrite
    @State private var from: String
    @State private var to: String
    @State private var amount: String
    @State private var currency: Api.CurrencyCode
    @State private var date: String
    @State private var note: String
    @State private var submitted = false
    @State private var confirmDelete = false
    @State private var problem: String?
    /// A payment may settle a deleted person's balance, so the people it opened with stay offered.
    private let opening: [String]

    init(group: Api.Group, balances: [Api.CurrencyBalances], balancesRead: Bool, detail: Api.ExpenseDetail?, transfer: Api.Transfer?, currency: Api.CurrencyCode?, host: EditorHost) {
        self.group = group
        self.balances = balances
        self.balancesRead = balancesRead
        self.opened = detail
        self.host = host
        let saved = detail?.expense
        let start = saved?.payers.first?.participantId ?? transfer?.from ?? group.participantId ?? ""
        let end = saved?.shares.first?.participantId ?? transfer?.to ?? ""
        _from = State(initialValue: start)
        _to = State(initialValue: end)
        let code = saved?.currency ?? currency ?? group.defaultCurrency
        _amount = State(initialValue: saved?.amount ?? transfer.map { Self.suggestedPayment($0, currency: code).amount } ?? "")
        _currency = State(initialValue: code)
        // Today where the person recording the payment is (P-BAL-73).
        _date = State(initialValue: saved?.expenseDate ?? Words.today().local)
        _note = State(initialValue: saved?.notes ?? "")
        _write = State(initialValue: EntryWrite(groupId: group.id, entry: detail.map { .edit(expenseId: $0.expense.id, revision: $0.expense.revision) } ?? .create(expenseId: newRecordID())))
        opening = [start, end]
    }

    private var offered: [Api.Participant] {
        let open = balances.flatMap { $0.balances.map(\.participantId) }
        let ids = Set(Ledger.must(Bridge.Calls.Selectable.self, .init(people: group.participants, keep: opening + open)))
        return group.participants.filter { ids.contains($0.id) }
    }

    private static func suggestedPayment(_ transfer: Api.Transfer, currency: Api.CurrencyCode, amountText: String? = nil) -> Bridge.Calls.SuggestedPayment.Output {
        Ledger.must(Bridge.Calls.SuggestedPayment.self, .init(debt: transfer.amount, currency: currency, amountText: amountText))
    }

    private var transfer: Api.Transfer? {
        balances.first { $0.currency == currency }?.settlements.first { $0.from == from && $0.to == to }
    }

    private func limitNotice(_ suggestion: Bridge.Calls.SuggestedPayment.Output, debt: String) -> Text {
        func figure(_ value: String) -> Text { Text(Words.money(value, currency)).figure() }
        let limit = Text("One payment can be at most \(figure(suggestion.amount)).")
        guard let remaining = suggestion.remaining else { return limit }
        return Text("\(limit) After this payment, \(figure(remaining)) of \(figure(debt)) is left to record.")
    }

    /// While a save, a delete or a reload of the entry runs, the editor takes no input and stays open:
    /// a change or a second action would race the one that runs, and its outcome needs this screen.
    private var locked: Bool { write.busy || host.reloading }

    /// The checked payment: its payload, or its problem and the amount field's problem as typed.
    private var checked: Bridge.Calls.Payment.Output {
        let saved = opened.map { Bridge.Calls.Payment.Input.Saved(title: $0.expense.title, vendor: $0.expense.vendor, categoryId: $0.expense.categoryId, recurrence: $0.expense.recurrence, expenseDate: $0.expense.expenseDate, amount: $0.expense.amount) }
        // The form has no receipt controls, so a receipt deleted for good drops out here; the server refuses to keep it.
        let documents = opened?.documents.filter { $0.deleted == nil }.map(\.form) ?? []
        return Ledger.must(Bridge.Calls.Payment.self, .init(
            fields: .init(from: from, to: to, amount: amount, currency: currency, date: date, note: note),
            saved: saved, people: group.participants, documents: documents, separator: Words.separator))
    }

    var body: some View {
        let offered = offered
        let checked = checked
        // The amount's text that is wrong as typed shows at once; an empty or unfinished one after a save.
        let amountIssue = checked.amount.flatMap { $0.live || submitted ? $0.message : nil }
        // After a save, any other problem shows under the form, and goes as soon as it is fixed.
        let message = submitted && checked.input == nil && checked.message != checked.amount?.message ? checked.message : nil
        NavigationStack {
            Form {
                if let opened { Section { EntryAttribution(attribution: opened.attribution, createdAt: opened.expense.createdAt) } }
                Section {
                    person("From", $from, offered).accessibilityIdentifier("from")
                    person("To", $to, offered).accessibilityIdentifier("to")
                }
                Section {
                    HStack {
                        TextField("Amount", text: $amount.decimalEntry, prompt: Text(checked.keypad == .numeric ? "0" : Words.entry("0.00")))
                            .keypad(checked.keypad).figure(.field)
                            .accessibilityIdentifier("amount")
                        CurrencyChoice(currencies: app.reference.currencies, code: $currency)
                    }
                    if let amountIssue {
                        Text(amountIssue).font(.sans(.caption)).foregroundStyle(Color.owe).accessibilityIdentifier("error-amount")
                    }
                    // The balances already include a saved payment, so only suggest an amount for a new one.
                    if opened == nil, let transfer {
                        // The balances can already include this payment while its save runs or stays unanswered.
                        let restKnown = balancesRead && !write.busy && !write.unconfirmed
                        let suggestion = Self.suggestedPayment(transfer, currency: currency, amountText: restKnown ? checked.amountText : nil)
                        if suggestion.limited {
                            limitNotice(suggestion, debt: transfer.amount).font(.sans(.subheadline)).foregroundStyle(Color.muted)
                        }
                        if suggestion.amount != amount.trimmingCharacters(in: .whitespaces) {
                            Button("Use suggested amount: \(suggestion.amount) \(currency.rawValue)") {
                                amount = suggestion.amount
                                app.feel(.choice)
                            }
                                .figure().accessibilityIdentifier("useSuggestion")
                        }
                    }
                } footer: {
                    Text("Updates balances in \(currency.rawValue) only. Other currencies stay separate.")
                }
                Section {
                    DatePicker("Payment date", selection: $date.calendarDay, displayedComponents: .date)
                        .environment(\.timeZone, TimeZone(identifier: "UTC") ?? .current)
                    TextField("Note (optional)", text: $note, axis: .vertical).lineLimit(2...5).accessibilityIdentifier("note")
                }
                Section {
                    Problem(message: message)
                    WriteFailure(failure: write.failure, reload: opened == nil ? nil : { Task { await host.reload() } })
                        .disabled(host.reloading)
                    if let line = summary(checked) { Text(line).font(.sans(.subheadline)).figure().foregroundStyle(Color.muted).accessibilityIdentifier("summary") }
                    if opened != nil {
                        Button("Delete payment", systemImage: "trash", role: .destructive) { confirmDelete = true }.accessibilityIdentifier("deleteEntry")
                    }
                }
            }
            .disabled(locked)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(opened == nil ? "Record payment" : "Edit payment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(locked) }
                ConfirmItem {
                    Button(opened == nil ? "Record" : "Save") { Task { await submit(checked) } }
                        .disabled(locked || checked.amount?.live == true).accessibilityIdentifier("saveEntry")
                }
            }
            .confirmationDialog("Delete this payment?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete", role: .destructive) { Task { await remove() } }
            } message: { Text("The balances update without it.") }
            .alert(problem ?? "", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
                Button("OK") { problem = nil }
            }
        }
        .interactiveDismissDisabled(locked)
    }

    private func person(_ title: String, _ selection: Binding<String>, _ offered: [Api.Participant]) -> some View {
        Picker(title, selection: selection) {
            Text("Choose a person").tag("")
            ForEach(offered) { person in Text(person.label).tag(person.id) }
        }
    }

    /// "Alice pays Bob $12.30", as the web form's last line.
    private func summary(_ checked: Bridge.Calls.Payment.Output) -> String? {
        guard let amount = checked.amountText, !from.isEmpty, !to.isEmpty, from != to,
              let payer = group.participants.first(where: { $0.id == from }), let payee = group.participants.first(where: { $0.id == to }) else { return nil }
        // As on the web, the money shows only once the amount is valid, in its canonical text ("12.34.56" shows none).
        return "\(payer.label) pays \(payee.label) \(Words.money(amount, currency))"
    }

    private func submit(_ checked: Bridge.Calls.Payment.Output) async {
        write.clearFailure()
        submitted = true
        guard let input = checked.input else { return app.feel(.failure) }
        let outcome = await write.submit(input, client: app.client)
        app.feel(.of(outcome, failure: write.failure))
        switch outcome {
        case nil:
            break
        case .alreadySaved(let saved):
            host.alreadySaved(saved)
        case .saved:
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
}
