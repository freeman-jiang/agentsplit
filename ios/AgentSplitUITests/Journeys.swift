import XCTest

@MainActor final class Journeys: XCTestCase {
    private let app = XCUIApplication()

    private func start(failure: Bool = false) {
        continueAfterFailure = false
        app.launchArguments = ["-sample", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        if failure { app.launchArguments.append("-fail-save") }
        app.launch()
        wait(app.buttons["group-weekend"])
    }

    private func wait(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 8), "Missing \(element)", file: file, line: line)
    }

    private func tap(_ id: String) {
        let button = app.buttons[id].firstMatch
        wait(button)
        button.tap()
    }

    private func capture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    private func segment(_ label: String) {
        let button = app.segmentedControls.buttons[label]
        wait(button)
        button.tap()
    }

    private func type(_ id: String, _ text: String) {
        let field = app.textFields[id].firstMatch
        wait(field)
        field.tap()
        field.typeText(text)
    }

    func testBrowseAndSettle() {
        start()
        capture("Groups")
        tap("group-weekend")
        wait(app.buttons["entry-weekend-bill-12"])
        capture("Expenses")
        tap("entry-weekend-bill-12")
        wait(app.buttons["editEntry"])
        capture("Detail")
        tap("editEntry")
        wait(app.buttons["shares"])
        capture("Edit")
        tap("shares")
        wait(app.buttons["person-weekend1"])
        capture("Split")
        tap("applySplit")
        tap("Cancel")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        segment("Balances")
        wait(app.buttons["pay-weekend3"])
        capture("Balances")
        tap("pay-weekend3")
        wait(app.textFields["amount"])
        capture("Payment")
        tap("saveEntry")
        XCTAssertTrue(app.buttons["pay-weekend3"].waitForNonExistence(timeout: 6))
        segment("Payments")
        wait(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'entry-'")).firstMatch)
        capture("Payments")
    }

    func testWriteRetryEditDelete() {
        start(failure: true)
        tap("group-weekend")
        tap("addEntry")
        type("amount", "10.01")
        type("description", "Breakfast")
        tap("shares")
        tap("person-weekend1")
        wait(app.staticTexts["$3.33"].firstMatch)
        capture("Participants")
        tap("applySplit")
        wait(app.buttons["saveEntry"])
        capture("New")
        tap("saveEntry")
        wait(app.alerts["Could not save"])
        tap("OK")
        tap("saveEntry")
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Breakfast'")).firstMatch
        wait(row)
        row.tap()
        tap("editEntry")
        type("description", " buffet")
        tap("saveEntry")
        let updated = app.buttons.matching(NSPredicate(format: "label CONTAINS 'buffet'")).firstMatch
        wait(updated)
        updated.tap()
        tap("deleteEntry")
        tap("Delete")
        wait(app.buttons["entry-weekend-bill-12"])
        XCTAssertFalse(updated.exists)
    }

    func testCreateGroupAndSplitByAmount() {
        start()
        tap("createGroup")
        type("groupName", "Coast trip")
        type("Person 1", "Maya")
        tap("Create")
        tap("addEntry")
        type("amount", "30.05")
        type("description", "Tickets")
        tap("shares")
        segment("Amount")
        let field = app.textFields.matching(NSPredicate(format: "identifier BEGINSWITH 'value-'")).element(boundBy: 0)
        wait(field)
        field.tap()
        field.typeText("10.00")
        tap("applySplit")
        tap("saveEntry")
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Tickets'")).firstMatch
        wait(row)
        row.tap()
        wait(app.buttons["editEntry"])
        wait(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '20.05'")).firstMatch)
        capture("CustomShare")
    }
}
