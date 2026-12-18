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

/// Geist Sans, the web's text face, in the weights that the app uses. The files are the
/// unchanged faces of the geist@1.9.0 package (OFL.txt), listed in UIAppFonts. Each case is
/// a face's PostScript name, so each weight opens its own file: the static faces carry
/// different family names, so a weight modifier on a custom font may not find them.
enum Geist: String, CaseIterable {
    case regular = "Geist-Regular"
    case medium = "Geist-Medium"
    case semibold = "Geist-SemiBold"
    case bold = "Geist-Bold"
}

extension Font.TextStyle {
    /// The same style in UIKit.
    var uiKit: UIFont.TextStyle {
        switch self {
        case .largeTitle: .largeTitle
        case .title: .title1
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .body: .body
        case .callout: .callout
        case .subheadline: .subheadline
        case .footnote: .footnote
        case .caption: .caption1
        case .caption2: .caption2
        @unknown default: .body
        }
    }

    /// The style's own weight: Headline is the one bold style.
    var face: Geist { self == .headline ? .semibold : .regular }
}

extension UIFont.TextStyle {
    /// The style's size at the default text size (Large), as the system font has it. A Geist
    /// font of this size scales with Dynamic Type as the style does.
    var defaultSize: CGFloat { Self.defaultSizes[self] ?? Self.size(of: self) }

    /// A style that a later iOS adds maps to Body, as Body does, so a repeated style keeps one size.
    private static let defaultSizes = Dictionary(Font.TextStyle.allCases.map { ($0.uiKit, size(of: $0.uiKit)) }, uniquingKeysWith: { first, _ in first })

    private static func size(of style: UIFont.TextStyle) -> CGFloat {
        UIFont.preferredFont(forTextStyle: style, compatibleWith: UITraitCollection(preferredContentSizeCategory: .large)).pointSize
    }
}

extension Font {
    /// The one way the app sets text: a text style in Geist Sans, in the style's weight or another face.
    /// A size other than the style's own still scales with Dynamic Type as the style does.
    static func sans(_ style: Font.TextStyle, _ face: Geist? = nil, size: CGFloat? = nil) -> Font {
        .custom((face ?? style.face).rawValue, size: size ?? style.uiKit.defaultSize, relativeTo: style)
    }

    /// Geist Serif, for titles and the wordmark, as on the web.
    static func display(_ size: CGFloat = 34) -> Font {
        .custom("GeistSerif-Regular", size: size, relativeTo: .title)
    }
}

extension UIFont {
    /// The same for the text that UIKit draws: a text style in a face of Geist Sans, scaled to the
    /// text size, and at most `maximum` points where the control has a fixed height.
    /// The tests and the packager check that every face is in the app, so a missing face is a broken build.
    static func sans(_ style: UIFont.TextStyle, _ face: Geist, maximum: CGFloat? = nil) -> UIFont {
        guard let font = UIFont(name: face.rawValue, size: style.defaultSize) else { fatalError("The app has no \(face.rawValue) font.") }
        let metrics = UIFontMetrics(forTextStyle: style)
        return maximum.map { metrics.scaledFont(for: font, maximumPointSize: $0) } ?? metrics.scaledFont(for: font)
    }
}

/// Sets Geist Sans on the text that UIKit draws for SwiftUI: navigation bar titles and buttons,
/// segmented pickers and the search field. Alerts, dialogs, menus, the keyboard and Apple's sign-in
/// button keep the system font, because the system draws them. The bars and the pickers have a
/// fixed height, so their text grows with the text size only up to a cap.
/// UIKit applies these settings only to the controls that it makes after the call. So the app
/// calls adoptGeistInUIKit() again when the text size changes.
@MainActor func adoptGeistInUIKit() {
    let bar = UINavigationBarAppearance()
    bar.titleTextAttributes = [.font: UIFont.sans(.headline, .semibold, maximum: 22)]
    bar.largeTitleTextAttributes = [.font: UIFont.sans(.largeTitle, .bold, maximum: 44)]
    // The bar buttons that UIKit draws, such as the back button. A SwiftUI toolbar button takes the
    // font around it, and a confirming button sets its own (ConfirmItem).
    let button = UIBarButtonItemAppearance(style: .plain)
    button.normal.titleTextAttributes = [.font: UIFont.sans(.body, .regular, maximum: 22)]
    bar.buttonAppearance = button
    bar.backButtonAppearance = button
    // Without a scroll edge appearance, UIKit uses this one with a clear background, as by default.
    UINavigationBar.appearance().standardAppearance = bar
    UISegmentedControl.appearance().setTitleTextAttributes([.font: UIFont.sans(.footnote, .medium, maximum: 17)], for: .normal)
    UISegmentedControl.appearance().setTitleTextAttributes([.font: UIFont.sans(.footnote, .semibold, maximum: 17)], for: .selected)
    UITextField.appearance(whenContainedInInstancesOf: [UISearchBar.self]).font = UIFont.sans(.body, .regular)
    UIBarButtonItem.appearance(whenContainedInInstancesOf: [UISearchBar.self])
        .setTitleTextAttributes([.font: UIFont.sans(.body, .regular, maximum: 22)], for: .normal)
}

