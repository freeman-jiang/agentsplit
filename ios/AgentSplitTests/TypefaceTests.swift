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

    func testEveryFaceOfGeistSansIsInTheApp() {
        for face in Geist.allCases {
            XCTAssertNotNil(UIFont(name: face.rawValue, size: 17), "The app has no \(face.rawValue) font.")
        }
    }

    /// If SwiftUI did not find a face, the text would be in the system font, at the system font's width.
    func testTextIsSetInGeistSansNotTheSystemFont() {
        for face in Geist.allCases {
            let geist = width(Text("Split expenses 0123").font(.sans(.body, face)))
            let system = width(Text("Split expenses 0123").font(.body))
            XCTAssertNotEqual(geist, system, accuracy: 0.5, "\(face.rawValue) renders as the system font.")
        }
    }

    /// Geist's digits are proportional, so equal widths of "1111" and "0000" show that a figure has tabular digits.
    func testFiguresHaveTabularDigitsInGeistSans() {
        XCTAssertNotEqual(width(Text("1111").font(.sans(.title, .semibold))), width(Text("0000").font(.sans(.title, .semibold))), accuracy: 0.5)
        for role in [Figure.hero, .title, .field, .lead] {
            XCTAssertEqual(width(Text("1111").figure(role)), width(Text("0000").figure(role)), accuracy: 0.01, "\(role)")
        }
        XCTAssertEqual(width(Text("1111").font(.sans(.caption)).figure()), width(Text("0000").font(.sans(.caption)).figure()), accuracy: 0.01)
    }

    /// A Geist font follows Dynamic Type: the largest accessibility size sets it larger.
    func testGeistSansScalesWithTheTextSize() {
        let base = width(Text("Split").font(.sans(.body)).environment(\.dynamicTypeSize, .large))
        let large = width(Text("Split").font(.sans(.body)).environment(\.dynamicTypeSize, .accessibility5))
        XCTAssertGreaterThan(large, base * 2)
    }
}
