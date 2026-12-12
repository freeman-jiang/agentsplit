import Foundation

// list_expenses nests each person. get_expense returns their ID directly.
struct WireEntry: Decodable {
    struct Part: Decodable {
        let participant: Person?
        let participantId: String?
        let amount, shares: String?
        func id() throws -> String {
            guard let id = participantId ?? participant?.id else { throw Problem.invalidResponse }
            return id
        }
    }
    struct Attribution: Decodable {
        struct Actor: Decodable { let name: String }
        let createdBy, updatedBy: Actor?
    }
    struct Count: Decodable { let documents: Int }
    struct Document: Decodable { let id: String }
    let id, title, currencyCode, amount, expenseDate, splitMode: String
    let vendor, notes, recurrenceRule: String?
    let isReimbursement: Bool
    let categoryId, revision: Int?
    let category: Reference.Category?
    let payers, paidFor: [Part]
    let attribution: Attribution?
    let _count: Count?
    let documents: [Document]?

    func entry(in group: Group) throws -> Entry {
        var draft = Draft(group: group, day: String(expenseDate.prefix(10)), payment: isReimbursement, currency: currencyCode)
        draft.amount = amount
        draft.title = title
        draft.vendor = vendor ?? ""
        draft.notes = notes ?? ""
        draft.categoryId = categoryId ?? category?.id ?? draft.categoryId
        draft.multiple = payers.count > 1
        draft.payer = try payers.first?.id() ?? ""
        for part in payers {
            guard let value = part.amount else { throw Problem.invalidResponse }
            draft.payerAmounts[try part.id()] = value
        }
        switch splitMode {
        case "EVENLY": draft.splitMode = .evenly
        case "BY_AMOUNT": draft.splitMode = .amount
        case "BY_PERCENTAGE": draft.splitMode = .percentage
        case "BY_SHARES": draft.splitMode = .shares
        default: throw Problem.invalidResponse
        }
        draft.selected = []
        for part in paidFor {
            guard let value = part.shares else { throw Problem.invalidResponse }
            let person = try part.id()
            draft.selected.insert(person)
            draft.weights[person] = value
        }
        let known = Set(group.people.map(\.id))
        guard !payers.isEmpty, !paidFor.isEmpty, draft.selected.isSubset(of: known),
              Set(draft.payerAmounts.keys).isSubset(of: known) else {
            throw Problem(message: "The people in this group changed. Refresh the group.")
        }
        return Entry(id: id, revision: revision, draft: draft, author: attribution?.createdBy?.name,
                     recurrence: recurrenceRule, receiptCount: documents?.count ?? _count?.documents ?? 0)
    }
}

struct ToolRequest<Arguments: Encodable>: Encodable {
    struct Parameters: Encodable { let name: String; let arguments: Arguments }
    let jsonrpc = "2.0"
    let id: String
    let method = "tools/call"
    let params: Parameters
}

struct ToolResponse<Output: Decodable>: Decodable {
    struct Failure: Decodable { let message: String }
    struct Result: Decodable {
        struct Item: Decodable { let text: String }
        let isError: Bool?
        let content: [Item]
        let structuredContent: Output?
    }
    struct Refusal: Decodable {
        struct Reason: Decodable { let code, message: String; let outcomeUnknown: Bool }
        let error: Reason
    }
    let id: String?
    let error: Failure?
    let result: Result?

    // This stateless endpoint answers a legacy request with one SSE message.
    // Errors and newer protocol responses can also arrive as plain JSON.
    static func decode(_ data: Data, mime: String?, request: String) throws -> Output {
        let payload: Data
        if mime == "text/event-stream" {
            let lines = String(decoding: data, as: UTF8.self).split(whereSeparator: \.isNewline)
            let fields = lines.filter { $0.hasPrefix("data:") }
            guard fields.count == 1, let message = fields.first else { throw Problem.invalidResponse }
            payload = Data(message.dropFirst(5).utf8)
        } else {
            payload = data
        }
        return try JSONDecoder().decode(Self.self, from: payload).value(for: request)
    }

    func value(for request: String) throws -> Output {
        guard id == request else { throw Problem.invalidResponse }
        if let error { throw Problem(message: error.message) }
        guard let result else { throw Problem.invalidResponse }
        if result.isError == true {
            let text = result.content.first?.text ?? ""
            if let reason = try? JSONDecoder().decode(Refusal.self, from: Data(text.utf8)).error {
                if reason.outcomeUnknown { throw Problem(message: reason.message, code: "UNKNOWN") }
                if reason.code == "CONFLICT" { throw Problem.conflict }
                throw Problem(message: reason.message, code: reason.code)
            }
            throw Problem(message: "AgentSplit rejected the fields. Check the amounts and names.", code: "BAD_REQUEST")
        }
        guard let output = result.structuredContent else { throw Problem.invalidResponse }
        return output
    }
}

@MainActor protocol Transport {
    var writable: Bool { get }
    func send(_ request: URLRequest, write: Bool) async throws -> (Data, URLResponse)
}

@MainActor final class Server: Store {
    private let connection: any Transport
    var canWrite: Bool { connection.writable }

    init(connection: any Transport) { self.connection = connection }