/// The confirming button of a sheet's toolbar, such as Save, in SemiBold as iOS sets it.
/// The app's font around the toolbar would set it in Regular. The source test allows the
/// confirmation placement only here.
struct ConfirmItem<Content: View>: ToolbarContent {
    @ViewBuilder let content: () -> Content

    var body: some ToolbarContent {
        ToolbarItem(placement: .confirmationAction) { content().font(.sans(.body, .semibold)) }
    }
}

/// A figure's place in the type hierarchy (docs/NUMBERS.md). Each role is a text style
/// set in Geist Sans, so figures follow Dynamic Type and keep Geist's own spacing, as on
/// the web; no figure sets its own tracking.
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
        // The web's sizes on a phone: text-3xl (30 px) for a total, text-xl (20 px) for an entry's amount.
        case .hero: .sans(.title, .semibold, size: 30)
        case .title: .sans(.title3, .semibold)
        case .field: .sans(.title3, .semibold)
        case .lead: .sans(.headline)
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
            font = (role.font ?? font ?? .sans(.body)).monospacedDigit()
        }
    }

    func panel(_ inset: CGFloat = 16) -> some View {
        padding(inset)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.paper, in: RoundedRectangle(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Color.rule, lineWidth: 1))
    }

    func eyebrow() -> some View {
        font(.sans(.caption, .medium)).tracking(0.65).textCase(.uppercase)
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
        configuration.label.font(.sans(.subheadline, .semibold))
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
        Text(name.prefix(1).uppercased()).font(.sans(.subheadline, .medium))
            .frame(width: 36, height: 36).background(Color.wash, in: Circle()).accessibilityHidden(true)
    }
}

struct Retry: View {
    let message: String
    let action: () -> Void
    var body: some View {
        VStack(spacing: 14) {
            Text(message).font(.sans(.callout)).multilineTextAlignment(.center)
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
        let label = Text(labelText).font(.sans(.subheadline)).foregroundStyle(Color.muted)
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
    /// The person's own choices of another currency. A currency that a read sets plays nothing.
    @State private var chosen = 0

    var body: some View {
        Button {
            query = ""
            showing = true
        } label: {
            HStack(spacing: 6) {
                Text(code.rawValue).font(.sans(.subheadline, .semibold))
                Image(systemName: "chevron.down").font(.sans(.caption2, .bold))
            }.padding(.horizontal, 14).frame(minHeight: 44).background(Color.wash, in: Capsule())
        }.buttonStyle(.plain).accessibilityLabel("Currency").accessibilityValue(code.rawValue).accessibilityIdentifier("currency")
        // Outside the sheet, so the choice plays as the sheet closes.
        .haptic(.choice, trigger: chosen)
        .sheet(isPresented: $showing) {
            NavigationStack {
                List(currencies.filter {
                    query.isEmpty || "\($0.code.rawValue) \($0.name)".localizedCaseInsensitiveContains(query)
                }, id: \.code) { item in
                    Button {
                        if item.code != code { chosen += 1 }
                        code = item.code
                        showing = false
                    } label: {
                        HStack {
                            Text(item.code.rawValue).font(.sans(.body, .medium))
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
            Label(message, systemImage: "exclamationmark.triangle").font(.sans(.callout)).foregroundStyle(Color.owe)
                .frame(maxWidth: .infinity, alignment: .leading).accessibilityIdentifier("problem")
        }
    }
}

extension Binding where Value == String {
    /// A numeric field: it shows the phone's decimal separator, and the form state keeps a period.
    /// The web's rules swap the two characters both ways (Words.entry), so no typed text changes its meaning,
    /// and text that is not a number stays as typed, for the field's message and the person's correction.
    @MainActor var decimalEntry: Binding<String> {
        Binding(get: { Words.entry(wrappedValue) }, set: { wrappedValue = Words.entry($0) })
    }
}

extension View {
    /// The keypad that the web's rules give a numeric field (number-entry.ts): whole numbers for a
    /// currency without minor units, decimals otherwise. Neither keypad has a minus key: see SignToggle.
    func keypad<Keypad: RawRepresentable>(_ keypad: Keypad) -> some View where Keypad.RawValue == String {
        keyboardType(keypad.rawValue == "numeric" ? .numberPad : .decimalPad)
    }
}

/// The sign control beside a money field, because the number and decimal keypads have no minus key.
/// VoiceOver reads its label and whether the amount is negative.
struct SignToggle: View {
    let label: String
    let negative: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "plus.forwardslash.minus").font(.sans(.body, .medium)).foregroundStyle(negative ? Color.ink : Color.muted)
                .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(label)
        .accessibilityValue(negative ? "Negative" : "Positive")
        .accessibilityHint("Switches the sign of the amount.")
    }
}

extension Double {
    /// A count or an ID that the contract sends as a JSON number.
    var whole: Int { Int(self) }
}
