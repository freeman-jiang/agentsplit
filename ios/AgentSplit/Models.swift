import Foundation
import JavaScriptCore

struct Problem: LocalizedError {
    let message: String
    var code: String = ""
    var errorDescription: String? { message }
    static let conflict = Problem(message: "This entry changed. Check the latest version before saving.", code: "CONFLICT")
    static let expired = Problem(message: "Your connection expired. Sign in again.", code: "AUTH")
    static let invalidResponse = Problem(message: "AgentSplit sent an unexpected response. Refresh and try again.")
}

struct Person: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    var deletedAt: String?
    var label: String { deletedAt == nil ? name : "\(name) (deleted)" }
}

struct GroupSummary: Identifiable, Hashable {
    let id: String
    let name: String
    let count: Int
}

struct Net: Codable, Identifiable {
    let currencyCode: String
    let amount: String
    var id: String { currencyCode }
    var zero: Bool { !amount.contains { "123456789".contains($0) } }
    var negative: Bool { amount.hasPrefix("-") }
    var label: String { zero ? "Settled up" : negative ? "You owe" : "You are owed" }
}

struct Directory {
    let groups: [GroupSummary]
    let nets: [String: [Net]]
    let unbound: Set<String>

    func totals() throws -> [Net] {
        try Dictionary(grouping: nets.values.flatMap { $0 }, by: \.currencyCode)
            .sorted { $0.key < $1.key }
            .map { code, values in
                Net(currencyCode: code, amount: try Ledger.total(values.map(\.amount), code))
            }
    }
}

struct Group: Identifiable {
    let id: String
    let name: String
    let currency: String
    let viewer: String?
    let people: [Person]
    var active: [Person] { people.filter { $0.deletedAt == nil } }

    func name(_ id: String, personal: Bool = true) -> String {
        if personal && id == viewer { return "You" }
        return people.first { $0.id == id }?.label ?? "Unknown"
    }
}

struct Transfer: Decodable, Identifiable {
    let from: String
    let to: String
    let amount: String
    var id: [String] { [from, to] }
}

struct Bucket: Decodable, Identifiable {
    struct Value: Decodable { let total: String }
    let currencyCode: String
    let balances: [String: Value]
    let reimbursements: [Transfer]
    var id: String { currencyCode }
    func net(_ id: String) -> Net {
        Net(currencyCode: currencyCode, amount: balances[id]?.total ?? "0")
    }
}

struct Reference: Decodable {
    struct Currency: Decodable, Identifiable {
        let code: String
        let symbol: String
        let name: String
        let decimalPlaces: Int
        var id: String { code }
    }
    struct Category: Decodable, Identifiable {
        let id: Int
        let name: String
    }
    let currencies: [Currency]
    let categories: [Category]

    func money(_ amount: String, _ code: String, absolute: Bool = false) -> String {
        let negative = amount.hasPrefix("-")
        let symbol = currencies.first { $0.code == code }?.symbol ?? code
        let parts = amount.dropFirst(negative ? 1 : 0).split(separator: ".")
        var digits = String(parts.first ?? "0")
        var i = digits.count - 3
        while i > 0 {
            digits.insert(",", at: digits.index(digits.startIndex, offsetBy: i))
            i -= 3
        }
        let fraction = parts.count > 1 ? "." + parts[1] : ""
        return (negative && !absolute ? "-" : "") + symbol + digits + fraction
    }
}

enum Split: String, Codable, CaseIterable, Identifiable {
    case evenly, shares, percentage, amount
    var id: Self { self }
    var label: String {
        switch self {
        case .evenly: "Evenly"
        case .shares: "Shares"
        case .percentage: "Percent"
        case .amount: "Amount"
        }
    }
}

struct Draft: Codable, Equatable {
    var kind = "expense"
    var title = ""
    var vendor = ""
    var notes = ""
    var categoryId = 0
    var expenseDate: String
    var currency: String
    var amount = ""
    var payer: String
    var multiple = false
    var payerAmounts: [String: String] = [:]
    var splitMode = Split.evenly
    var selected: Set<String>
    var weights: [String: String] = [:]
    var payment: Bool { kind == "payment" }

    init(group: Group, day: String, payment: Bool = false, transfer: Transfer? = nil, currency: String? = nil) {
        expenseDate = day
        self.currency = currency ?? group.currency
        payer = transfer?.from ?? group.viewer ?? ""
        selected = Set(group.active.map(\.id))
        if payment {
            kind = "payment"
            categoryId = 1
            title = "Payment"
            selected = Set([transfer?.to].compactMap { $0 })
            amount = transfer?.amount ?? ""
        }
    }
}

