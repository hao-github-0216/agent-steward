import XCTest

final class LockTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    private func launch(biometrics: String = "cancel", cold: Bool = true, enabled: Bool = true,
                        demo: Bool = false, delay: Double = 0.05, extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW",
            "-settingsFixture", "YES", "-noPush", "YES", "-mode", "board",
            "-lockFixture", cold ? "YES" : "NO", "-faceIDLock", enabled ? "YES" : "NO",
            "-fakeBiometrics", biometrics, "-fakeBiometricsDelay", String(delay),
            "-demo", demo ? "YES" : "NO"
        ] + extra
        app.launch()
        return app
    }

    private func mainScreen(_ app: XCUIApplication) -> XCUIElement {
        app.navigationBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "選專案")).firstMatch
    }

    func testColdStartAutomaticallyUnlocksWithDeviceProof() {
        let app = launch(biometrics: "success", delay: 5)
        defer { app.terminate() }
        XCTAssertTrue(app.staticTexts["lock.screen"].waitForExistence(timeout: 10))
        XCTAssertFalse(mainScreen(app).exists)
        XCTAssertTrue(mainScreen(app).waitForExistence(timeout: 20))
        XCTAssertFalse(app.staticTexts["lock.screen"].exists)
        XCTAssertFalse(app.secureTextFields["login.password"].exists)
    }

    func testCanceledBiometricsStaysLockedAndOffersPassword() {
        let app = launch()
        defer { app.terminate() }
        XCTAssertTrue(app.staticTexts["lock.screen"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["lock.error"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["lock.unlock"].exists)
        XCTAssertFalse(mainScreen(app).exists)
        app.buttons["lock.password"].tap()
        XCTAssertTrue(app.secureTextFields["login.password"].waitForExistence(timeout: 5))
    }

    func testServerLockedResponseShowsNativeLockScreen() {
        let app = launch(cold: false, extra: ["-settingsFixtureLocked", "YES"])
        defer { app.terminate() }
        XCTAssertTrue(app.staticTexts["lock.screen"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["lock.error"].waitForExistence(timeout: 10))
        XCTAssertFalse(mainScreen(app).exists)
        XCTAssertEqual(app.webViews.count, 0)
    }

    func testDemoDoesNotShowLockScreen() {
        let app = launch(demo: true)
        defer { app.terminate() }
        XCTAssertTrue(app.buttons.matching(identifier: "more-menu").firstMatch.waitForExistence(timeout: 20))
        XCTAssertFalse(app.staticTexts["lock.screen"].exists)
        XCTAssertFalse(app.secureTextFields["login.password"].exists)
    }

    func testFirstUsePasswordUnlocksExistingSessionOrLogsInAndRegistersDevice() {
        for loggedOut in [false, true] {
            XCTContext.runActivity(named: loggedOut ? "new-login" : "existing-session") { _ in
                let app = launch(biometrics: "success", extra: [
                    "-settingsFixtureNoDevice", "YES", "-settingsFixtureLoggedOut", loggedOut ? "YES" : "NO"
                ])
                defer { app.terminate() }
                let password = app.secureTextFields["login.password"]
                XCTAssertTrue(password.waitForExistence(timeout: 10))
                XCTAssertTrue(app.staticTexts["第一次使用，請輸入管家密碼"].exists)
                password.tap()
                password.typeText("fixture-password")
                app.buttons["登入"].tap()
                XCTAssertTrue(mainScreen(app).waitForExistence(timeout: 20))
                XCTAssertFalse(app.staticTexts["lock.screen"].exists)
            }
        }
    }

    func testRevokedDeviceFallsBackToPassword() {
        let app = launch(biometrics: "success", extra: ["-settingsFixtureMissingDevice", "YES"])
        defer { app.terminate() }
        XCTAssertTrue(app.secureTextFields["login.password"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["第一次使用，請輸入管家密碼"].exists)
    }

    func testDisabledFaceIDUsesPasswordForServerLock() {
        let app = launch(cold: false, enabled: false, extra: ["-settingsFixtureLocked", "YES"])
        defer { app.terminate() }
        XCTAssertTrue(app.secureTextFields["login.password"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["lock.screen"].exists)
        XCTAssertFalse(mainScreen(app).exists)
    }
}
