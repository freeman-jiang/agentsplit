import XCTest

/// The main flows against a local AgentSplit server with synthetic data. The
/// test run passes the server and a test session as TEST_RUNNER_AGENTSPLIT_BASE_URL
/// and TEST_RUNNER_AGENTSPLIT_SESSION_COOKIE (ios/README.md); nothing reaches agentsplit.net.
@MainActor class Journey: XCTestCase {
    let app = XCUIApplication()

    /// The test session against the test server, for a journey that changes data behind the app's back.
    func writer() throws -> SecondWriter {
        let environment = ProcessInfo.processInfo.environment
        guard let base = environment["AGENTSPLIT_BASE_URL"].flatMap(URL.init(string:)), let cookie = environment["AGENTSPLIT_SESSION_COOKIE"] else {
            throw SecondWriter.Refused(description: "Set TEST_RUNNER_AGENTSPLIT_BASE_URL and TEST_RUNNER_AGENTSPLIT_SESSION_COOKIE")
        }
        return SecondWriter(base: base, cookie: cookie)
    }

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

    /// Taps once the element is there and enabled (a suggestion is disabled while its tab reads the balances).
    func tap(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        wait(element, file: file, line: line)
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 15), .completed, "Not enabled: \(element)", file: file, line: line)
        element.tap()
    }

    func capture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    /// Replaces a field's text. It types only after the field has the keyboard focus. The first tap can put
    /// the cursor before a short right-aligned value, so a second tap at the right edge moves it to the end.
    /// The deletes also run when the value looks like the placeholder: a shares field holds "1" with the
    /// placeholder "1", and on an empty field they do nothing.
    func enter(_ field: XCUIElement, _ text: String, file: StaticString = #filePath, line: UInt = #line) {
        wait(field, file: file, line: line)
        field.tap()
        let focused = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [focused], timeout: 5), .completed, "No keyboard focus: \(field)", file: file, line: line)
        if let value = field.value as? String, !value.isEmpty {
            field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
            let left = field.value as? String ?? ""
            XCTAssertTrue(left.isEmpty || left == field.placeholderValue, "Not cleared, still \"\(left)\": \(field)", file: file, line: line)
        }
        field.typeText(text)
    }

    /// Scrolls the front screen up until the element is on screen: a Form or a lazy list makes its lower rows only when they scroll in.
    @discardableResult
    func reveal(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        for _ in 0..<8 where !(element.exists && element.isHittable) {
            app.swipeUp(velocity: .slow)
        }
        XCTAssertTrue(element.exists && element.isHittable, "Not on screen after 8 swipes: \(element)", file: file, line: line)
        return element
    }

    func text(_ value: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", value)).firstMatch
    }

    /// Any element whose label has the text: a list row combines its texts into one button.
    func labelled(_ value: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", value)).firstMatch
    }

    /// Pulls the group page down to refresh, then waits for the text on the open tab. A slow press-and-drag
    /// from the upper part of the window arms the refresh control; a fast swipe can end before it does.
    /// If the text does not come, the journey switches tabs and back (a tab change reads again too), so the
    /// failure says if only the pull failed to read or if nothing showed the new data.
    func pullShows(_ value: String, tab: String, file: StaticString = #filePath, line: UInt = #line) {
        let window = app.windows.firstMatch
        window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            .press(forDuration: 0.2, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)),
                   withVelocity: .slow, thenHoldForDuration: 0.6)
        if labelled(value).waitForExistence(timeout: 15) { return }
        capture("Pull did not show \(value)")
        app.segmentedControls.buttons[tab == "Payments" ? "Balances" : "Payments"].tap()
        app.segmentedControls.buttons[tab].tap()
        let afterTabChange = labelled(value).waitForExistence(timeout: 15)
        XCTFail(afterTabChange ? "The pull did not read again; a tab change showed \(value)" : "Neither the pull nor a tab change showed \(value)",
                file: file, line: line)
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
        // The list builds only the rows on screen, and on a phone Groceries can sit below the edge.
        // Deposit back shows only on Expenses, so the list has loaded before the scroll starts.
        wait(text("Deposit back"))
        tap(reveal(text("Groceries")))
        wait(app.staticTexts["entryAmount"])
        capture("12 Expense detail")
        tap(app.buttons["editEntry"])
        enter(app.textFields["amount"], "33.00")
        tap(app.buttons["saveEntry"])
        wait(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH '$33.00'")).firstMatch)
        capture("13 Edited")

        // Delete it. Wait until the saved editor is gone, so the Save button found next is the new editor's.
        // Delete is the editor's last row, below the fold, and the Form makes it only when it scrolls in.
        gone(app.buttons["saveEntry"])
        tap(app.buttons["editEntry"])
        wait(app.buttons["saveEntry"])
        tap(reveal(app.buttons["deleteEntry"]))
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
        reveal(app.staticTexts["Fix the fields marked above, then save again."])
        capture("16 Invalid expense")
        tap(app.buttons["Cancel"])
    }

    private func addExpense(_ title: String, _ amount: String) {
        app.segmentedControls.buttons["Expenses"].tap()
        tap(app.buttons["addEntry"])
        // The empty title identifies the field without an example and follows the sign of the amount, and no header repeats the form's title.
        wait(app.textFields["title"])
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Expense details")).count, 0)
        XCTAssertEqual(app.textFields["title"].placeholderValue, "Expense title")
        enterAmount("-1")
        XCTAssertEqual(app.textFields["title"].placeholderValue, "Income title")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Income details")).count, 0)
        enter(app.textFields["title"], title)
        enterAmount(amount)
    }

    /// The decimal keypad has no minus key, so a negative amount takes the sign control after its digits.
    private func enterAmount(_ amount: String) {
        enter(app.textFields["amount"], amount.hasPrefix("-") ? String(amount.dropFirst()) : amount)
        if amount.hasPrefix("-") { tap(app.buttons["sign-amount"]) }
    }
}

