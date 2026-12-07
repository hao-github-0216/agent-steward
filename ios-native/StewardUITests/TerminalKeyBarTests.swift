import XCTest

final class TerminalKeyBarTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-terminalKeysFixture", "YES", "-noPush", "YES", "-mode", "board",
            "-isDemo", "NO", "-demo", "NO", "-settingsFixture", "NO", "-faceIDLock", "NO",
            "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW"
        ]
        app.launch()
        let tab = app.tabBars.buttons["終端機"]
        XCTAssertTrue(tab.waitForExistence(timeout: 10))
        tab.tap()
        XCTAssertTrue(app.buttons["termkey-up"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.webViews.staticTexts["calls:0"].waitForExistence(timeout: 10))
        return app
    }

    private func calls(_ app: XCUIApplication) -> String {
        app.webViews.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "calls:")).firstMatch.label
    }

    private func expectCalls(_ count: Int, _ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(app.webViews.staticTexts["calls:\(count)"].waitForExistence(timeout: 5), file: file, line: line)
    }

    /// 在按鍵那一排上水平拖曳(快捷列外框往下延伸到分頁列,拖在外框中間會點到分頁列)
    private func dragRow(_ app: XCUIApplication, from: CGFloat, to: CGFloat) {
        let y = app.buttons["termkey-kbd"].frame.midY
        let origin = app.coordinate(withNormalizedOffset: .zero)
        origin.withOffset(CGVector(dx: from, dy: y))
            .press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: to, dy: y)), withVelocity: .slow, thenHoldForDuration: 0)
    }

    private func reveal(_ code: String, _ app: XCUIApplication) -> XCUIElement {
        let key = app.buttons["termkey-\(code)"]
        let width = app.frame.width
        let visible = { key.frame.minX >= 54 && key.frame.maxX <= width }
        for _ in 0..<12 {
            if visible() && key.isHittable { return key }
            if key.frame.midX > width / 2 { dragRow(app, from: width * 0.8, to: width * 0.45) } else { dragRow(app, from: width * 0.35, to: width * 0.7) }
        }
        XCTFail("Cannot reveal \(code)")
        return key
    }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testArrowRepeatStopsOnRelease() {
        let app = launch()
        defer { app.terminate() }
        app.buttons["termkey-down"].press(forDuration: 0.7)
        let count = calls(app)
        let n = Int(count.replacingOccurrences(of: "calls:", with: "")) ?? 0
        XCTAssertGreaterThanOrEqual(n, 2, "Holding an arrow must repeat")
        let changed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in self.calls(app) != count }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 0.3), .timedOut, "Repeating must stop on release")
    }

    func testTerminalKeyBar() {
        let app = launch()
        app.buttons["termkey-up"].tap()
        expectCalls(1, app)
        app.buttons["termkey-enter"].tap()
        expectCalls(2, app)
        XCTAssertTrue(app.buttons["termkey-paste"].exists)

        reveal("ctrl", app).tap()
        expectCalls(3, app)
        XCTAssertEqual(app.buttons["termkey-ctrl"].value as? String, "用一次")
        reveal("t:/", app).tap()
        expectCalls(4, app)
        XCTAssertEqual(app.buttons["termkey-ctrl"].value as? String, "")

        reveal("herdr", app).tap()
        let next = app.buttons["termkey-herdr-n"]
        XCTAssertTrue(next.waitForExistence(timeout: 5))
        next.tap()
        expectCalls(5, app)
        reveal("herdr", app).tap()
        app.buttons["termkey-herdr-close"].tap()
        XCTAssertEqual(calls(app), "calls:5", "Opening confirmation must not close the tab")
        let close = app.buttons["termkey-confirm-close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        close.tap()
        expectCalls(6, app)

        for entry in ["send:up", "send:enter", "mod:ctrl", "send:t:/", "herdr:n", "closeTab"] {
            XCTAssertTrue(app.webViews.staticTexts[entry].exists, "Missing call: \(entry)")
        }
        let width = app.frame.width
        dragRow(app, from: width * 0.8, to: width * 0.3)
        dragRow(app, from: width * 0.3, to: width * 0.8)
        XCTAssertEqual(calls(app), "calls:6", "Scrolling must not send keys")
        _ = reveal("up", app)
        XCTAssertEqual(calls(app), "calls:6")
        shot(app, "term-keybar")

        // iOS 不讓原生按鈕直接叫出網頁的鍵盤:按 ⌨︎ 之後再點一下終端機
        app.buttons["termkey-kbd"].tap()
        let keyboard = app.keyboards.firstMatch
        if !keyboard.waitForExistence(timeout: 2) {
            app.webViews.textViews["terminal-input"].firstMatch.tap()
        }
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5), "After the keyboard button, tapping the terminal must open the software keyboard")
        let bar = app.otherElements["term-keybar"]
        let web = app.webViews.firstMatch
        XCTAssertLessThanOrEqual(bar.frame.maxY, keyboard.frame.minY + 2, "The key bar must be above the keyboard")
        XCTAssertLessThanOrEqual(web.frame.maxY, bar.frame.minY + 2, "The terminal must not extend behind the key bar")
        shot(app, "term-keybar-keyboard")
    }
}
