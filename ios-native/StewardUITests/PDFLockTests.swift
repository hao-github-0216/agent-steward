import XCTest

final class PDFLockTests: XCTestCase {
    private var appUnderTest: XCUIApplication?

    override func setUp() {
        continueAfterFailure = false
    }

    override func tearDown() {
        if let app = appUnderTest {
            shot(app, "\(name)-final")
            let hierarchy = XCTAttachment(string: app.debugDescription)
            hierarchy.name = "\(name)-hierarchy"
            hierarchy.lifetime = .keepAlways
            add(hierarchy)
            app.terminate()
        }
        appUnderTest = nil
        super.tearDown()
    }

    private func launch(testEdit: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        appUnderTest = app
        app.launchArguments = [
            "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW",
            "-settingsFixture", "YES", "-lockFixture", "NO", "-faceIDLock", "YES",
            "-fakeBiometrics", "success", "-fakeBiometricsDelay", "8",
            "-lockAfterSeconds", "3", "-noPush", "YES", "-demo", "NO", "-isDemo", "NO",
            "-settingsFixtureLocked", "NO", "-settingsFixtureLoggedOut", "NO",
            "-settingsFixtureNoDevice", "NO", "-settingsFixtureMissingDevice", "NO",
            "-settingsFixtureFailure", testEdit ? "YES" : "NO",
            "-pdfMarkupTestEdit", testEdit ? "YES" : "NO",
            "-mode", "code", "-codeSection", "files",
            "-openURL", "agentsteward://project/pdf-lock-fixture/code?file=notes.pdf",
            "-resetCodeLayout", "YES"
        ]
        app.launch()
        XCTAssertTrue(element(app, "pdf-view").waitForExistence(timeout: 15), app.debugDescription)
        return app
    }

    private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any)[identifier].firstMatch
    }

    private func quickLookDone(_ app: XCUIApplication) -> XCUIElement {
        app.navigationBars.buttons.matching(NSPredicate(format: "label IN %@", ["完成", "Done"])).firstMatch
    }

    private func assertInteractive(_ element: XCUIElement, _ app: XCUIApplication,
                                   file: StaticString = #filePath, line: UInt = #line) {
        let ready = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == true AND hittable == true AND enabled == true"), object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 5), .completed, app.debugDescription, file: file, line: line)
    }

    private func backgroundAndLock(_ app: XCUIApplication) {
        XCUIDevice.shared.press(.home)
        sleep(6)
        app.activate()
        let lock = app.staticTexts["lock.screen"]
        XCTAssertTrue(lock.waitForExistence(timeout: 3), app.debugDescription)
        XCTAssertTrue(lock.isHittable, app.debugDescription)
    }

    private func waitForUnlock(_ app: XCUIApplication) {
        let unlocked = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: app.staticTexts["lock.screen"])
        XCTAssertEqual(XCTWaiter.wait(for: [unlocked], timeout: 12), .completed, app.debugDescription)
        XCTAssertFalse(app.staticTexts["lock.screen"].exists)
    }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testQuickLookRemainsInteractiveAfterLockAndUnlock() {
        let app = launch()
        let markup = element(app, "pdf-markup")
        assertInteractive(markup, app)
        markup.tap()
        let done = quickLookDone(app)
        let systemMarkup = element(app, "QLOverlayMarkupButtonAccessibilityIdentifier")
        XCTAssertTrue(done.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(systemMarkup.waitForExistence(timeout: 10), app.debugDescription)
        assertInteractive(done, app)
        assertInteractive(systemMarkup, app)
        shot(app, "pdf-lock-01-quicklook-before-background")

        backgroundAndLock(app)
        XCTAssertFalse(done.isHittable, app.debugDescription)
        XCTAssertFalse(systemMarkup.isHittable, app.debugDescription)
        shot(app, "pdf-lock-01-quicklook-locked")
        waitForUnlock(app)

        XCTAssertTrue(done.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(systemMarkup.exists, app.debugDescription)
        assertInteractive(done, app)
        assertInteractive(systemMarkup, app)
        shot(app, "pdf-lock-01-quicklook-unlocked")
        done.tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: done)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 5), .completed, app.debugDescription)
        XCTAssertTrue(element(app, "pdf-view").exists, app.debugDescription)
    }

    func testUnsavedMarkupSurvivesLockAndUnlock() {
        let app = launch(testEdit: true)
        let markup = element(app, "pdf-markup")
        assertInteractive(markup, app)
        markup.tap()
        let saveFailure = app.alerts["存檔失敗"]
        XCTAssertTrue(saveFailure.waitForExistence(timeout: 5), app.debugDescription)
        shot(app, "pdf-lock-02-expected-save-failure")
        saveFailure.buttons["好"].tap()
        let alertDismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: saveFailure)
        XCTAssertEqual(XCTWaiter.wait(for: [alertDismissed], timeout: 5), .completed, app.debugDescription)
        let unsaved = app.staticTexts["pdf-markup-unsaved"]
        XCTAssertTrue(unsaved.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(element(app, "pdf-view").exists, app.debugDescription)
        shot(app, "pdf-lock-02-unsaved-before-background")

        backgroundAndLock(app)
        shot(app, "pdf-lock-02-unsaved-locked")
        waitForUnlock(app)

        XCTAssertTrue(element(app, "pdf-view").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(unsaved.exists, app.debugDescription)
        shot(app, "pdf-lock-02-unsaved-unlocked")
    }

    func testPDFReaderRemainsAfterLockAndUnlock() {
        let app = launch()
        XCTAssertFalse(element(app, "pdf-markup-unsaved").exists)
        shot(app, "pdf-lock-03-reader-before-background")

        backgroundAndLock(app)
        shot(app, "pdf-lock-03-reader-locked")
        waitForUnlock(app)

        XCTAssertTrue(element(app, "pdf-view").waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.staticTexts["還沒有專案"].exists, app.debugDescription)
        XCTAssertFalse(element(app, "pdf-markup-unsaved").exists)
        shot(app, "pdf-lock-03-reader-unlocked")
    }
}