    private func call<A: Encodable, R: Decodable>(_ name: String, _ arguments: A, write: Bool = false) async throws -> R {
        let id = newID()
        let request = ToolRequest<A>(id: id, params: .init(name: name, arguments: arguments))
        var http = URLRequest(url: Connection.resource, timeoutInterval: 25)
        http.httpMethod = "POST"
        http.setValue("application/json", forHTTPHeaderField: "Content-Type")
        http.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
        http.setValue("2025-06-18", forHTTPHeaderField: "MCP-Protocol-Version")
        http.httpBody = try JSONEncoder().encode(request)
        do {
            let (data, response) = try await connection.send(http, write: write)
            guard let http = response as? HTTPURLResponse else { throw Problem.invalidResponse }
            switch http.statusCode {
            case 401: throw Problem.expired
            case 403: throw Problem(message: "Check your access to AgentSplit and allow changes.", code: "FORBIDDEN")
            case 429: throw Problem(message: "Too many requests. Wait a minute and try again.", code: "LIMIT")
            case 200: break
            default: throw Problem(message: "AgentSplit returned HTTP \(http.statusCode). Please try again.")
            }
            return try ToolResponse<R>.decode(data, mime: http.mimeType, request: id)
        } catch {
            if write && ((error as? Problem)?.code ?? "").isEmpty {
                throw Problem(message: "Could not confirm the change. Check the saved entry before trying again.", code: "UNKNOWN")
            }
            throw error
        }
    }

    func reference() async throws -> Reference {
        try await call("get_reference_data", [String: String]())
    }

    func directory() async throws -> Directory {
        struct Groups: Decodable {
            struct Item: Decodable {
                struct Count: Decodable { let participants: Int }
                let id, name: String
                let _count: Count
            }
            let groups: [Item]
            let hasMore: Bool
            let nextCursor: Int
        }
        struct Balances: Decodable {
            struct Line: Decodable { let groupId, currencyCode, amount: String }
            let balances: [Line]
            let unboundGroupIds: [String]
        }
        var groups: [GroupSummary] = []
        var nets: [String: [Net]] = [:]
        var unbound = Set<String>()
        var cursor = 0
        repeat {
            let page: Groups = try await call("list_groups", ["cursor": cursor])
            // Scope each page to named groups. The unfiltered account total includes private expenses.
            if !page.groups.isEmpty {
                let scope = page.groups.map { ["groupId": $0.id] }
                let result: Balances = try await call("get_participant_balances", ["groups": scope])
                unbound.formUnion(result.unboundGroupIds)
                for item in page.groups where !groups.contains(where: { $0.id == item.id }) {
                    groups.append(GroupSummary(id: item.id, name: item.name, count: item._count.participants))
                    nets[item.id] = result.balances.filter { $0.groupId == item.id }
                        .map { Net(currencyCode: $0.currencyCode, amount: $0.amount) }
                }
            }
            if !page.hasMore { break }
            guard page.nextCursor > cursor else { throw Problem.invalidResponse }
            cursor = page.nextCursor
        } while true
        return Directory(groups: groups, nets: nets, unbound: unbound)
    }

    func group(_ id: String) async throws -> Group {
        struct Result: Decodable {
            struct Access: Decodable { let participantId: String? }
            struct Details: Decodable {
                let id, name, currencyCode: String
                let participants, deletedParticipants: [Person]
            }
            let group: Details
            let access: Access
        }
        let result: Result = try await call("get_group", ["groupId": id])
        let group = result.group
        return Group(id: group.id, name: group.name, currency: group.currencyCode, viewer: result.access.participantId,
                     people: group.participants + group.deletedParticipants)
    }

    func create(id: String, group: NewGroup) async throws {
        struct Input: Encodable { let groupId: String; let group: NewGroup }
        struct Result: Decodable { let groupId: String }
        let _: Result = try await call("create_group", Input(groupId: id, group: group), write: true)
    }

    func balances(_ id: String) async throws -> [Bucket] {
        struct Result: Decodable { let currencies: [Bucket] }
        let result: Result = try await call("get_balances", ["groupId": id])
        return result.currencies
    }

    func list(group: Group, cursor: Int, search: String, payments: Bool) async throws -> Page {
        struct Input: Encodable { let groupId: String; let cursor: Int; let filter: String?; let isReimbursement: Bool? }
        struct Result: Decodable { let expenses: [WireEntry]; let hasMore: Bool; let nextCursor: Int }
        let input = Input(groupId: group.id, cursor: cursor, filter: search.isEmpty ? nil : search, isReimbursement: payments ? true : nil)
        let result: Result = try await call("list_expenses", input)
        return Page(entries: try result.expenses.map { try $0.entry(in: group) }, next: result.hasMore ? result.nextCursor : nil)
    }

    func detail(group: Group, id: String) async throws -> Entry {
        struct Result: Decodable { let expense: WireEntry }
        let result: Result = try await call("get_expense", ["groupId": group.id, "expenseId": id])
        guard result.expense.id == id, result.expense.revision != nil else { throw Problem.invalidResponse }
        return try result.expense.entry(in: group)
    }

    private struct Written: Decodable { let expenseId: String; let revision: Int }

    func save(group: Group, entry: Entry, expense: ExpenseInput) async throws {
        struct Create: Encodable { let groupId, expenseId: String; let expense: ExpenseInput }
        struct Edit: Encodable { let groupId, expenseId: String; let expectedRevision: Int; let changes: ExpenseInput }
        // Omit documents and recurrence so the server keeps both on an edit.
        if let revision = entry.revision {
            let input = Edit(groupId: group.id, expenseId: entry.id, expectedRevision: revision, changes: expense)
            let _: Written = try await call("update_expense", input, write: true)
        } else {
            let input = Create(groupId: group.id, expenseId: entry.id, expense: expense)
            let _: Written = try await call("create_expense", input, write: true)
        }
    }

    func delete(group: Group, id: String, revision: Int) async throws {
        struct Input: Encodable { let groupId, expenseId: String; let expectedRevision: Int }
        let input = Input(groupId: group.id, expenseId: id, expectedRevision: revision)
        let _: Written = try await call("delete_expense", input, write: true)
    }
}
