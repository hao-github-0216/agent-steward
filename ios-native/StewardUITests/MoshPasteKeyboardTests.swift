import XCTest
import UIKit

final class MoshPasteKeyboardTests: XCTestCase {
    private let sample = "PASTE_OK_貼上測試"

    override func setUp() {
        continueAfterFailure = false
        addUIInterruptionMonitor(withDescription: "Allow terminal paste") { alert in
            let allow = alert.buttons.matching(NSPredicate(format: "label IN %@", ["允許貼上", "Allow Paste"])).firstMatch
            guard allow.exists else { return false }
            allow.tap()
            return true
        }
    }

    private func state(_ app: XCUIApplication) -> [String: Any] {
        let probe = app.otherElements["mosh-selection-state"]
        guard probe.exists, let raw = probe.value as? String, let data = raw.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return value
    }

    private func wait(_ app: XCUIApplication, _ message: String, condition: @escaping ([String: Any]) -> Bool,
                      file: StaticString = #filePath, line: UInt = #line) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in condition(self.state(app)) }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 10), .completed, message, file: file, line: line)
    }

    private func recordFailure(_ app: XCUIApplication) {
        addTeardownBlock {
            if (self.testRun?.failureCount ?? 0) > 0 {
                let hierarchy = XCTAttachment(string: app.debugDescription)
                hierarchy.name = "mosh-paste-keyboard-failure-hierarchy"
                hierarchy.lifetime = .keepAlways
                self.add(hierarchy)
                let terminalState = XCTAttachment(string: String(describing: self.state(app)))
                terminalState.name = "mosh-paste-keyboard-failure-state"
                terminalState.lifetime = .keepAlways
                self.add(terminalState)
                let screenshot = XCTAttachment(screenshot: app.screenshot())
                screenshot.name = "mosh-paste-keyboard-failure"
                screenshot.lifetime = .keepAlways
                self.add(screenshot)
            }
            app.terminate()
        }
    }

