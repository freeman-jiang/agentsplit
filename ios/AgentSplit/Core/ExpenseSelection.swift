import Foundation

/// Only the current request may supply people for a new expense. Even a switch
/// from A to B and back to A must ignore the first answer for A.
struct ExpenseSelection {
    struct Request: Equatable {
        let id: String
        let generation: Int
    }
    private enum State {
        case loading
        case ready(Api.Group)
        case failed(String)
    }

    private(set) var request: Request
    private var state = State.loading

    static func initial(_ groups: [Api.DirectoryGroup], recent: String?) -> String? {
        groups.first { $0.id == recent }?.id ?? groups.first?.id
    }

    init(_ id: String) { request = Request(id: id, generation: 0) }

    var group: Api.Group? {
        if case .ready(let group) = state { return group }
        return nil
    }

    var failure: String? {
        if case .failed(let message) = state { return message }
        return nil
    }

    mutating func select(_ id: String) {
        request = Request(id: id, generation: request.generation + 1)
        state = .loading
    }

    @MainActor func read(_ client: Client) async throws -> Api.Group {
        try await client.call(Api.Rpc.GroupsGet.self, .init(groupId: request.id))
    }

    mutating func finish(_ source: Request, with result: Result<Api.Group, Error>) {
        guard source == request, case .loading = state else { return }
        switch result {
        case .success(let group) where group.id == source.id: state = .ready(group)
        case .success: state = .failed("Could not load this group.")
        case .failure(let error): state = .failed(error.localizedDescription)
        }
    }
}
