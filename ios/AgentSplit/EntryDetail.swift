import SwiftUI

struct EntryDetail: View {
    let store: any Store
    let reference: Reference
    let group: Group
    let buckets: [Bucket]
    let id: String
    let changed: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var entry: Entry?
    @State private var split: Evaluation?
    @State private var failure: String?
    @State private var editing: Entry?
    @State private var confirming = false
    @State private var deleting = false
    @State private var uncertain = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if let failure {
                    Retry(message: failure) { Task { await load() } }
                } else if let entry, let split {
                    content(entry, split)
                } else { ProgressView().frame(maxWidth: .infinity) }
            }.padding(18)
        }
        .navigationTitle(entry?.draft.payment == true ? "Payment" : "Expense")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let entry, store.canWrite, failure == nil, !entry.draft.payment || simple(entry.draft) {
                Button("Edit") { editing = entry }.disabled(deleting).accessibilityIdentifier("editEntry")
            }
        }
        .sheet(item: $editing) { saved in
            Editor(store: store, reference: reference, group: group, buckets: buckets, entry: saved) {
                editing = nil
                finish()
            }
        }
        .confirmationDialog("Delete “\(entry?.draft.title ?? "")”?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { Task { await remove() } }.accessibilityIdentifier("confirmDelete")
        } message: {
            Text("This removes it from balances for everyone in the group. The log keeps the change.")
        }
        .task { await load() }
        .refreshable { if !deleting && editing == nil { await load() } }
    }

    private func simple(_ draft: Draft) -> Bool {
        !draft.multiple && draft.selected.count == 1 && !draft.amount.hasPrefix("-")
    }

    private func content(_ entry: Entry, _ result: Evaluation) -> some View {
        let draft = entry.draft
        let code = draft.currency
        return VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                if !draft.vendor.isEmpty { Text(draft.vendor).eyebrow() }
                Text(draft.title).font(.display(32)).accessibilityAddTraits(.isHeader)
                Text(Day.label(draft.expenseDate)).font(.subheadline).foregroundStyle(Color.muted)
                Text(reference.money(draft.amount, code) + " " + code)
                    .font(.title.bold()).monospacedDigit().padding(.top, 4)
            }
            VStack(alignment: .leading, spacing: 13) {
                Text(draft.payment ? "From" : "Paid by").eyebrow()
                ForEach(result.expense.payers, id: \.participant) { payer in
                    participant(payer.participant, payer.amount, code)
                }
                Divider()
                Text(draft.payment ? "To" : "Paid for · \(draft.splitMode.label)").eyebrow()
                ForEach(result.expense.paidFor, id: \.participant) { share in
                    participant(share.participant, result.portions[share.participant], code)
                }
            }.panel()
            if !draft.notes.isEmpty { Text(draft.notes).textSelection(.enabled) }
            VStack(alignment: .leading, spacing: 6) {
                if let category = reference.categories.first(where: { $0.id == draft.categoryId }) {
                    Label(category.name, systemImage: "tag")
                }
                if let author = entry.author { Label("Added by \(author)", systemImage: "person") }
                if let rule = entry.recurrence, rule != "NONE" { Label(rule.capitalized, systemImage: "repeat") }
                if entry.receiptCount > 0 { Label("\(entry.receiptCount) receipts on the web", systemImage: "paperclip") }
                if draft.payment && !simple(draft) { Text("Use the web app to edit this payment.") }
            }.font(.subheadline).foregroundStyle(Color.muted)
            Button(role: .destructive) { confirming = true } label: {
                Label(draft.payment ? "Delete payment" : "Delete expense", systemImage: "trash")
                    .frame(maxWidth: .infinity, minHeight: 48)
            }.disabled(deleting || !store.canWrite).accessibilityIdentifier("deleteEntry")
        }
    }

    private func participant(_ id: String, _ amount: String?, _ code: String) -> some View {
        HStack {
            if let person = group.people.first(where: { $0.id == id }) { Initial(person: person) }
            Text(group.name(id))
            Spacer()
            Text(amount.map { reference.money($0, code) } ?? "Unavailable").monospacedDigit()
        }.accessibilityElement(children: .combine)
    }

    private func load() async {
        do {
            let current = try await store.detail(group: group, id: id)
            split = try Ledger.evaluate(current.draft, group: group)
            entry = current
            failure = nil
            uncertain = false
        } catch {
            if uncertain && (error as? Problem)?.code == "NOT_FOUND" { finish(); return }
            failure = error.localizedDescription
        }
    }

    private func remove() async {
        guard !deleting, let revision = entry?.revision else { return }
        deleting = true
        defer { deleting = false }
        do {
            try await store.delete(group: group, id: id, revision: revision)
            finish()
        } catch {
            uncertain = (error as? Problem)?.code == "UNKNOWN"
            failure = error.localizedDescription + " Try again to load the latest version."
        }
    }

    private func finish() {
        dismiss()
        changed()
    }
}
