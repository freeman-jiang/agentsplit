import SwiftUI

/// One saved expense or payment: what it was, who paid, each share, notes,
/// receipts and who changed it (the web's expense detail).
struct EntryDetail: View {
    let group: Api.Group
    let expenseId: String
    let edit: (Api.ExpenseDetail) -> Void
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var detail: Api.ExpenseDetail?
    @State private var failure: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if let failure {
                    Retry(message: failure) { Task { await load() } }
                } else if let detail {
                    content(detail)
                } else {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, 50)
                }
            }.padding(16)
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let detail {
                if Self.editable(detail.expense) {
                    Button("Edit") { edit(detail) }.accessibilityIdentifier("editEntry")
                } else {
                    // Saved by a newer app or the web with a rule this version cannot show, so the editor would change it.
                    Text("Update the app to edit").font(.caption).foregroundStyle(Color.muted)
                }
            }
        }
        .refreshable { await load() }
        .task(id: app.changes) { await load() }
    }

    private func content(_ detail: Api.ExpenseDetail) -> some View {
        let expense = detail.expense
        let row = Ledger.must(Bridge.Calls.Row.self, .init(
            expense: .init(kind: expense.kind, currency: expense.currency, amount: expense.amount, payers: expense.payers,
                           shares: expense.shares.map { .init(participantId: $0.participantId, amount: $0.amount) }),
            people: group.participants, viewer: group.participantId, addedBy: expense.addedBy, editedBy: expense.editedBy))
        return VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 6) {
                Text(expense.kind == .payment ? "Payment" : app.category(expense.categoryId)?.name ?? "Expense").eyebrow()
                Text(Words.title(expense.title, vendor: expense.vendor)).font(.display(30)).accessibilityIdentifier("entryTitle")
                Text(Words.money(expense.amount, expense.currency) + " · " + expense.currency.rawValue)
                    .font(.title2.weight(.semibold)).monospacedDigit().accessibilityIdentifier("entryAmount")
                Text(Words.day(expense.expenseDate)).foregroundStyle(Color.muted)
                if let amount = row.personal.amount {
                    Text(row.personal.label).font(.caption).foregroundStyle(Color.muted).padding(.top, 4)
                    Text(Words.money(amount, expense.currency)).font(.headline)
                        .foregroundStyle(row.personal.tone == .positive ? Color.owed : row.personal.tone == .negative ? .owe : .ink)
                        .accessibilityIdentifier("entryPersonal")
                }
            }
            parts(expense.amount.hasPrefix("-") ? "Received by" : "Paid by", expense.payers.map { ($0.participantId, $0.amount) }, expense.currency)
            parts(expense.amount.hasPrefix("-") ? "Received for" : "Split", expense.shares.map { ($0.participantId, $0.amount) }, expense.currency)
            if !expense.notes.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Notes").eyebrow()
                    Text(expense.notes)
                }.panel()
            }
            if !detail.documents.isEmpty {
                VStack(alignment: .leading, spacing: 9) {
                    Text("Receipts").eyebrow()
                    ScrollView(.horizontal) {
                        HStack(spacing: 10) { ForEach(detail.documents) { document in Receipt(document: document) } }
                    }
                }
            }
            if expense.recurrence != Api.Recurrence.none, let next = detail.nextOccurrence {
                Label("Repeats. The next copy is added on \(next).", systemImage: "repeat").font(.subheadline)
            }
            EntryAttribution(attribution: detail.attribution, createdAt: expense.createdAt)
        }
    }

    private func parts(_ title: String, _ list: [(String, String)], _ currency: Api.CurrencyCode) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title).eyebrow()
            VStack(spacing: 0) {
                ForEach(Array(list.enumerated()), id: \.offset) { index, part in
                    let (id, amount) = part
                    if index > 0 { Divider() }
                    HStack {
                        Text(group.name(id))
                        Spacer()
                        Text(Words.money(amount, currency)).monospacedDigit()
                    }.padding(.horizontal, 12).padding(.vertical, 11).accessibilityElement(children: .combine)
                }
            }.panel(0)
        }
    }

    /// Whether the editor knows every rule of the entry: its kind, split mode and repeat rule.
    static func editable(_ expense: Api.Expense) -> Bool {
        Api.ExpenseKind.known.contains(expense.kind) && Api.SplitMode.known.contains(expense.splitMode) && Api.Recurrence.known.contains(expense.recurrence)
    }

    private func load() async {
        do {
            detail = try await app.client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: group.id, expenseId: expenseId))
            failure = nil
        } catch let described as Failure where described.notFound {
            // Deleted here or elsewhere: the list no longer has it either.
            dismiss()
        } catch {
            failure = error.localizedDescription
        }
    }
}

/// One receipt image, read with the session.
struct Receipt: View {
    let document: Api.ExpenseDocument
    @Environment(AppState.self) private var app
    @State private var image: UIImage?
    @State private var failed = false
    @State private var full = false

    /// Where the image loads from: the server's downloadUrl, as the web's receiptDownloadPath. `url` is a storage pointer.
    static func source(_ document: Api.ExpenseDocument, base: URL) -> URL? {
        URL(string: document.downloadUrl, relativeTo: base)?.absoluteURL
    }

    var body: some View {
        Group {
            if document.deleted != nil {
                Label("Receipt deleted", systemImage: "doc.badge.ellipsis").font(.caption).foregroundStyle(Color.muted)
            } else if let image {
                Button { full = true } label: { Image(uiImage: image).resizable().scaledToFill() }
                    .accessibilityLabel("Receipt")
            } else if failed {
                Label("Could not load the receipt.", systemImage: "exclamationmark.triangle").font(.caption)
            } else {
                ProgressView()
            }
        }
        .frame(width: 120, height: 160).clipShape(RoundedRectangle(cornerRadius: 12)).background(Color.wash, in: RoundedRectangle(cornerRadius: 12))
        .task {
            guard document.deleted == nil, image == nil, let url = Self.source(document, base: app.client.base) else { return }
            do { image = UIImage(data: try await app.client.image(url)) } catch { failed = true }
        }
        .fullScreenCover(isPresented: $full) {
            NavigationStack {
                if let image { Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity) }
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { full = false } } }
        }
    }
}
