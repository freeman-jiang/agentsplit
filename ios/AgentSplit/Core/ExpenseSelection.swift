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

    static func initial(_ groups: [Api.DirectoryGroup], recent: String?, hasMore: Bool = false) -> String? {
        // A refresh puts the directory back on page one. Recheck a recent group
        // from a later page with groups.get before showing any of its people.
        if hasMore, !groups.isEmpty, let recent { return recent }
        return groups.first { $0.id == recent }?.id ?? groups.first?.id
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

/// A failed next page belongs beside the button that asked for it. The first
/// page, including its balances and the retry offset, stays on both screens.
enum DirectoryPaging {
    case idle, refreshing, loading, failed(String)

    var busy: Bool {
        switch self {
        case .refreshing, .loading: true
        case .idle, .failed: false
        }
    }

    var failure: String? {
        if case .failed(let message) = self { return message }
        return nil
    }

    enum Page {
        case loaded(Api.Directory)
        case failed(String)

        func apply(to current: inout Api.Directory) -> DirectoryPaging {
            switch self {
            case .loaded(let page):
                let known = Set(current.groups.map(\.id))
                current.groups += page.groups.filter { !known.contains($0.id) }
                current.nextOffset = page.nextOffset
                return .idle
            case .failed(let message):
                return .failed(message)
            }
        }
    }

    @MainActor static func read(from offset: Int, client: Client) async -> Page {
        do { return .loaded(try await client.call(Api.Rpc.GroupsDirectory.self, .init(offset: offset))) }
        catch { return .failed(error.localizedDescription) }
    }
}
