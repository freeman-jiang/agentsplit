import SwiftUI

extension Color {
    static let ink = Color(uiColor: .label)
    static let paper = Color(uiColor: .systemBackground)
    static let wash = Color(uiColor: .secondarySystemBackground)
    static let muted = Color(uiColor: UIColor { traits in
        UIColor(white: traits.userInterfaceStyle == .dark ? 0.68 : 0.40, alpha: 1)
    })
    static let rule = Color(uiColor: .opaqueSeparator).opacity(0.52)
    static let owed = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.33, green: 0.80, blue: 0.50, alpha: 1)
            : UIColor(red: 0.10, green: 0.47, blue: 0.25, alpha: 1)
    })
    static let owe = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 1, green: 0.44, blue: 0.41, alpha: 1)
            : UIColor(red: 0.78, green: 0.13, blue: 0.09, alpha: 1)
    })
}

extension Color {
    /// A net balance's tone: zero is muted, a debt red, a credit green (NET_CLASS).
    static func tone(_ tone: Bridge.Calls.Net.Output.Tone) -> Color {
        switch tone {
        case .owe: .owe
        case .owed: .owed
        default: .secondary
        }
    }
}

extension Font {
    static func display(_ size: CGFloat = 34) -> Font {
        .custom("GeistSerif-Regular", size: size, relativeTo: .title)
    }
}

/// A figure's place in the type hierarchy (docs/NUMBERS.md). Each role is a text style
/// of the system font, so figures follow Dynamic Type and keep the system's
/// size-specific tracking; no figure sets its own tracking.
enum Figure {
    /// The one amount a screen is about: the balance on Home and in a group, the Stats total.
    case hero
    /// An entry's amount under its title.
    case title
    /// An amount being typed.
    case field
    /// The figure that leads a row or a line: the viewer's share, a suggested payment, a net line.
    case lead
    /// A figure in the style of the text around it: lists, columns and secondary lines.
    case inline

    var font: Font? {
        switch self {
        case .hero: .title.weight(.semibold)
        case .title: .title2.weight(.semibold)
        case .field: .title3.weight(.semibold)
        case .lead: .headline
        case .inline: nil
        }
    }
}

extension Text {
    /// Sets a figure in tabular digits, so figures line up in columns and hold still as
    /// they change. Text's own modifiers, so a font set on the text keeps the digits.
    func figure(_ role: Figure = .inline) -> Text {
        if let font = role.font { return self.font(font.monospacedDigit()) }
        return monospacedDigit()
    }
}

extension View {
    /// The same for a view that holds figures, such as a text field for an amount. The font
    /// carries the tabular digits itself, because a text field reads only the font; an
    /// inline figure takes the font around it.
    func figure(_ role: Figure = .inline) -> some View {
        transformEnvironment(\.font) { font in
            font = (role.font ?? font ?? .body).monospacedDigit()
        }
    }

    func panel(_ inset: CGFloat = 16) -> some View {
        padding(inset)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.paper, in: RoundedRectangle(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Color.rule, lineWidth: 1))
    }

    func eyebrow() -> some View {
        font(.caption.weight(.medium)).tracking(0.65).textCase(.uppercase)
            .foregroundStyle(Color.muted).accessibilityAddTraits(.isHeader)
    }

    func fieldRow() -> some View {
        frame(minHeight: 52).padding(.horizontal, 15).contentShape(Rectangle())
    }
}

struct Pill: ButtonStyle {
    var filled = true
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.subheadline.weight(.semibold))
            .foregroundStyle(filled ? Color.paper : .ink)
            .padding(.horizontal, 16).frame(minHeight: 44)
            .background(filled ? Color.ink : .paper, in: Capsule())
            .overlay(Capsule().strokeBorder(filled ? Color.clear : .rule))
            .opacity(enabled ? (configuration.isPressed ? 0.62 : 1) : 0.4)
    }
}

struct Mark: View {
    var height: CGFloat = 28
    var body: some View {
        HStack(spacing: 7) {
            Image("Mark").resizable().scaledToFit().frame(width: height, height: height).accessibilityHidden(true)
            Text("AgentSplit").font(.display(height * 0.79)).lineLimit(1).minimumScaleFactor(0.7)
        }
    }
}