/// Someone else changes an entry while the app has it open.
final class ConflictJourney: Journey {
    /// "Load the latest version" reads the group's people and the entry again,
    /// and opens the form that fits the new entry: a payment to two people now
    /// opens in the expense form, with the share of a person added meanwhile.
    func testTheLatestVersionOpensWithItsPeopleAndForm() async throws {
        let other = try writer()
        let created = try await other.call("groups.create", ["idempotencyKey": SecondWriter.key(), "group": [
            "name": "Conflict \(Int(Date().timeIntervalSince1970) % 100_000)", "slug": NSNull(), "information": "", "defaultCurrency": "USD",
            "participants": [["name": "Ben"]],
        ]])
        let groupId = try XCTUnwrap(created["id"] as? String)
        var group = try await other.call("groups.get", ["groupId": groupId])
        let me = try XCTUnwrap(group["participantId"] as? String)
        func person(_ name: String) throws -> String {
            let people = group["participants"] as? [[String: Any]] ?? []
            return try XCTUnwrap(people.first { $0["name"] as? String == name }?["id"] as? String)
        }
        let ben = try person("Ben")
        let paymentId = SecondWriter.recordID()
        var payment: [String: Any] = [
            "kind": "payment", "title": "Payment", "vendor": NSNull(), "notes": "", "categoryId": 1, "expenseDate": "2026-12-13",
            "currency": "USD", "amount": "5.00", "payers": [["participantId": me, "amount": "5.00"]], "splitMode": "evenly",
            "shares": [["participantId": ben, "weight": "1"]], "recurrence": "none",
        ]
        _ = try await other.call("expenses.create", ["groupId": groupId, "expenseId": paymentId, "idempotencyKey": SecondWriter.key(), "expense": payment])

        start()
        tap(app.buttons["group-" + groupId])
        app.segmentedControls.buttons["Payments"].tap()
        tap(app.buttons["entry-" + paymentId])
        tap(app.buttons["editEntry"])
        wait(app.navigationBars["Edit payment"])

        // Meanwhile: Dee joins, and the payment now goes to Ben and Dee.
        let people = (group["participants"] as? [[String: Any]] ?? []).map { ["id": $0["id"] ?? "", "name": $0["name"] ?? ""] }
        _ = try await other.call("groups.update", ["groupId": groupId, "expectedRevision": group["revision"] ?? 0, "idempotencyKey": SecondWriter.key(),
                                                   "changes": ["participants": people + [["name": "Dee"]]]])
        group = try await other.call("groups.get", ["groupId": groupId])
        let dee = try person("Dee")
        let saved = try await other.call("expenses.detail", ["groupId": groupId, "expenseId": paymentId])
        payment["shares"] = [["participantId": ben, "weight": "1"], ["participantId": dee, "weight": "1"]]
        _ = try await other.call("expenses.update", ["groupId": groupId, "expenseId": paymentId, "expectedRevision": (saved["expense"] as? [String: Any])?["revision"] ?? 0,
                                                    "idempotencyKey": SecondWriter.key(), "expense": payment])

        // A vertical TextField can show as a text view, so look it up by identifier alone.
        enter(app.descendants(matching: .any).matching(identifier: "note").firstMatch, "Late change")
        tap(app.buttons["saveEntry"])
        wait(text("Someone changed this after you opened it."))
        capture("19 Conflict")
        tap(app.buttons["reload"])
        wait(app.navigationBars["Edit expense"])
        // Every person has a share button; Dee's is selected only when the latest version is open.
        // The form builds its rows as they scroll in, and Dee's row is the last.
        XCTAssertTrue(reveal(app.buttons["share-" + dee]).isSelected)
        XCTAssertTrue(app.buttons["share-" + ben].isSelected)
        capture("20 Latest version")

        // A save from the reloaded form keeps both shares.
        enter(reveal(app.descendants(matching: .any).matching(identifier: "notes").firstMatch), "Checked")
        tap(app.buttons["saveEntry"])
        gone(app.navigationBars["Edit expense"])
        let read = try await other.call("expenses.detail", ["groupId": groupId, "expenseId": paymentId])
        let stored = try XCTUnwrap(read["expense"] as? [String: Any])
        let shares = (stored["shares"] as? [[String: Any]] ?? []).compactMap { $0["participantId"] as? String }
        XCTAssertEqual(Set(shares), [ben, dee])
        XCTAssertEqual(stored["notes"] as? String, "Checked")
        XCTAssertEqual(stored["revision"] as? Int, 3)
    }
}

