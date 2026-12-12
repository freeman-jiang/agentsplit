import SwiftUI

enum SelectionMode: String, Identifiable {
    case payers, shares
    var id: String { rawValue }
}

struct SplitEditor: View {
    let reference: Reference
    let group: Group
    let people: [Person]
    let mode: SelectionMode
    @State var draft: Draft
    let apply: (Draft) -> Void
    @FocusState private var focused: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var size

    private var shares: Bool { mode == .shares }
    private var all: Bool { draft.selected == Set(people.map(\.id)) }

    var body: some View {
        let result = try? Ledger.evaluate(draft, group: group)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if !draft.amount.isEmpty {
                        Text(reference.money(draft.amount, draft.currency) + " " + draft.currency)
                            .font(.title2.bold()).monospacedDigit()
                    }
                    if shares {
                        splitOptions
                    } else {
                        Toggle("Several people paid", isOn: $draft.multiple).tint(.ink)
                    }
                    VStack(spacing: 0) {
                        ForEach(people) { person in
                            if person.id != people.first?.id { Divider().padding(.leading, 14) }
                            row(person, portion: result?.portions[person.id])
                        }
                    }.panel(0)
                    if shares && draft.splitMode == .amount {
                        Text("Leave amounts blank to split the rest evenly.").font(.footnote).foregroundStyle(Color.muted)
                    }
                    if !draft.amount.isEmpty, let issue = result?.splitIssue {
                        Text(issue).foregroundStyle(Color.owe).font(.callout)
                    }
                    if result == nil { Text("Split unavailable").foregroundStyle(Color.owe) }
                }.padding(18)
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(shares ? "Paid for" : "Paid by").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { apply(draft); dismiss() }
                        .disabled(shares && draft.selected.isEmpty).accessibilityIdentifier("applySplit")
                }
                ToolbarItemGroup(placement: .keyboard) {
                    if draft.amount.hasPrefix("-"), let id = focused, !shares || draft.splitMode == .amount {
                        Button("−/+") {
                            let field = value(id)
                            if field.wrappedValue.hasPrefix("-") { field.wrappedValue.removeFirst() }
                            else { field.wrappedValue = "-" + field.wrappedValue }
                        }.accessibilityLabel("Change sign")
                    }
                    Spacer()
                    Button("Hide keyboard") { focused = nil }
                }
            }
        }.presentationDetents([.large])
    }

    private var splitOptions: some View {
        VStack(spacing: 12) {
            Picker("Split mode", selection: $draft.splitMode) {
                ForEach(Split.allCases) { split in Text(split.label).tag(split) }
            }.pickerStyle(.segmented)
            .onChange(of: draft.splitMode) { _, mode in
                draft.weights = mode == .shares ? Dictionary(uniqueKeysWithValues: people.map { ($0.id, "1") }) : [:]
            }
            HStack {
                Text("\(draft.selected.count) of \(people.count) selected").foregroundStyle(Color.muted)
                Spacer()
                Button(all ? "Select none" : "Select all") {
                    draft.selected = all ? [] : Set(people.map(\.id))
                }.frame(minHeight: 44)
            }.font(.subheadline)
        }
    }

    private func value(_ id: String) -> Binding<String> {
        let values = shares ? $draft.weights : $draft.payerAmounts
        return Binding(get: { values.wrappedValue[id] ?? "" }, set: { values.wrappedValue[id] = $0 })
    }

    private func row(_ person: Person, portion: String?) -> some View {
        let id = person.id
        let selected = shares ? draft.selected.contains(id) : draft.multiple ? !(draft.payerAmounts[id] ?? "").isEmpty : draft.payer == id
        let editable = shares ? selected && draft.splitMode != .evenly : draft.multiple
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
        return layout {
            Button {
                if shares {
                    if selected { draft.selected.remove(id) } else { draft.selected.insert(id) }
                } else if draft.multiple {
                    focused = id
                } else {
                    draft.payer = id
                    apply(draft)
                    dismiss()
                }
            } label: {
                HStack(spacing: 10) {
                    if shares || !draft.multiple {
                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                            .font(.title3).foregroundStyle(selected ? Color.ink : .secondary)
                    }
                    if !size.isAccessibilitySize { Initial(person: person) }
                    Text(group.name(id)).font(.body.weight(.medium))
                    Spacer(minLength: 0)
                }.frame(minHeight: 48).contentShape(Rectangle())
            }.buttonStyle(.plain)
                .accessibilityLabel(group.name(id)).accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("person-" + id)
            if editable {
                VStack(alignment: .trailing, spacing: 2) {
                    let placeholder = shares && draft.splitMode == .amount ? (portion ?? "Auto") : "0"
                    HStack(spacing: 4) {
                        TextField(placeholder, text: value(id).decimalInput)
                            .focused($focused, equals: id).multilineTextAlignment(.trailing)
                            .keyboardType(.decimalPad).monospacedDigit()
                            .accessibilityLabel(group.name(id) + " " + (shares ? draft.splitMode.label : "paid"))
                            .accessibilityIdentifier("value-" + id)
                        if shares && draft.splitMode == .percentage { Text("%") }
                    }.padding(.horizontal, 10).frame(width: 108, height: 44).background(Color.wash, in: RoundedRectangle(cornerRadius: 10))
                    if let portion, shares && draft.splitMode != .amount {
                        Text(reference.money(portion, draft.currency)).font(.footnote).foregroundStyle(Color.muted)
                    }
                }
            } else if shares && selected, let portion {
                Text(reference.money(portion, draft.currency)).monospacedDigit().fontWeight(.medium)
            }
        }.padding(.horizontal, 14).padding(.vertical, 8)
    }
}
