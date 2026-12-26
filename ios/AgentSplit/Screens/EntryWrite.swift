import Foundation
import SwiftUI

/// A new entry with the ID its editor minted when it opened, or a saved one at the revision the editor loaded.
enum Entry: Equatable {
    case create(expenseId: String)
    case edit(expenseId: String, revision: Double)

    var expenseId: String {
        switch self {
        case .create(let id), .edit(let id, _): id
        }
    }
}

/// Saves and deletes one entry of a group, as the web's useEntryWrite does
/// (src/client/components/entry-write.ts). Each distinct draft gets one
/// idempotency key, so a retry after a lost answer cannot save twice. A create
/// that fails but whose entry exists now was saved by an earlier attempt. It also
/// uploads the draft's receipts. A save, a delete and an upload each keep it busy, so
/// its editor stays open until they end, and no draft is saved while a receipt uploads.
@MainActor @Observable final class EntryWrite {
    /// `alreadySaved`: an earlier attempt saved this new entry, which reads as the server keeps it now.
    enum Outcome { case saved, alreadySaved(Api.ExpenseDetail) }

    /// Where the last receipt upload of the draft stands.
    enum Upload: Equatable { case idle, running, failed(String) }

    let groupId: String
    let entry: Entry
    /// A save or a delete runs.
    private var writing = false
    private(set) var upload = Upload.idle
    /// One action at a time: a save, a delete or a receipt upload.
    var busy: Bool { writing || upload == .running }
    /// A later validation error or refusal cannot resolve an unanswered create.
    private(set) var unconfirmed = false
    private(set) var failure: Failure?
    private var keys: [Data: String] = [:]
    /// A delete always names the entry and revision this editor opened.
    private let deleteKey = newIdempotencyKey()

    init(groupId: String, entry: Entry) {
        self.groupId = groupId
        self.entry = entry
    }

    func clearFailure() { if !unconfirmed { failure = nil } }

    /// Saves the input; nil when it failed, and `failure` says why.
    func submit(_ expense: Api.ExpenseInput, client: Client) async -> Outcome? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let signature = (try? encoder.encode(expense)) ?? Data()
        let key = keys[signature] ?? newIdempotencyKey()
        keys[signature] = key
        failure = nil
        writing = true
        defer { writing = false }
        do {
            switch entry {
            case .create(let expenseId):
                _ = try await client.call(Api.Rpc.ExpensesCreate.self, .init(groupId: groupId, expenseId: expenseId, idempotencyKey: key, expense: expense), write: true)
            case .edit(let expenseId, let revision):
                _ = try await client.call(Api.Rpc.ExpensesUpdate.self, .init(groupId: groupId, expenseId: expenseId, expectedRevision: revision, idempotencyKey: key, expense: expense), write: true)
            }
            return .saved
        } catch let described as Failure {
            if case .create(let expenseId) = entry, described.kind == .conflict || described.kind == .unknown, let saved = await saved(expenseId, client: client) {
                return .alreadySaved(saved)
            }
            if case .create = entry, described.kind == .unknown { unconfirmed = true }
            failure = described
            return nil
        } catch {
            if case .create = entry { unconfirmed = true }
            failure = Failure.describe(nil, write: true)
            return nil
        }
    }

    /// Deletes the saved entry; throws a Failure, which the delete confirmation shows.
    func remove(client: Client) async throws {
        guard case .edit(let expenseId, let revision) = entry else { return }
        writing = true
        defer { writing = false }
        _ = try await client.call(Api.Rpc.ExpensesDelete.self, .init(groupId: groupId, expenseId: expenseId, expectedRevision: revision, idempotencyKey: deleteKey), write: true)
    }

    /// Uploads the PDF that a person chose to the entry's group and returns it for the draft, which has
    /// `attached` receipts now. nil when nothing was uploaded, and `upload` says why. Only a save of the
    /// draft adds the receipt to the entry.
    func attach(_ choice: Result<URL, any Error>, attached: Int, client: Client) async -> Bridge.FormDocument? {
        guard !busy else { return nil }
        upload = .running
        do {
            try ReceiptFile.checkCount(attached)
            let document = try await client.uploadReceipt(ReceiptFile.read(choice.get()), groupId: groupId)
            upload = .idle
            return document
        } catch {
            upload = .failed(error.localizedDescription)
            return nil
        }
    }

    /// The entry as saved, or nil when it does not exist (existsInGroup).
    private func saved(_ expenseId: String, client: Client) async -> Api.ExpenseDetail? {
        try? await client.call(Api.Rpc.ExpensesDetail.self, .init(groupId: groupId, expenseId: expenseId))
    }
}

extension Api.Participant {
    /// A person's name as every list shows it (personLabel in src/client/components/people.ts).
    var label: String { deletedAt == nil ? name : "\(name) (deleted)" }
}

extension Api.ExpenseDocument {
    /// The editor's form of a saved receipt.
    var form: Bridge.FormDocument { .init(id: id, url: url, width: width, height: height, deleted: deleted) }
}

/// Who added and last edited an entry, as the web's EntryAttribution shows it.
struct EntryAttribution: View {
    let attribution: Api.Attribution
    let createdAt: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Added \(moment(attribution.createdAt ?? createdAt))" + (attribution.createdBy.map { " by \($0.name)" } ?? " · author unknown"))
            if let updated = attribution.updatedAt {
                Text("Last edited \(moment(updated))" + (attribution.updatedBy.map { " by \($0.name)" } ?? ""))
            }
            if let mine = attribution.lastEditedByYouAt { Text("Your last edit \(moment(mine))") }
        }
        .font(.sans(.caption)).foregroundStyle(Color.muted).accessibilityIdentifier("attribution")
    }

    private func moment(_ time: String) -> String { Ledger.must(Bridge.Calls.Moment.self, .init(time: time)) }
}

/// The failure under an editor, with "Load the latest version" after a conflict.
struct WriteFailure: View {
    let failure: Failure?
    let reload: (() -> Void)?

    var body: some View {
        if let failure {
            VStack(alignment: .leading, spacing: 8) {
                Problem(message: failure.message)
                if failure.kind == .conflict, let reload {
                    Button("Load the latest version", systemImage: "arrow.clockwise", action: reload)
                        .buttonStyle(Pill(filled: false)).accessibilityIdentifier("reload")
                }
            }
        }
    }
}

extension Binding where Value == String {
    /// A calendar day ("2026-12-13") as a date for a DatePicker, read and written in UTC so the day never shifts.
    var calendarDay: Binding<Date> {
        Binding<Date>(get: { CalendarDay.formatter.date(from: wrappedValue) ?? .now }, set: { wrappedValue = CalendarDay.formatter.string(from: $0) })
    }
}

private enum CalendarDay {
    static let formatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()
}
