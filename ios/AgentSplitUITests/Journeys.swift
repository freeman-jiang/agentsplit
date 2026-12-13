import XCTest

/// The main flows against a local AgentSplit server with synthetic data. The
/// test run passes the server and a test session as TEST_RUNNER_AGENTSPLIT_BASE_URL
/// and TEST_RUNNER_AGENTSPLIT_SESSION_COOKIE (ios/README.md); nothing reaches agentsplit.net.
@MainActor class Journey: XCTestCase {
    let app = XCUIApplication()

    func start() {
        continueAfterFailure = false
        let environment = ProcessInfo.processInfo.environment
        guard let base = environment["AGENTSPLIT_BASE_URL"], let cookie = environment["AGENTSPLIT_SESSION_COOKIE"] else {
            XCTFail("Set TEST_RUNNER_AGENTSPLIT_BASE_URL and TEST_RUNNER_AGENTSPLIT_SESSION_COOKIE")
            return
        }
        app.launchEnvironment["AGENTSPLIT_BASE_URL"] = base
        app.launchEnvironment["AGENTSPLIT_SESSION_COOKIE"] = cookie
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        wait(app.buttons["createGroup"])
    }

    func wait(_ element: XCUIElement, timeout: TimeInterval = 15, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), "Missing \(element)", file: file, line: line)
    }

    func gone(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        let predicate = NSPredicate(format: "exists == false")
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 15), .completed, "Still there: \(element)", file: file, line: line)
    }

    func tap(_ element: XCUIElement) {
        wait(element)
        element.tap()
    }

    func capture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    /// Replaces a field's text.
    func enter(_ field: XCUIElement, _ text: String) {
        wait(field)
        field.tap()
        if let value = field.value as? String, !value.isEmpty, value != field.placeholderValue {
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
        }
        field.typeText(text)
    }

    func text(_ value: String) -> XCUIElement {
        app.staticTexts.containing(NSPredicate(format: "label CONTAINS[c] %@", value)).firstMatch
    }

    func choose(_ picker: String, _ option: String) {
        tap(app.buttons[picker].firstMatch)
        tap(app.buttons[option].firstMatch)
    }
}

final class Journeys: Journey {
    /// One group from creation to settling up: every split mode, several payers,
    /// a refund, balances, a suggested payment, an edit, a delete, the Log and stats.
    func testGroupFromCreationToSettlement() {
        start()
        capture("01 Groups")

        // A new group with two other people.
        tap(app.buttons["createGroup"])
        enter(app.textFields["groupName"], "Lake trip \(Int(Date().timeIntervalSince1970) % 100_000)")
        enter(app.textFields["person1"], "Ben")
        tap(app.buttons["Add person"])
        enter(app.textFields["person2"], "Cy")
        capture("02 Create group")
        tap(app.buttons["saveGroup"])
        wait(app.buttons["addEntry"])
        capture("03 New group")

        // Evenly: 30.00 by the viewer, 10.00 each.
        addExpense("Groceries", "30.00")
        tap(app.buttons["saveEntry"])
        wait(text("Groceries"))

        // By shares: 2, 1, 1 of 90.00.
        addExpense("Cabin", "90.00")
        choose("splitMode", "Unevenly – By shares")
        enter(app.textFields["Alice Example shares"], "2")
        enter(app.textFields["Ben shares"], "1")
        enter(app.textFields["Cy shares"], "1")
        wait(text("$45.00"))
        wait(text("$22.50"))
        capture("04 Split by shares")
        tap(app.buttons["saveEntry"])
        wait(text("Cabin"))

        // By percentage: 50, 25, 25 of 60.00.
        addExpense("Dinner", "60.00")
        choose("splitMode", "Unevenly – By percentage")
        enter(app.textFields["Alice Example percentage"], "50")
        enter(app.textFields["Ben percentage"], "25")
        enter(app.textFields["Cy percentage"], "25")
        wait(text("$15.00"))
        capture("05 Split by percentage")
        tap(app.buttons["saveEntry"])
        wait(text("Dinner"))

        // By amount, with two payers: Ben's 10.00 is typed, the rest fills itself in.
        addExpense("Fuel", "40.00")
        tap(app.buttons["payerMode"])
        enter(app.textFields["Alice Example paid"], "25.00")
        enter(app.textFields["Ben paid"], "15.00")
        choose("splitMode", "Unevenly – By amount")
        enter(app.textFields["Ben amount"], "10.00")
        capture("06 Two payers, split by amount")
        tap(app.buttons["saveEntry"])
        wait(text("Fuel"))

        // A refund: a negative amount is income, shared evenly.
        addExpense("Deposit back", "-12.00")
        wait(app.staticTexts["Received by"].firstMatch)
        capture("07 Refund")
        tap(app.buttons["saveEntry"])
        wait(text("Deposit back"))
        capture("08 Expenses")

        // The balances, and a suggested payment recorded from them.
        app.segmentedControls.buttons["Balances"].tap()
        wait(app.staticTexts["Suggested payments"])
        capture("09 Balances")
        let record = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'pay-'")).firstMatch
        tap(record)
        wait(app.buttons["saveEntry"])
        capture("10 Record payment")
        tap(app.buttons["saveEntry"])
        app.segmentedControls.buttons["Payments"].tap()
        wait(text("Payment"))
        capture("11 Payments")

        // Edit an expense from its detail page.
        app.segmentedControls.buttons["Expenses"].tap()
        tap(text("Groceries"))
        wait(app.staticTexts["entryAmount"])
        capture("12 Expense detail")
        tap(app.buttons["editEntry"])
        enter(app.textFields["amount"], "33.00")
        tap(app.buttons["saveEntry"])
        wait(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH '$33.00'")).firstMatch)
        capture("13 Edited")

        // Delete it.
        tap(app.buttons["editEntry"])
        tap(app.buttons["deleteEntry"])
        tap(app.buttons["Delete"].firstMatch)
        wait(app.buttons["addEntry"])
        gone(text("Groceries"))

        // The Log names every change.
        app.segmentedControls.buttons["Log"].tap()
        wait(text("deleted"))
        capture("14 Log")

        tap(app.buttons["stats"])
        wait(app.staticTexts["statsTotal"])
        capture("15 Stats")
        tap(app.buttons["Done"])
    }

    /// A form the server would refuse shows the web's messages and saves nothing.
    func testInvalidExpenseShowsTheWebMessages() {
        start()
        let group = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'group-'")).firstMatch
        tap(group)
        tap(app.buttons["addEntry"])
        tap(app.buttons["saveEntry"])
        wait(app.staticTexts["error-title"])
        wait(app.staticTexts["Fix the fields marked above, then save again."])
        capture("16 Invalid expense")
        tap(app.buttons["Cancel"])
    }

    private func addExpense(_ title: String, _ amount: String) {
        app.segmentedControls.buttons["Expenses"].tap()
        tap(app.buttons["addEntry"])
        enter(app.textFields["title"], title)
        enter(app.textFields["amount"], amount)
    }
}

/// Signing out ends the test session, so it runs on its own, after the journeys.
final class SignOutJourney: Journey {
    func testSignOut() {
        start()
        tap(app.buttons["account"])
        wait(app.textFields["displayName"])
        capture("17 Account")
        tap(app.buttons["signOut"])
        wait(app.buttons["signIn"])
        capture("18 Signed out")
    }
}
