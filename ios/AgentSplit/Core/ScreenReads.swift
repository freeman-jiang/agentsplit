enum GroupTab: String, CaseIterable, Sendable {
    case expenses = "Expenses", payments = "Payments", balances = "Balances", log = "Log"
}

extension Api.Rpc.ExpensesList.Payload {
    static func first(groupId: String, kind: Api.ExpenseKind?, search: String = "") -> Self {
        var filter = Api.ExpenseFilter(sort: .date)
        if !search.isEmpty { filter.search = search }
        filter.kind = kind
        return .init(groupId: groupId, filter: filter, limit: Limits.expensePage)
    }
}

extension Client {
    struct HomeRead: Sendable {
        let directory: Reply<Api.Rpc.GroupsDirectory>
        let balances: Reply<Api.Rpc.FeedBalances>
    }

    private func readHome() async -> HomeRead {
        async let groups = prepare(Api.Rpc.GroupsDirectory.self, .init(offset: 0))
        async let balances = prepare(Api.Rpc.FeedBalances.self, .init())
        return await HomeRead(directory: groups, balances: balances)
    }

    func startSession() async throws -> (Api.Me, Api.Reference)? {
        // A signed-out answer wins even if the other reads failed. Only Home decodes
        // its replies, after the app has installed the session and currency checks.
        async let reference = call(Api.Rpc.ReferenceGet.self)
        async let home = readHome()
        guard let me = try await call(Api.Rpc.SessionMe.self) else { return nil }
        let loaded = try await reference
        firstHome = await home
        return (me, loaded)
    }

    func home(changes: Int) async throws -> (Api.Directory, Api.AccountBalances) {
        let first = firstHome
        firstHome = nil
        let read: HomeRead
        if let first, changes == 0 { read = first } else { read = await readHome() }
        async let groups = decode(read.directory)
        async let balances = decode(read.balances)
        return try await (groups, balances)
    }

    enum FirstPage: Sendable {
        case entries(Reply<Api.Rpc.ExpensesList>)
        case log(Reply<Api.Rpc.HistoryActivities>)
    }

    private func page(groupId: String, tab: GroupTab?) async -> FirstPage? {
        switch tab {
        case .expenses, .payments:
            return await .entries(prepare(Api.Rpc.ExpensesList.self, .first(groupId: groupId, kind: tab == .payments ? .payment : nil)))
        case .log:
            return await .log(prepare(Api.Rpc.HistoryActivities.self, .init(groupId: groupId, limit: Limits.logPage)))
        case .balances, nil:
            return nil
        }
    }

    func group(_ groupId: String, opening tab: GroupTab?) async throws -> (Api.Group, [Api.CurrencyBalances], FirstPage?) {
        async let loaded = call(Api.Rpc.GroupsGet.self, .init(groupId: groupId))
        async let sums = call(Api.Rpc.BalancesList.self, .init(groupId: groupId))
        async let first = page(groupId: groupId, tab: tab)
        return try await (loaded, sums.currencies, first)
    }

    func entries(_ request: Api.Rpc.ExpensesList.Payload, first: FirstPage?) async throws -> Api.ExpensePage {
        if case .entries(let reply) = first, reply.payload == request { return try await decode(reply) }
        return try await call(Api.Rpc.ExpensesList.self, request)
    }

    func activities(_ request: Api.Rpc.HistoryActivities.Payload, first: FirstPage?) async throws -> Api.ActivityPage {
        if case .log(let reply) = first, reply.payload == request { return try await decode(reply) }
        return try await call(Api.Rpc.HistoryActivities.self, request)
    }
}
