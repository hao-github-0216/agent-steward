import XCTest
import UIKit

final class PairingTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
        addUIInterruptionMonitor(withDescription: "Allow pairing link paste") { alert in
            let allow = alert.buttons.matching(NSPredicate(format: "label IN %@", ["允許貼上", "Allow Paste"])).firstMatch
            guard allow.exists else { return false }
            allow.tap()
            return true
        }
    }

    private var environment: [String: String] { ProcessInfo.processInfo.environment }

    private func isolatedURL(_ key: String = "PAIRING_URL") throws -> String {
        let raw = try XCTUnwrap(environment[key], "Run scripts/run-pairing-test.sh inside sim-lock")
        let url = try XCTUnwrap(URL(string: raw))
        XCTAssertEqual(url.scheme, "http")
        XCTAssertTrue(["127.0.0.1", "localhost"].contains(url.host ?? ""))
        XCTAssertNotEqual(url.port, 8791, "Never connect pairing tests to the production steward")
        guard url.scheme == "http", ["127.0.0.1", "localhost"].contains(url.host ?? ""),
              let port = url.port, port > 1024, port != 8791 else {
            throw NSError(domain: "PairingTests", code: 1)
        }
        return raw
    }

    private func launch(server: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-noPush", "YES", "-mode", "board", "-isDemo", "NO", "-demo", "NO",
            "-settingsFixture", "NO", "-terminalKeysFixture", "NO", "-faceIDLock", "YES",
            "-fakeBiometrics", "success", "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW"
        ]
        if let server { app.launchArguments += ["-serverURL", server] }
        app.launch()
        addTeardownBlock {
            if (self.testRun?.failureCount ?? 0) > 0 {
                let hierarchy = XCTAttachment(string: app.debugDescription)
                hierarchy.name = "pairing-failure-hierarchy"
                hierarchy.lifetime = .keepAlways
                self.add(hierarchy)
                let screenshot = XCTAttachment(screenshot: app.screenshot())
                screenshot.name = "pairing-failure"
                screenshot.lifetime = .keepAlways
                self.add(screenshot)
            }
            app.terminate()
        }
        return app
    }

    private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    private func reveal(_ target: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<8 {
            if target.exists && target.isHittable && app.frame.intersects(target.frame) { return }
            let form = app.collectionViews.allElementsBoundByIndex.filter { $0.isHittable }
                .max { $0.frame.height < $1.frame.height }
            if let form { form.swipeUp() }
            else { app.swipeUp() }
        }
        XCTAssertTrue(target.exists && target.isHittable, "Cannot reveal \(target.identifier)")
    }

    private func screenshot(_ app: XCUIApplication, _ name: String) throws {
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = "pairB-" + name
        attachment.lifetime = .keepAlways
        add(attachment)
        let documents = try XCTUnwrap(FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first)
        try FileManager.default.createDirectory(at: documents, withIntermediateDirectories: true)
        try screenshot.pngRepresentation.write(to: documents.appendingPathComponent("pairB-\(name).png"))
    }

    private func assertDashboard(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let board = app.buttons.matching(NSPredicate(format: "label IN %@", ["看板", "Board"])).firstMatch
        XCTAssertTrue(board.waitForExistence(timeout: 15), "Pairing must reach the dashboard without a password", file: file, line: line)
        XCTAssertFalse(app.secureTextFields["login.password"].exists, file: file, line: line)
    }

    private func enterManually(_ app: XCUIApplication, url: String, code: String) {
        let manual = element(app, "pairing-manual")
        XCTAssertTrue(manual.waitForExistence(timeout: 10))
        manual.tap()
        let address = app.textFields["server-url"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        address.typeText(url)
        let pairingCode = app.textFields["pairing-code"]
        pairingCode.tap()
        pairingCode.typeText(code)
        XCTAssertEqual(pairingCode.value as? String, String(code.prefix(4)) + "-" + String(code.dropFirst(4)))
    }

    private func submit(_ app: XCUIApplication) {
        let connect = app.buttons["pairing-connect"]
        reveal(connect, in: app)
        connect.tap()
    }

    private func openServers(_ app: XCUIApplication) {
        let more = app.buttons.matching(identifier: "more-menu").allElementsBoundByIndex.first { $0.isHittable }
        XCTAssertNotNil(more)
        more?.tap()
        let settings = app.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@", "menu-settings", "設定…")).firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
        settings.tap()
        let servers = element(app, "settings-servers")
        XCTAssertTrue(servers.waitForExistence(timeout: 10))
        servers.tap()
        XCTAssertTrue(element(app, "servers-list").waitForExistence(timeout: 5))
    }

    func testFreshInstallOpensColdPairingLink() throws {
        _ = try isolatedURL()
        let app = launch()
        XCTAssertTrue(element(app, "pairing-manual").waitForExistence(timeout: 10))
        XCTAssertTrue(element(app, "pairing-scan-unavailable").exists, "The simulator must offer manual entry instead of an unsupported scanner")
        try screenshot(app, "setup")
        app.terminate()
        NSLog("PAIRING_OPEN_URL_READY")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let open = springboard.buttons.matching(NSPredicate(format: "label IN %@", ["打開", "Open"])).firstMatch
        let opening = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            open.exists || app.state == .runningForeground
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [opening], timeout: 5), .completed)
        if open.exists { open.tap() }
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
        assertDashboard(app)
        try screenshot(app, "deep-link-board")
        let allowNotifications = springboard.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["允許", "Allow"])).firstMatch
        if allowNotifications.waitForExistence(timeout: 3) { allowNotifications.tap() }
    }

    func testManualPairingReachesDashboard() throws {
        let url = try isolatedURL()
        let code = try XCTUnwrap(environment["PAIRING_CODE"])
        let app = launch()
        enterManually(app, url: url, code: code)
        try screenshot(app, "manual")
        submit(app)
        assertDashboard(app)
    }

    func testInvalidCodeShowsTheServerError() throws {
        let app = launch()
        enterManually(app, url: try isolatedURL(), code: try XCTUnwrap(environment["PAIRING_BAD_CODE"]))
        submit(app)
        let error = app.staticTexts["pairing-error"]
        XCTAssertTrue(error.waitForExistence(timeout: 15))
        XCTAssertEqual(error.label, try XCTUnwrap(environment["PAIRING_ERROR"]))
        XCTAssertFalse(element(app, "tailscale-guide").exists)
        XCTAssertFalse(app.secureTextFields["login.password"].exists)
        try screenshot(app, "invalid-code")
    }

    func testRememberedServersSwitchRenameAndRemove() throws {
        let first = try isolatedURL()
        let second = try isolatedURL("PAIRING_SECOND_URL")
        let app = launch()
        enterManually(app, url: first, code: try XCTUnwrap(environment["PAIRING_CODE"]))
        submit(app)
        assertDashboard(app)
        openServers(app)
        let add = app.buttons["servers-add"]
        XCTAssertTrue(add.waitForExistence(timeout: 5))
        add.tap()
        enterManually(app, url: second, code: try XCTUnwrap(environment["PAIRING_SECOND_CODE"]))
        submit(app)
        assertDashboard(app)
        openServers(app)
        let firstRow = app.buttons["server-row-\(first)"]
        let secondRow = app.buttons["server-row-\(second)"]
        XCTAssertTrue(firstRow.waitForExistence(timeout: 5))
        XCTAssertTrue(secondRow.exists)
        XCTAssertTrue(secondRow.label.contains("使用中"))
        XCTAssertTrue(element(app, "server-unencrypted-\(second)").exists)
        try screenshot(app, "servers")
        firstRow.press(forDuration: 1)
        let rename = app.buttons["重新命名"]
        XCTAssertTrue(rename.waitForExistence(timeout: 5))
        rename.tap()
        let field = app.alerts.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        if let value = field.value as? String { field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count)) }
        field.typeText("Office Mac")
        app.alerts.buttons["儲存"].tap()
        XCTAssertTrue(firstRow.label.contains("Office Mac"))
        firstRow.tap()
        assertDashboard(app)
        openServers(app)
        XCTAssertTrue(app.buttons["server-row-\(first)"].label.contains("使用中"))
        XCTAssertTrue(app.buttons["server-row-\(first)"].label.contains("Office Mac"))
        app.buttons["server-row-\(second)"].swipeLeft()
        let remove = app.buttons["移除"]
        XCTAssertTrue(remove.waitForExistence(timeout: 5))
        remove.tap()
        XCTAssertTrue(app.buttons["server-row-\(second)"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["server-row-\(first)"].exists)
        app.terminate()
        app.launch()
        assertDashboard(app)
        openServers(app)
        XCTAssertTrue(app.buttons["server-row-\(first)"].label.contains("Office Mac"))
        XCTAssertFalse(app.buttons["server-row-\(second)"].exists)
    }

    func testUnreachableTailnetShowsOfflineGuidance() throws {
        let app = launch(server: "https://nope.tail0000.ts.net/")
        let guide = element(app, "tailscale-guide")
        XCTAssertTrue(guide.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["tailscale-retry"].exists)
        XCTAssertTrue(element(app, "tailscale-app-store").exists)
        XCTAssertTrue(app.staticTexts["這台手機要先安裝 Tailscale，並登入跟電腦同一個帳號"].exists)
        try screenshot(app, "tailscale")
    }

    func testUnreachablePairingShowsTailscaleGuidance() throws {
        let app = launch()
        enterManually(app, url: "https://nope.tail0000.ts.net/", code: "ABCDEFGH")
        submit(app)
        XCTAssertTrue(element(app, "tailscale-guide").waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["tailscale-retry"].exists)
        XCTAssertTrue(element(app, "tailscale-app-store").exists)
        XCTAssertTrue(app.staticTexts["pairing-error"].exists)
        try screenshot(app, "tailscale-pairing")
    }

    func testPastedPairingLinkUsesFallbackURL() throws {
        _ = try isolatedURL()
        let app = launch()
        element(app, "pairing-manual").tap()
        let address = app.textFields["server-url"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        UIPasteboard.general.string = try XCTUnwrap(environment["PAIRING_FALLBACK_LINK"])
        address.press(forDuration: 1)
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label IN %@", ["貼上", "Paste"])).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        paste.tap()
        let code = try XCTUnwrap(environment["PAIRING_CODE"])
        XCTAssertEqual(app.textFields["pairing-code"].value as? String, String(code.prefix(4)) + "-" + String(code.dropFirst(4)))
        submit(app)
        assertDashboard(app)
    }
}
