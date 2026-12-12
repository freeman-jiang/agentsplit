#if DEBUG
import Foundation

@MainActor final class SampleStore: Store {
    let fixedDay: String? = "2026-12-12"
    private var groups: [Group] = []
    private var entries: [String: [Entry]] = [:]
    var failNextSave = false

    init() {
        let weekend = add("weekend", "Lake weekend", ["Maya", "Theo", "Sam"])
        let home = add("apartment", "Apartment", ["Sam", "Nina"])
        let studio = add("studio", "Studio", ["Nina"])
        seed(weekend, 12, "Dinner by the lake", "128.50", 0, 8, vendor: "The Boathouse", notes: "Pasta, dessert and tip.")
        seed(weekend, 11, "Farmers market", "63.80", 1, 9)
        seed(weekend, 10, "Ferry tickets", "38.40", 2, 29)
        seed(weekend, 9, "Kayak rentals", "96.00", 1, 6)
        seed(weekend, 7, "Picnic supplies", "54.76", 0, 9)
        seed(weekend, 5, "Fuel", "46.20", 3, 31)
        seed(weekend, 3, "Cabin rental", "480.00", 0, 32)
        seed(home, 5, "Electricity", "156.45", 1, 38)
        seed(studio, 2, "Art supplies", "48.00", 1, 22)
    }

    private func add(_ id: String, _ name: String, _ others: [String], currency: String = "USD") -> Group {
        let people = (["Alex"] + others).enumerated().map { Person(id: id + String($0.offset), name: $0.element) }
        let group = Group(id: id, name: name, currency: currency, viewer: people[0].id, people: people)
        groups.append(group)
        return group
    }

    private func seed(_ group: Group, _ day: Int, _ title: String, _ amount: String,
                      _ payer: Int, _ category: Int, vendor: String = "", notes: String = "") {
        var draft = Draft(group: group, day: String(format: "2026-12-%02d", day))
        draft.title = title
        draft.amount = amount
        draft.payer = group.people[payer].id
        draft.categoryId = category
        draft.vendor = vendor
        draft.notes = notes
        entries[group.id, default: []].append(Entry(id: "\(group.id)-bill-\(day)", revision: 1, draft: draft, author: "Alex"))
    }

    func reference() async throws -> Reference {
        guard let url = Bundle.main.url(forResource: "SampleReference", withExtension: "json") else { throw Problem.invalidResponse }
        return try JSONDecoder().decode(Reference.self, from: Data(contentsOf: url))
    }

    func directory() async throws -> Directory {
        var nets: [String: [Net]] = [:]
        for group in groups {
            nets[group.id] = try await balances(group.id).map { $0.net(group.viewer ?? "") }
        }
        return Directory(groups: groups.map { GroupSummary(id: $0.id, name: $0.name, count: $0.active.count) }, nets: nets, unbound: [])
    }

    func group(_ id: String) async throws -> Group {
        guard let group = groups.first(where: { $0.id == id }) else { throw Problem.invalidResponse }
        return group
    }

    func create(id: String, group: NewGroup) async throws {
        guard !groups.contains(where: { $0.id == id }) else { throw Problem.conflict }
        _ = add(id, group.name, group.participants.map(\.name), currency: group.currencyCode)
    }

    func balances(_ id: String) async throws -> [Bucket] {
        struct Item: Encodable {
            let currencyCode: String
            let payers: [ExpenseInput.Payer]
            let portions: [String: String]
        }
        let group = try await group(id)
        let items = try entries[id, default: []].map { entry in
            let result = try Ledger.evaluate(entry.draft, group: group)
            return Item(currencyCode: entry.draft.currency, payers: result.expense.payers, portions: result.portions)
        }
        return try Ledger.call("balances", items)
    }

    func list(group: Group, cursor: Int, search: String, payments: Bool) async throws -> Page {
        let rows = entries[group.id, default: []].filter { entry in
            let draft = entry.draft
            return (!payments || draft.payment) && (search.isEmpty ||
                [draft.title, draft.vendor, draft.notes].contains { $0.localizedCaseInsensitiveContains(search) })
        }
        return Page(entries: rows, next: nil)
    }

    func detail(group: Group, id: String) async throws -> Entry {
        guard let entry = entries[group.id]?.first(where: { $0.id == id }) else {
            throw Problem(message: "Entry not found.", code: "NOT_FOUND")
        }
        return entry
    }

    func save(group: Group, entry: Entry, expense: ExpenseInput) async throws {
        if failNextSave {
            failNextSave = false
            throw Problem(message: "Could not save. Try again.")
        }
        var rows = entries[group.id, default: []]
        guard rows.first(where: { $0.id == entry.id })?.revision == entry.revision else { throw Problem.conflict }
        rows.removeAll { $0.id == entry.id }
        var draft = entry.draft
        draft.weights = Dictionary(uniqueKeysWithValues: expense.paidFor.map { ($0.participant, $0.shares) })
        rows.insert(Entry(id: entry.id, revision: (entry.revision ?? 0) + 1, draft: draft, author: "Alex"), at: 0)
        entries[group.id] = rows.sorted { $0.draft.expenseDate > $1.draft.expenseDate }
    }

    func delete(group: Group, id: String, revision: Int) async throws {
        guard try await detail(group: group, id: id).revision == revision else { throw Problem.conflict }
        entries[group.id]?.removeAll { $0.id == id }
    }
}
#endif
