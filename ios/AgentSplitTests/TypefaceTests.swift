import SwiftUI
import XCTest
@testable import AgentSplit

/// The app sets its text in Geist Sans. A face that the app does not register falls back to
/// the system font without an error, so these tests measure text as SwiftUI lays it out.
@MainActor final class TypefaceTests: XCTestCase {
    /// The width of a text as SwiftUI lays it out on one line.
    private func width(_ text: some View) -> CGFloat {
        UIHostingController(rootView: text.fixedSize()).sizeThatFits(in: CGSize(width: 1000, height: 1000)).width
    }

    func testEveryFontIsInTheApp() {
        for name in Geist.allCases.map(\.rawValue) + ["GeistSerif-Regular"] {
            XCTAssertNotNil(UIFont(name: name, size: 17), "The app has no \(name) font.")
        }
    }

    /// If SwiftUI did not find a face, the text would be in the system font, at the system font's width.
    /// Each heavier face is wider, so each weight opens its own face.
    func testTextIsSetInGeistSansNotTheSystemFont() {
        let system = width(Text("Split expenses 0123").font(.body))
        let faces = Geist.allCases.map { width(Text("Split expenses 0123").font(.sans(.body, $0))) }
        XCTAssertGreaterThan(system, 0)
        for (face, geist) in zip(Geist.allCases, faces) {
            XCTAssertNotEqual(geist, system, accuracy: 0.5, "\(face.rawValue) renders as the system font.")
        }
        for (lighter, heavier) in zip(faces, faces.dropFirst()) { XCTAssertGreaterThan(heavier, lighter + 0.5, "\(faces)") }
    }

    /// Geist's digits are proportional, so equal widths of "1111" and "0000" show that a figure has tabular digits.
    func testFiguresHaveTabularDigitsInGeistSans() {
        XCTAssertNotEqual(width(Text("1111").font(.sans(.title, .semibold))), width(Text("0000").font(.sans(.title, .semibold))), accuracy: 0.5)
        func tabular<V: View>(_ label: String, file: StaticString = #filePath, line: UInt = #line, _ figure: (String) -> V) {
            let ones = width(figure("1111"))
            XCTAssertGreaterThan(ones, 0, label, file: file, line: line)
            XCTAssertEqual(ones, width(figure("0000")), accuracy: 0.01, label, file: file, line: line)
        }
        for role in [Figure.hero, .title, .field, .lead] {
            tabular("Text \(role)") { Text($0).figure(role) }
            // The View form sets the role on the text inside a container.
            tabular("View \(role)") { digits in VStack { Text(digits) }.figure(role) }
        }
        // An inline figure keeps the font around it, or takes the Body style when there is none.
        // The font around a view is the one set outside its modifier.
        tabular("Text inline") { Text($0).font(.sans(.caption)).figure() }
        tabular("View inline") { digits in VStack { Text(digits) }.figure().font(.sans(.caption)) }
        tabular("View inline, no font") { digits in VStack { Text(digits) }.figure() }
        XCTAssertLessThan(width(VStack { Text("0000") }.figure().font(.sans(.caption))), width(VStack { Text("0000") }.figure()) - 1,
                          "An inline figure keeps the Caption style around it.")
    }

    /// A Geist font follows Dynamic Type: the largest accessibility size sets it larger, also at a size of its own.
    func testGeistSansScalesWithTheTextSize() {
        for text in [Text("Split").font(.sans(.body)), Text("Split").figure(.hero)] {
            let base = width(text.environment(\.dynamicTypeSize, .large))
            let large = width(text.environment(\.dynamicTypeSize, .accessibility5))
            XCTAssertGreaterThan(base, 0)
            XCTAssertGreaterThan(large, base * 1.5)
        }
    }
}