struct Entry: Identifiable {
    let id: String
    let revision: Int?
    var draft: Draft
    var author: String?
    var recurrence: String?
    var receiptCount = 0
}

struct ExpenseInput: Codable, Equatable {
    struct Payer: Codable, Equatable { let participant, amount: String }
    struct Share: Codable, Equatable { let participant, shares: String }
    let title, vendor, notes: String
    let category: Int
    let expenseDate, currencyCode, amount: String
    let isReimbursement: Bool
    let payers: [Payer]
    let paidFor: [Share]
    let splitMode: String
}

struct Evaluation: Decodable {
    struct Figure: Decodable { let label: String; let amount: String?; let tone: String }
    struct Figures: Decodable { let paid, personal: Figure }
    let issues: [String]
    let splitIssue: String?
    let portions: [String: String]
    let figures: Figures?
    let expense: ExpenseInput
}

// The bundle contains the web form's check(), splitter and expenseRowFigures().
// Pass data as arguments. Only the bundled program is executable.
enum Ledger {
    private static let context: JSContext? = {
        guard let url = Bundle.main.url(forResource: "Ledger", withExtension: "js"),
              let program = try? String(contentsOf: url, encoding: .utf8),
              let context = JSContext() else { return nil }
        context.evaluateScript(program)
#if DEBUG
        guard let sample = Bundle.main.url(forResource: "Sample", withExtension: "js"),
              let fixtures = try? String(contentsOf: sample, encoding: .utf8) else { return nil }
        context.evaluateScript(fixtures)
#endif
        return context.exception == nil ? context : nil
    }()

    static func call<T: Decodable>(_ name: String, _ input: some Encodable) throws -> T {
        let argument = String(decoding: try JSONEncoder().encode(input), as: UTF8.self)
        guard let context, let function = context.objectForKeyedSubscript(name),
              let result = function.call(withArguments: [argument]), result.isString,
              let json = result.toString(), context.exception == nil else {
            throw Problem(message: "Could not calculate the split. Reopen the app and try again.")
        }
        return try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    static func evaluate(_ form: Draft, group: Group) throws -> Evaluation {
        struct Input: Encodable { let form: Draft; let people: [Person]; let viewer: String? }
        return try call("preview", Input(form: form, people: group.people.map { Person(id: $0.id, name: $0.label) }, viewer: group.viewer))
    }

    static func total(_ amounts: [String], _ currency: String) throws -> String {
        struct Input: Encodable { let amounts: [String]; let currency: String }
        return try call("total", Input(amounts: amounts, currency: currency))
    }
}

enum Day {
    static func formatter(_ pattern: String, utc: Bool = false) -> DateFormatter {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.calendar = Calendar(identifier: .gregorian)
        format.timeZone = utc ? TimeZone(secondsFromGMT: 0) : .autoupdatingCurrent
        format.dateFormat = pattern
        return format
    }
    static let local = formatter("yyyy-MM-dd")
    static let utc = formatter("yyyy-MM-dd", utc: true)
    static let month = formatter("MMM")
    static let long = formatter("MMM d, yyyy")
    static func label(_ value: String) -> String {
        local.date(from: value).map(long.string(from:)) ?? value
    }
}

func newID() -> String {
    let alphabet = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
    return String((0..<21).map { _ in alphabet[Int.random(in: 0..<alphabet.count)] })
}

struct Page {
    let entries: [Entry]
    let next: Int?
}

struct NewGroup: Encodable {
    struct Member: Encodable { let name: String }
    let name, currencyCode: String
    let participants: [Member]
    // create_group requires both fields and accepts the code for either.
    let currency: String
    init(name: String, code: String, people: [String]) {
        self.name = name
        currencyCode = code
        currency = code
        participants = people.map(Member.init)
    }
}

@MainActor protocol Store {
    var fixedDay: String? { get }
    var canWrite: Bool { get }
    func reference() async throws -> Reference
    func directory() async throws -> Directory
    func create(id: String, group: NewGroup) async throws
    func group(_ id: String) async throws -> Group
    func balances(_ id: String) async throws -> [Bucket]
    func list(group: Group, cursor: Int, search: String, payments: Bool) async throws -> Page
    func detail(group: Group, id: String) async throws -> Entry
    func save(group: Group, entry: Entry, expense: ExpenseInput) async throws
    func delete(group: Group, id: String, revision: Int) async throws
}

extension Store {
    var fixedDay: String? { nil }
    var canWrite: Bool { true }
    func today(payment: Bool = false) -> String {
        fixedDay ?? (payment ? Day.local : Day.utc).string(from: Date())
    }
}