final class HomeExpenseJourney: Journey {
    func testAddExpenseSwitchGroupAndReturnHome() async throws {
        let other = try writer()
        func makeGroup(_ name: String, _ currency: String, _ person: String) async throws -> String {
            let created = try await other.call("groups.create", ["idempotencyKey": SecondWriter.key(), "group": [
                "name": name, "slug": NSNull(), "information": "", "defaultCurrency": currency,
                "participants": [["name": person]],
            ]])
            return try XCTUnwrap(created["id"] as? String)
        }
        let suffix = String(UUID().uuidString.prefix(6))
        let weekend = "Weekend " + suffix
        let trip = try await makeGroup(weekend, "EUR", "Robin")
        _ = try await makeGroup("Household " + suffix, "USD", "Ben")
        start()
        tap(app.buttons["homeExpense"])
        wait(app.textFields["title"])
        capture("Home expense")
        enter(app.textFields["title"], "Museum")
        enter(app.textFields["amount"], "24")
        choose("expenseGroup", weekend)
        let currency = app.buttons["currency"]
        let loaded = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == 'EUR'"), object: currency)
        XCTAssertEqual(XCTWaiter.wait(for: [loaded], timeout: 15), .completed)
        XCTAssertEqual(app.textFields["title"].value as? String, "Museum")
        XCTAssertEqual(app.buttons["currency"].value as? String, "EUR")
        capture("Changed group")
        tap(app.buttons["saveEntry"])
        gone(app.buttons["saveEntry"])
        wait(app.buttons["homeExpense"])
        let card = app.buttons["group-" + trip]
        wait(card)
        let updated = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS '12.00'"), object: card)
        XCTAssertEqual(XCTWaiter.wait(for: [updated], timeout: 15), .completed, card.label)
        capture("Home after expense")
        tap(app.buttons["homeExpense"])
        wait(app.textFields["title"])
        XCTAssertEqual(app.buttons["currency"].value as? String, "EUR")
        tap(app.buttons["Cancel"])
        tap(card)
        wait(text("Museum"))
    }
}

