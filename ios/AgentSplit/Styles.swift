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

extension Net {
    var color: Color { zero ? .secondary : negative ? .owe : .owed }
}

extension Font {
    static func display(_ size: CGFloat = 34) -> Font {
        .custom("GeistSerif-Regular", size: size, relativeTo: .title)
    }
}

extension View {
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
    let person: Person
    var body: some View {
        Text(person.name.prefix(1).uppercased()).font(.subheadline.weight(.medium))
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

struct NetLine: View {
    let net: Net
    let reference: Reference
    var large = false
    @Environment(\.dynamicTypeSize) private var size
    var body: some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
        layout {
            Text(net.label + " · " + net.currencyCode).font(.subheadline).foregroundStyle(Color.muted)
            if !size.isAccessibilitySize { Spacer(minLength: 0) }
            Text(reference.money(net.amount, net.currencyCode, absolute: true))
                .font(large ? .title.bold() : .headline).monospacedDigit().foregroundStyle(net.color)
                .lineLimit(1).minimumScaleFactor(0.65)
        }.accessibilityElement(children: .combine)
    }
}

struct CurrencyChoice: View {
    let reference: Reference
    @Binding var code: String
    @State private var showing = false
    @State private var query = ""

    var body: some View {
        Button {
            query = ""
            showing = true
        } label: {
            HStack(spacing: 6) {
                Text(code).font(.subheadline.weight(.semibold))
                Image(systemName: "chevron.down").font(.caption2.weight(.bold))
            }.padding(.horizontal, 14).frame(minHeight: 44).background(Color.wash, in: Capsule())
        }.buttonStyle(.plain).accessibilityLabel("Currency").accessibilityValue(code)
        .sheet(isPresented: $showing) {
            NavigationStack {
                List(reference.currencies.filter {
                    query.isEmpty || "\($0.code) \($0.name)".localizedCaseInsensitiveContains(query)
                }) { item in
                    Button {
                        code = item.code
                        showing = false
                    } label: {
                        HStack {
                            Text(item.code).fontWeight(.medium)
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