struct Initial: View {
    let name: String
    var body: some View {
        Text(name.prefix(1).uppercased()).font(.subheadline.weight(.medium))
            .frame(width: 36, height: 36).background(Color.wash, in: Circle()).accessibilityHidden(true)
    }
}

struct Retry: View {
    let message: String
    let action: () -> Void
    var body: some View {
        VStack(spacing: 14) {
            Text(message).font(.callout).multilineTextAlignment(.center)
            Button("Try again", systemImage: "arrow.clockwise", action: action).buttonStyle(Pill(filled: false))
        }.frame(maxWidth: .infinity).padding()
    }
}

/** One net balance: "You owe · USD  $12.30". */
struct NetLine: View {
    let net: String
    let currency: Api.CurrencyCode
    var you = true
    var large = false
    @Environment(\.dynamicTypeSize) private var size
    var body: some View {
        let words = Words.net(net, you: you)
        let labelText = words.label + " · " + currency.rawValue
        let amountText = Words.money(words.magnitude, currency)
        let label = Text(labelText).font(.subheadline).foregroundStyle(Color.muted)
        let amount = Text(amountText)
            .figure(large ? .hero : .lead).foregroundStyle(Color.tone(words.tone))
            .lineLimit(1).minimumScaleFactor(0.65)
        Group {
            if large {
                // A total leads with its amount at the leading edge, and its label sits under it, as on the web.
                VStack(alignment: .leading, spacing: 2) { amount; label }
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else if size.isAccessibilitySize {
                VStack(alignment: .leading) { label; amount }
            } else {
                HStack(alignment: .firstTextBaseline) { label; Spacer(minLength: 0); amount }
            }
        }
        // VoiceOver reads the label first in every layout: the amount has no sign.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(labelText + ", " + amountText)
    }
}

struct CurrencyChoice: View {
    let currencies: [Api.Reference.Currency]
    @Binding var code: Api.CurrencyCode
    @State private var showing = false
    @State private var query = ""

    var body: some View {
        Button {
            query = ""
            showing = true
        } label: {
            HStack(spacing: 6) {
                Text(code.rawValue).font(.subheadline.weight(.semibold))
                Image(systemName: "chevron.down").font(.caption2.weight(.bold))
            }.padding(.horizontal, 14).frame(minHeight: 44).background(Color.wash, in: Capsule())
        }.buttonStyle(.plain).accessibilityLabel("Currency").accessibilityValue(code.rawValue).accessibilityIdentifier("currency")
        .sheet(isPresented: $showing) {
            NavigationStack {
                List(currencies.filter {
                    query.isEmpty || "\($0.code.rawValue) \($0.name)".localizedCaseInsensitiveContains(query)
                }, id: \.code) { item in
                    Button {
                        code = item.code
                        showing = false
                    } label: {
                        HStack {
                            Text(item.code.rawValue).fontWeight(.medium)
                            Text(item.name).foregroundStyle(Color.muted)
                            Spacer()
                            if code == item.code { Image(systemName: "checkmark") }
                        }.frame(minHeight: 36)
                    }.accessibilityAddTraits(code == item.code ? .isSelected : [])
                }
                .searchable(text: $query, prompt: "Search currencies")
                .navigationTitle("Currency").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { showing = false } } }
            }
        }
    }
}

/** A failure under a form, or nothing. */
struct Problem: View {
    let message: String?
    var body: some View {
        if let message {
            Label(message, systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(Color.owe)
                .frame(maxWidth: .infinity, alignment: .leading).accessibilityIdentifier("problem")
        }
    }
}

extension Binding where Value == String {
    /// The server accepts a period only, so a comma typed as the decimal separator becomes one.
    var decimalInput: Binding<String> {
        let separator = Locale.current.decimalSeparator ?? "."
        return Binding(get: { wrappedValue.replacingOccurrences(of: ".", with: separator) }, set: { text in
            var value = text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: separator, with: ".")
            if value.hasPrefix(".") { value = "0" + value }
            wrappedValue = value
        })
    }
}

extension Double {
    /// A count or an ID that the contract sends as a JSON number.
    var whole: Int { Int(self) }
}