/// A pull on the group page reads everything again: the active tab's list and the Log too.
final class RefreshJourney: Journey {
    func testPullToRefreshShowsSomeoneElsesExpense() async throws {
        let other = try writer()
        let created = try await other.call("groups.create", ["idempotencyKey": SecondWriter.key(), "group": [
            "name": "Refresh \(Int(Date().timeIntervalSince1970) % 100_000)", "slug": NSNull(), "information": "", "defaultCurrency": "USD",
            "participants": [["name": "Ben"]],
        ]])
        let groupId = try XCTUnwrap(created["id"] as? String)
        let group = try await other.call("groups.get", ["groupId": groupId])
        let me = try XCTUnwrap(group["participantId"] as? String)
        let ben = try XCTUnwrap((group["participants"] as? [[String: Any]])?.first { $0["name"] as? String == "Ben" }?["id"] as? String)

        start()
        tap(app.buttons["group-" + groupId])
        wait(app.buttons["addEntry"])
        func add(_ title: String) async throws {
            _ = try await other.call("expenses.create", ["groupId": groupId, "expenseId": SecondWriter.recordID(), "idempotencyKey": SecondWriter.key(), "expense": [
                "kind": "expense", "title": title, "vendor": NSNull(), "notes": "", "categoryId": 0, "expenseDate": "2026-12-13", "currency": "USD", "amount": "12.00",
                "payers": [["participantId": ben, "amount": "12.00"]], "splitMode": "evenly",
                "shares": [["participantId": me, "weight": "1"], ["participantId": ben, "weight": "1"]], "recurrence": "none",
            ]])
        }

        // A tab's view reads its data when it opens, so each pull happens on the tab it checks.
        try await add("Ferry")
        pullShows("Ferry", tab: "Expenses")
        app.segmentedControls.buttons["Log"].tap()
        wait(labelled("Ferry"))
        try await add("Museum")
        pullShows("Museum", tab: "Log")
        capture("22 Refreshed")
    }
}