    private func launchMosh() throws -> (XCUIApplication, XCUIElement) {
        let environment = ProcessInfo.processInfo.environment
        let raw = try XCTUnwrap(environment["MOSH_P2_URL"], "Run scripts/run-mosh-p2-test.sh")
        let url = try XCTUnwrap(URL(string: raw))
        XCTAssertEqual(url.scheme, "http")
        XCTAssertEqual(url.host, "127.0.0.1", "Never connect this test to a production server")
        XCTAssertEqual(url.port, 18891)
        guard url.scheme == "http", url.host == "127.0.0.1", url.port == 18891 else {
            throw NSError(domain: "MoshPasteKeyboardTests", code: 1)
        }
        let password = try XCTUnwrap(environment["MOSH_P2_PASSWORD"])
        let app = XCUIApplication()
        app.launchArguments = [
            "-serverURL", raw, "-noPush", "YES", "-mode", "board", "-currentProject", "",
            "-terminalKeysFixture", "NO", "-settingsFixture", "NO", "-isDemo", "NO", "-demo", "NO",
            "-faceIDLock", "NO", "-terminalConnectionMethod", "moshOnly", "-steward.font", "15",
            "-moshSelectionTesting", "YES", "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW"
        ]
        app.launch()
        recordFailure(app)
        let passwordField = app.secureTextFields["login.password"]
        let board = app.buttons["看板"].firstMatch
        let loginReady = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            passwordField.exists || board.exists
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [loginReady], timeout: 15), .completed)
        if passwordField.exists {
            passwordField.tap()
            passwordField.typeText(password + "\n")
        }
        XCTAssertTrue(board.waitForExistence(timeout: 15))
        let projectMenu = app.navigationBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ OR label BEGINSWITH %@", "選專案", "雜務")).firstMatch
        XCTAssertTrue(projectMenu.waitForExistence(timeout: 5))
        projectMenu.tap()
        let miscellaneous = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "雜務")).firstMatch
        XCTAssertTrue(miscellaneous.waitForExistence(timeout: 5))
        miscellaneous.tap()
        app.buttons["終端機"].firstMatch.tap()
        let terminal = app.descendants(matching: .any)["mosh-terminal"].firstMatch
        XCTAssertTrue(terminal.waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["mosh-status"].firstMatch.waitForExistence(timeout: 10))
        wait(app, "The real native mosh terminal must be connected") {
            $0["connection"] as? String == "mosh" && ($0["cellWidth"] as? Double ?? 0) > 0 && ($0["cellHeight"] as? Double ?? 0) > 0
        }
        return (app, terminal)
    }

    private func pasteButton(_ app: XCUIApplication) -> XCUIElement {
        let key = app.buttons["termkey-paste"]
        let width = app.frame.width
        let origin = app.coordinate(withNormalizedOffset: .zero)
        for _ in 0..<12 {
            if key.frame.minX >= 54, key.frame.maxX <= width, key.isHittable { return key }
            let y = app.buttons["termkey-kbd"].frame.midY
            let start = key.frame.midX > width / 2 ? width * 0.8 : width * 0.35
            let end = key.frame.midX > width / 2 ? width * 0.45 : width * 0.7
            origin.withOffset(CGVector(dx: start, dy: y)).press(
                forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: end, dy: y)),
                withVelocity: .slow, thenHoldForDuration: 0)
        }
        XCTFail("Cannot reveal the terminal paste button")
        return key
    }

    private func paste(_ text: String, into app: XCUIApplication) {
        UIPasteboard.general.string = text
        let key = pasteButton(app)
        XCTAssertTrue(key.isEnabled, "Plain text on UIPasteboard must enable the paste button")
        key.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for application in [app, springboard] {
            let allow = application.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["允許貼上", "Allow Paste"])).firstMatch
            if allow.exists { allow.tap() }
        }
    }

    func testPasteReachesNativeMoshTerminal() throws {
        let (app, _) = try launchMosh()
        paste(sample, into: app)
        wait(app, "Tapping termkey-paste must echo PASTE_OK_貼上測試 in the real bash terminal") { value in
            let rows = value["rows"] as? [[String: Any]] ?? []
            return rows.contains { ($0["text"] as? String)?.contains(self.sample) == true }
        }
    }

    func testKeyboardButtonTogglesWithoutTerminalTap() throws {
        let (app, terminal) = try launchMosh()
        let keyboard = app.keyboards.firstMatch
        terminal.tap()
        XCTAssertFalse(keyboard.waitForExistence(timeout: 3), "An unarmed terminal tap must not open the keyboard")
        app.buttons["termkey-kbd"].tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3), "One keyboard-button tap must open the keyboard without a terminal tap")
        XCTAssertEqual(app.buttons["termkey-kbd"].value as? String, "輸入中")
        app.buttons["termkey-kbd"].tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 3), "The second keyboard-button tap must dismiss the keyboard")
        XCTAssertEqual(app.buttons["termkey-kbd"].value as? String, "")
        terminal.tap()
        XCTAssertFalse(keyboard.waitForExistence(timeout: 3), "A terminal tap after dismissal must not reopen the keyboard")
    }

    func testPasteReachesWebTerminalBridge() {
        let app = XCUIApplication()
        app.launchArguments = [
            "-terminalKeysFixture", "YES", "-noPush", "YES", "-mode", "board",
            "-isDemo", "NO", "-demo", "NO", "-settingsFixture", "NO", "-faceIDLock", "NO",
            "-terminalConnectionMethod", "web", "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW"
        ]
        app.launch()
        recordFailure(app)
        let tab = app.buttons["終端機"].firstMatch
        XCTAssertTrue(tab.waitForExistence(timeout: 10))
        tab.tap()
        XCTAssertTrue(app.webViews.staticTexts["calls:0"].waitForExistence(timeout: 10))
        paste(sample, into: app)
        XCTAssertTrue(app.webViews.staticTexts["paste:\"\(sample)\""].waitForExistence(timeout: 10),
                      "The real paste button must deliver clipboard text to the web terminal bridge")
        XCTAssertTrue(app.webViews.staticTexts["calls:1"].exists, "One paste tap must send the text exactly once")
    }
}
