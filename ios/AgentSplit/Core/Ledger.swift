import Foundation
import JavaScriptCore

/// The web client's own rules (Ledger.js, built from scripts/ios-ledger.ts):
/// the expense and payment forms, the split preview, money and net texts,
/// and error texts. Only JSON crosses the boundary; Bridge.Calls types each call.
@MainActor enum Ledger {
    struct BridgeFailure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private static let loaded: Result<JSContext, BridgeFailure> = {
        guard let url = Bundle.main.url(forResource: "Ledger", withExtension: "js"),
              let program = try? String(contentsOf: url, encoding: .utf8) else {
            return .failure(BridgeFailure(message: "Ledger.js is missing from the app."))
        }
        guard let context = JSContext() else { return .failure(BridgeFailure(message: "JavaScriptCore did not start.")) }
        context.setObject(SplitDefaults.storage(in: context), forKeyedSubscript: "localStorage" as NSString)
        context.evaluateScript(program)
        if let exception = context.exception {
            return .failure(BridgeFailure(message: "Ledger.js failed to load: \(exception)"))
        }
        return .success(context)
    }()

    static func run<C: BridgeCall>(_ call: C.Type, _ input: C.Input) throws -> C.Output {
        let context = try loaded.get()
        let argument = String(decoding: try JSONEncoder().encode(input), as: UTF8.self)
        context.exception = nil
        let result = context.objectForKeyedSubscript("AgentSplit")?.invokeMethod("call", withArguments: [C.tag, argument])
        if let exception = context.exception {
            context.exception = nil
            throw BridgeFailure(message: "\(C.tag) failed: \(exception)")
        }
        guard let result, result.isString, let json = result.toString() else { throw BridgeFailure(message: "\(C.tag) gave no answer.") }
        return try JSONDecoder().decode(C.Output.self, from: Data(json.utf8))
    }

    static func run<C: BridgeCall>(_ call: C.Type) throws -> C.Output where C.Input == Api.NoPayload {
        try run(call, Api.NoPayload())
    }

    /// A call that cannot fail for any input the screens send. The bundle is part of
    /// the app and the unit tests run every call, so a failure is a defect: it stops the app.
    static func must<C: BridgeCall>(_ call: C.Type, _ input: C.Input) -> C.Output {
        do { return try run(call, input) } catch { fatalError("Bridge call \(C.tag) failed: \(error)") }
    }
}

/// The web form keeps a group's default split in localStorage, in v1's format.
/// The app keeps the same keys and values in its own defaults.
private enum SplitDefaults {
    static let prefix = "localStorage."

    static func storage(in context: JSContext) -> JSValue {
        let storage = JSValue(newObjectIn: context)!
        let get: @convention(block) (String) -> JSValue = { key in
            let current = JSContext.current()!
            if let value = UserDefaults.standard.string(forKey: prefix + key) { return JSValue(object: value, in: current) }
            return JSValue(nullIn: current)
        }
        let set: @convention(block) (String, String) -> Void = { key, value in UserDefaults.standard.set(value, forKey: prefix + key) }
        let remove: @convention(block) (String) -> Void = { key in UserDefaults.standard.removeObject(forKey: prefix + key) }
        storage.setObject(get, forKeyedSubscript: "getItem" as NSString)
        storage.setObject(set, forKeyedSubscript: "setItem" as NSString)
        storage.setObject(remove, forKeyedSubscript: "removeItem" as NSString)
        return storage
    }
}

/// The rules this app's bundle can edit. A newer server can send others: the
/// app shows those entries, but does not offer or edit them.
@MainActor enum Supported {
    static let rules = Ledger.must(Bridge.Calls.Supported.self, Api.NoPayload())

    /// Whether the editor knows every rule of the entry: its kind, split mode and repeat rule.
    static func edits(_ expense: Api.Expense) -> Bool {
        rules.kinds.contains(expense.kind) && rules.splitModes.contains(expense.splitMode) && rules.recurrences.contains(expense.recurrence)
    }
}

/// Texts that the web client computes, for the screens.
@MainActor enum Words {

    static func money(_ amount: String, _ currency: Api.CurrencyCode) -> String {
        Ledger.must(Bridge.Calls.Money.self, .init(amount: amount, currency: currency))
    }

    /// The phone's decimal separator, which the numeric fields show and the rules' messages name.
    static var separator: String { Locale.current.decimalSeparator ?? "." }

    /// A numeric field's text with the period and the phone's decimal separator swapped. Its own inverse:
    /// it turns the form state into what the field shows, and what the field shows into the form state.
    static func entry(_ text: String) -> String {
        Ledger.must(Bridge.Calls.EntryText.self, .init(text: text, separator: separator))
    }

    static func net(_ net: String, you: Bool) -> Bridge.Calls.Net.Output {
        Ledger.must(Bridge.Calls.Net.self, .init(net: net, person: you ? .you : .them))
    }

    static func day(_ date: String) -> String {
        Ledger.must(Bridge.Calls.Day.self, .init(date: date))
    }

    static func month(_ month: String, style: Bridge.Calls.Month.Input.Style = .long) -> String {
        Ledger.must(Bridge.Calls.Month.self, .init(month: month, style: style))
    }

    static func title(_ title: String, vendor: String?) -> String {
        Ledger.must(Bridge.Calls.Title.self, .init(title: title, vendor: vendor))
    }

    static func today() -> Bridge.Calls.Today.Output {
        Ledger.must(Bridge.Calls.Today.self, Api.NoPayload())
    }
}
