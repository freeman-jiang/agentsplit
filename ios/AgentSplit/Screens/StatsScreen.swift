import Charts
import SwiftUI

/// A group's spending in one currency (stats.overview): the totals, each month,
/// each category and each person, as the web's stats page summarizes them.
struct StatsScreen: View {
    let group: Api.Group
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var currency: Api.CurrencyCode?
    @State private var stats: Api.StatsOverview?
    @State private var failure: String?

    /// One bar a month. The bar's key is the month ("2026-01"), so the same month of two years stays two bars; only its axis label is short.
    struct Bar: Identifiable, Equatable {
        let id: String
        let total: Double
    }

    static func bars(_ months: [Api.StatsOverview.Month]) -> [Bar] {
        months.map { Bar(id: $0.month, total: Double($0.total) ?? 0) }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let failure {
                        Retry(message: failure) { Task { await load() } }
                    } else if let stats {
                        content(stats)
                    } else {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                    }
                }.padding(16)
            }
            .navigationTitle("Stats").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
            .task(id: currency) { await load() }
        }
    }

    private func content(_ stats: Api.StatsOverview) -> some View {
        let code = stats.currency
        return VStack(alignment: .leading, spacing: 18) {
            if stats.currencies.count > 1 {
                Picker("Currency", selection: Binding(get: { currency ?? code }, set: { currency = $0 })) {
                    ForEach(stats.currencies, id: \.self) { Text($0.rawValue).tag($0) }
                }.pickerStyle(.segmented)
            }
            VStack(alignment: .leading, spacing: 6) {
                Text("Total spent").eyebrow()
                Text(Words.money(stats.total, code)).figure(.hero).accessibilityIdentifier("statsTotal")
                // Only the amount is a figure: the count is part of the sentence.
                Text("\(stats.summary.count.whole) expenses · average \(Text(Words.money(stats.summary.average, code)).figure())").foregroundStyle(Color.muted)
                if let paid = stats.yourPaid, let share = stats.yourShare {
                    Text("You paid \(Words.money(paid, code)) · your share \(Words.money(share, code))").font(.sans(.subheadline)).figure()
                }
                if let largest = stats.summary.largest {
                    Text("Largest: \(largest.title), \(Text(Words.money(largest.amount, code)).figure())").font(.sans(.subheadline)).foregroundStyle(Color.muted)
                }
            }.panel()
            if !stats.months.isEmpty {
                VStack(alignment: .leading, spacing: 9) {
                    Text("Each month").eyebrow()
                    Chart(Self.bars(stats.months)) { bar in
                        BarMark(x: .value("Month", bar.id), y: .value("Total", bar.total))
                            .foregroundStyle(Color.ink.opacity(0.75))
                    }
                    // Swift Charts sets the system font on axis labels, so each label names its font.
                    .chartXAxis {
                        AxisMarks { value in
                            AxisValueLabel { if let key = value.as(String.self) { Text(Words.month(key, style: .short)) } }
                                .font(.sans(.caption2))
                        }
                    }
                    .chartYAxis {
                        AxisMarks { _ in
                            AxisGridLine()
                            AxisTick()
                            AxisValueLabel().font(.sans(.caption2))
                        }
                    }
                    .frame(height: 180)
                    .accessibilityLabel("Spending each month")
                }.panel()
            }
            if !stats.categories.isEmpty {
                VStack(alignment: .leading, spacing: 9) {
                    Text("Categories").eyebrow()
                    ForEach(stats.categories, id: \.categoryId) { category in
                        HStack {
                            Text(category.name)
                            Spacer()
                            Text("\(Int(category.percent.rounded()))%").figure().foregroundStyle(Color.muted)
                            Text(Words.money(category.total, code)).figure().frame(minWidth: 90, alignment: .trailing)
                        }.font(.sans(.subheadline)).accessibilityElement(children: .combine)
                    }
                }.panel()
            }
            if !stats.participants.isEmpty {
                VStack(alignment: .leading, spacing: 9) {
                    Text("People").eyebrow()
                    ForEach(stats.participants, id: \.participantId) { person in
                        HStack {
                            Text(person.deletedAt == nil ? person.name : "\(person.name) (deleted)")
                            Spacer()
                            VStack(alignment: .trailing) {
                                Text("Paid \(Words.money(person.paid, code))").figure()
                                Text("Share \(Words.money(person.share, code))").font(.sans(.caption)).figure().foregroundStyle(Color.muted)
                            }
                        }.font(.sans(.subheadline)).accessibilityElement(children: .combine)
                    }
                }.panel()
            }
        }
    }

    private func load() async {
        do {
            stats = try await app.client.call(Api.Rpc.StatsOverview.self, .init(groupId: group.id, currency: currency, today: Words.today().local))
            failure = nil
        } catch {
            failure = error.localizedDescription
        }
    }
}
