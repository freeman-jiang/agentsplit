import XCTest
@testable import AgentSplit

/// App Review asks that the app links to its terms and privacy policy. A link run that
/// points to the wrong page, or a sentence that loses a link, still looks right on screen.
final class PublicPageTests: XCTestCase {
    func testEachPageIsItsPathOnTheServer() {
        XCTAssertEqual(Config.PublicPage.terms.url, Config.baseURL.appending(path: "terms"))
        XCTAssertEqual(Config.PublicPage.privacy.url, Config.baseURL.appending(path: "privacy"))
    }

    func testTheAgreementLinksEachTitleToItsPage() {
        let agreement = Config.PublicPage.agreement
        XCTAssertEqual(String(agreement.characters), "By continuing, you agree to the Terms of use and the Privacy page.")
        let links = agreement.runs.compactMap { run in run.link.map { (String(agreement[run.range].characters), $0) } }
        XCTAssertEqual(links.map(\.0), ["Terms of use", "Privacy page"])
        XCTAssertEqual(links.map(\.1), [Config.PublicPage.terms.url, Config.PublicPage.privacy.url])
    }
}
