import SwiftUI

struct MoreGroups: View {
    let paging: DirectoryPaging
    let action: () -> Void

    var body: some View {
        if let message = paging.failure { Problem(message: message) }
        Button(paging.busy ? "Loading…" : "Show more groups", action: action)
            .disabled(paging.busy).accessibilityIdentifier("moreGroups")
    }
}

/// The group row stays in the same place while the editor changes people.
struct ExpenseGroupChoice: View {
    let groups: [Api.DirectoryGroup]
    let selected: String
    let selectedName: String
    let more: (() -> Void)?
    let paging: DirectoryPaging
    let choose: (String) -> Void

    var body: some View {
        Section {
            Picker("Group", selection: Binding(get: { selected }, set: choose)) {
                if !groups.contains(where: { $0.id == selected }) {
                    Text(selectedName).tag(selected)
                }
                ForEach(groups) { group in Text(group.name).tag(group.id) }
            }
            .pickerStyle(.menu).accessibilityIdentifier("expenseGroup")
            if let more {
                MoreGroups(paging: paging, action: more)
            }
        }
    }
}

/// A single create ID survives group switches, even if an earlier save lost its reply.
struct HomeExpense: View {
    let directory: Api.Directory
    let paging: DirectoryPaging
    let more: (Int) async -> Void
    @State var selection: ExpenseSelection
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var expenseId = newRecordID()
    @State private var details: ExpenseDetails?
    @State private var notice: String?

    var body: some View {
        let request = selection.request
        Group {
            if let group = selection.group, group.participants.contains(where: { $0.deletedAt == nil }) {
                let host = EditorHost(reloading: false, reload: {}, alreadySaved: { _ in
                    app.changed()
                    notice = EntryEditor.alreadySaved(after: .newExpense).text
                })
                ExpenseEditor(group: group, detail: nil, host: host, expenseId: expenseId, details: details, choice: choice)
                    .id(request.generation)
            } else {
                NavigationStack {
                    Form {
                        choice(nil)
                        if let failure = selection.failure {
                            Retry(message: failure) { selection.select(request.id) }
                        } else if selection.group != nil {
                            Text("Add someone in group settings or choose another group.")
                        } else {
                            ProgressView("Loading group…")
                        }
                    }
                    .navigationTitle("Add expense").navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
                }
            }
        }
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
            Button("OK") { dismiss() }
        }
        .task(id: request) {
            guard request == selection.request else { return }
            let result: Result<Api.Group, Error>
            do { result = .success(try await selection.read(app.client)) }
            catch { result = .failure(error) }
            if !Task.isCancelled { selection.finish(request, with: result) }
        }
    }

    private func choice(_ state: Bridge.FormState?) -> ExpenseGroupChoice {
        let next: (() -> Void)? = directory.nextOffset.map { offset in
            { Task { await more(Int(offset)) } }
        }
        let name = selection.group?.name ?? (selection.failure == nil ? "Loading…" : "Group unavailable")
        return ExpenseGroupChoice(groups: directory.groups, selected: selection.request.id, selectedName: name, more: next, paging: paging) { id in
            guard id != selection.request.id else { return }
            if let state { details = ExpenseDetails(state) }
            selection.select(id)
        }
    }
}

/// Only these fields travel with the draft. All people, amounts per person,
/// currency and split defaults come from a new form for the destination.
struct ExpenseDetails {
    let title, amount, expenseDate, vendor, notes: String
    let categoryId: Double

    init(_ state: Bridge.FormState) {
        title = state.title
        amount = state.amount
        expenseDate = state.expenseDate
        vendor = state.vendor
        notes = state.notes
        categoryId = state.categoryId
    }

    func apply(to state: inout Bridge.FormState) {
        state.title = title
        state.amount = amount
        state.expenseDate = expenseDate
        state.vendor = vendor
        state.notes = notes
        state.categoryId = categoryId
    }
}