/// Opening the Payments tab reads the balances again, so a payment that someone else recorded
/// meanwhile leaves no suggestion behind that would reverse the debt.
final class SuggestionJourney: Journey {
    func testPaymentsTabDropsASettledSuggestion() async throws {
        let other = try writer()
        let created = try await other.call("groups.create", ["idempotencyKey": SecondWriter.key(), "group": [
            "name": "Suggestion \(Int(Date().timeIntervalSince1970) % 100_000)", "slug": NSNull(), "information": "", "defaultCurrency": "USD",
            "participants": [["name": "Ben"]],
        ]])
        let groupId = try XCTUnwrap(created["id"] as? String)
        let group = try await other.call("groups.get", ["groupId": groupId])
        let me = try XCTUnwrap(group["participantId"] as? String)
        let ben = try XCTUnwrap((group["participants"] as? [[String: Any]])?.first { $0["name"] as? String == "Ben" }?["id"] as? String)
        func record(_ kind: String, payer: String, amount: String, shares: [String]) async throws {
            _ = try await other.call("expenses.create", ["groupId": groupId, "expenseId": SecondWriter.recordID(), "idempotencyKey": SecondWriter.key(), "expense": [
                "kind": kind, "title": kind == "payment" ? "Payment" : "Ferry", "vendor": NSNull(), "notes": "", "categoryId": kind == "payment" ? 1 : 0,
                "expenseDate": "2026-12-13", "currency": "USD", "amount": amount, "payers": [["participantId": payer, "amount": amount]], "splitMode": "evenly",
                "shares": shares.map { ["participantId": $0, "weight": "1"] }, "recurrence": "none",
            ]])
        }
        // Ben paid 12.00 for both, so you owe Ben 6.00.
        try await record("expense", payer: ben, amount: "12.00", shares: [me, ben])

        start()
        tap(app.buttons["group-" + groupId])
        wait(app.buttons["addEntry"])
        try await record("payment", payer: me, amount: "6.00", shares: [ben])
        app.segmentedControls.buttons["Payments"].tap()
        wait(text("No payments needed."))
        XCTAssertFalse(app.buttons["pay-" + me + "-" + ben].exists)
        capture("23 Payments tab reads the balances")

        for amount in ["10000000.00", "10000000.00", "5000000.01"] {
            try await record("expense", payer: ben, amount: amount, shares: [me])
        }
        app.segmentedControls.buttons["Balances"].tap()
        wait(text("$25,000,000.01"))
        tap(app.buttons["pay-" + me + "-" + ben])
        let amount = app.textFields["amount"]
        wait(text("$15,000,000.01 of $25,000,000.01 is left"))
        XCTAssertEqual(amount.value as? String, "10000000.00")
        enter(amount, "4000000")
        wait(text("$21,000,000.01 of $25,000,000.01 is left"))
        tap(app.buttons["useSuggestion"])
        XCTAssertEqual(amount.value as? String, "10000000.00")

        // The same debt must not supply an amount for the earlier payment.
        tap(app.buttons["Cancel"])
        tap(app.segmentedControls.buttons["Payments"])
        tap(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'entry-'")).firstMatch)
        tap(app.buttons["editEntry"])
        wait(app.navigationBars["Edit payment"])
        XCTAssertEqual(amount.value as? String, "6.00")
        XCTAssertFalse(app.buttons["useSuggestion"].exists)
    }
}

/// A PDF receipt shows its first page in the entry, opens full screen, and leaves the entry through the editor.
/// The test server needs receipt storage (ios/README.md).
final class ReceiptJourney: Journey {
    func testAPDFReceiptOpensAndIsRemoved() async throws {
        let other = try writer()
        let created = try await other.call("groups.create", ["idempotencyKey": SecondWriter.key(), "group": [
            "name": "Receipts \(Int(Date().timeIntervalSince1970) % 100_000)", "slug": NSNull(), "information": "", "defaultCurrency": "USD",
            "participants": [["name": "Ben"]],
        ]])
        let groupId = try XCTUnwrap(created["id"] as? String)
        let group = try await other.call("groups.get", ["groupId": groupId])
        let me = try XCTUnwrap(group["participantId"] as? String)
        let page = CGRect(x: 0, y: 0, width: 612, height: 792)
        let pdf = UIGraphicsPDFRenderer(bounds: page).pdfData { context in
            for number in 1...2 {
                context.beginPage()
                UIColor(red: 0.14, green: 0.35, blue: 0.68, alpha: 1).setFill()
                context.fill(CGRect(x: 0, y: 0, width: 612, height: 110))
                "Northwind Supplies".draw(at: CGPoint(x: 48, y: 36), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 34), .foregroundColor: UIColor.white])
                "Synthetic receipt — Page \(number) of 2".draw(at: CGPoint(x: 48, y: 150), withAttributes: [.font: UIFont.systemFont(ofSize: 24), .foregroundColor: UIColor.darkText])
                "Printer paper (2 reams) ......... $12.00".draw(at: CGPoint(x: 48, y: 210), withAttributes: [.font: UIFont.systemFont(ofSize: 20), .foregroundColor: UIColor.darkText])
            }
        }
        let document = try await other.upload(pdf, groupId: groupId)
        let expenseId = SecondWriter.recordID()
        _ = try await other.call("expenses.create", ["groupId": groupId, "expenseId": expenseId, "idempotencyKey": SecondWriter.key(), "expense": [
            "kind": "expense", "title": "Printer paper", "vendor": NSNull(), "notes": "", "categoryId": 0, "expenseDate": "2026-12-13", "currency": "USD", "amount": "12.00",
            "payers": [["participantId": me, "amount": "12.00"]], "splitMode": "evenly", "shares": [["participantId": me, "weight": "1"]], "recurrence": "none",
            "documents": [document],
        ]])
        let saved = try await other.call("expenses.detail", ["groupId": groupId, "expenseId": expenseId])
        let receiptId = try XCTUnwrap((saved["documents"] as? [[String: Any]])?.first?["id"] as? String)

        start()
        tap(app.buttons["group-" + groupId])
        tap(app.buttons["entry-" + expenseId])
        let tile = app.buttons["receipt-" + receiptId]
        wait(tile)
        XCTAssertEqual(tile.label, "PDF receipt, 2 pages")
        capture("24 PDF receipt tile")
        tap(reveal(tile))
        let pages = app.descendants(matching: .any).matching(identifier: "pdfPages").firstMatch
        wait(pages)
        wait(app.buttons["shareReceipt"])
        capture("25 PDF receipt full screen")
        pages.pinch(withScale: 2, velocity: 1)
        tap(app.buttons["Done"])
        gone(pages)

        // The editor shows the same tile, and a removed receipt leaves the entry when the edit is saved.
        tap(app.buttons["editEntry"])
        wait(app.buttons["saveEntry"])
        let remove = app.buttons["removeReceipt-" + receiptId]
        reveal(remove)
        reveal(app.buttons["attachReceipt"])
        capture("26 Receipts in the editor")
        tap(remove)
        gone(remove)
        tap(app.buttons["saveEntry"])
        gone(app.buttons["saveEntry"])
        let read = try await other.call("expenses.detail", ["groupId": groupId, "expenseId": expenseId])
        XCTAssertEqual((read["documents"] as? [Any])?.count, 0)
    }
}

/// The group settings: people changes leave the typed settings alone.
final class SettingsJourney: Journey {
    func testPeopleChangesKeepTheTypedSettings() async throws {
        let other = try writer()
        let created = try await other.call("groups.create", ["idempotencyKey": SecondWriter.key(), "group": [
            "name": "Settings \(Int(Date().timeIntervalSince1970) % 100_000)", "slug": NSNull(), "information": "", "defaultCurrency": "USD",
            "participants": [["name": "Ben"]],
        ]])
        let groupId = try XCTUnwrap(created["id"] as? String)
        let group = try await other.call("groups.get", ["groupId": groupId])
        let ben = try XCTUnwrap((group["participants"] as? [[String: Any]])?.first { $0["name"] as? String == "Ben" }?["id"] as? String)

        start()
        tap(app.buttons["group-" + groupId])
        tap(app.buttons["settings"])
        enter(app.textFields["groupName"], "Typed but not saved")

        enter(app.textFields["newPerson"], "Dee")
        tap(app.buttons["addPerson"])
        wait(app.staticTexts["Dee"])
        XCTAssertEqual(app.textFields["groupName"].value as? String, "Typed but not saved")

        // The rename dialog closes before its save runs; the save still has its person.
        tap(app.buttons["person-" + ben])
        tap(app.buttons["Edit name"])
        let field = app.alerts.textFields.firstMatch
        enter(field, "Benjamin")
        tap(app.alerts.buttons["Save name"])
        wait(app.staticTexts["Benjamin"])
        XCTAssertEqual(app.textFields["groupName"].value as? String, "Typed but not saved")
        capture("21 Settings keep the draft")
        tap(app.buttons["Done"])
    }
}

/// The Account screen links to the Terms of use and the Privacy page, which App Review asks to find in the app.
final class AccountJourney: Journey {
    func testAccountLinksToTheTermsAndThePrivacyPage() {
        start()
        tap(app.buttons["account"])
        wait(app.textFields["displayName"])
        for (id, title) in [("terms", "Terms of use"), ("privacy", "Privacy page")] {
            // The links sit below the profile, so at a large text size they start below the fold.
            XCTAssertEqual(reveal(app.descendants(matching: .any)[id]).label, title)
        }
        tap(reveal(app.buttons["Acknowledgements"]))
        let license = text("MIT License")
        wait(license)
        XCTAssertTrue(license.label.contains("2023 Sebastien Castiel"))
        XCTAssertTrue(license.label.contains("2026 Freeman Jiang"))
        XCTAssertTrue(license.label.contains("The above copyright notice"))
        XCTAssertTrue(license.label.contains("THE SOFTWARE IS PROVIDED"))
        tap(app.navigationBars["Acknowledgements"].buttons.firstMatch)
        wait(app.navigationBars["Account"])
        let notice = reveal(text("Some records can still contain your name or email address."))
        XCTAssertTrue(notice.label.contains("You leave every group and your agents lose access."))
        tap(app.buttons["Done"])
    }
}

/// Signing out ends the test session, so it runs on its own, after the journeys.
final class SignOutJourney: Journey {
    func testSignOut() {
        start()
        tap(app.buttons["account"])
        wait(app.textFields["displayName"])
        capture("17 Account")
        // At a large text size the Account screen scrolls, and Sign out is its last row.
        tap(reveal(app.buttons["signOut"]))
        wait(app.buttons["signIn"])
        // The sign-in screen names both pages next to the only way in, as the web does. At the largest
        // text sizes the screen scrolls, so the agreement must still come on screen.
        XCTAssertEqual(reveal(app.descendants(matching: .any)["agreement"]).label, "By continuing, you agree to the Terms of use and the Privacy page.")
        capture("18 Signed out")
    }
}
