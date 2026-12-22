import XCTest

final class LicensesTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    private func reveal(_ target: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<9 {
            if target.exists && target.isHittable && app.frame.intersects(target.frame) { return }
            let scroll = app.scrollViews.allElementsBoundByIndex.last(where: { $0.isHittable }) ??
                app.collectionViews.allElementsBoundByIndex.last(where: { $0.isHittable }) ??
                app.tables.allElementsBoundByIndex.last(where: { $0.isHittable }) ?? app
            scroll.swipeUp()
        }
        XCTAssertTrue(target.exists && target.isHittable, "無法顯示 \(target.identifier)")
    }

    private func screenshot(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testSettingsAboutLicensesAndMoshFullTexts() {
        let app = XCUIApplication()
        app.launchArguments = [
            "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW",
            "-settingsFixture", "YES", "-noPush", "YES", "-mode", "board",
            "-faceIDLock", "YES", "-fakeBiometrics", "success"
        ]
        app.launch()
        defer { app.terminate() }

        let project = app.navigationBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "選專案")).firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 20))
        let more = app.buttons.matching(identifier: "more-menu").allElementsBoundByIndex.first { $0.isHittable }
        XCTAssertNotNil(more)
        more?.tap()
        let settings = app.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@", "menu-settings", "設定…")).firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
        settings.tap()

        let about = element(app, "settings-about")
        XCTAssertTrue(element(app, "settings-general").waitForExistence(timeout: 10))
        reveal(about, in: app)
        about.tap()
        let licenses = element(app, "settings-licenses")
        XCTAssertTrue(licenses.waitForExistence(timeout: 10))
        licenses.tap()
        XCTAssertTrue(app.navigationBars["授權"].waitForExistence(timeout: 5))
        XCTAssertTrue(element(app, "licenses-source").exists)
        XCTAssertTrue(app.staticTexts["專案管家是自由軟體，依 GNU 通用公眾授權條款第 3 版或之後的版本授權。"].exists)

        for (id, title) in [
            ("steward", "專案管家"), ("mosh", "mosh 1.4.0"),
            ("protobuf", "protobuf 21.12"), ("swiftterm", "SwiftTerm 1.99.6"),
            ("swiftmath", "SwiftMath 1.7.3")
        ] {
            let component = element(app, "license-\(id)")
            XCTAssertTrue(component.waitForExistence(timeout: 5))
            reveal(component, in: app)
            XCTAssertTrue(component.label.contains(title), "元件名稱不正確：\(component.label)")
        }
        screenshot(app, name: "p3-licenses")

        let mosh = element(app, "license-mosh")
        reveal(mosh, in: app)
        mosh.tap()
        XCTAssertTrue(app.navigationBars["mosh 1.4.0"].waitForExistence(timeout: 5))
        let appStoreStatement = element(app, "license-text-mosh-COPYING.iOS")
        XCTAssertTrue(appStoreStatement.waitForExistence(timeout: 5))
        XCTAssertTrue(appStoreStatement.label.hasPrefix("The Mosh developers are aware"))
        XCTAssertTrue(appStoreStatement.label.contains("we will\nnot object to your distribution of Mosh through the App Store."))
        XCTAssertTrue(app.frame.intersects(appStoreStatement.frame))

        let gplHeading = element(app, "license-heading-GPL-3.0")
        reveal(gplHeading, in: app)
        let gpl = element(app, "license-text-GPL-3.0")
        XCTAssertTrue(gpl.exists)
        XCTAssertTrue(gpl.label.contains("GNU GENERAL PUBLIC LICENSE"))
        XCTAssertTrue(gpl.label.contains("Version 3, 29 June 2007"))
        XCTAssertTrue(gpl.label.contains("How to Apply These Terms to Your New Programs"))
        XCTAssertTrue(app.frame.intersects(gpl.frame))
        XCTAssertFalse(app.staticTexts["無法讀取授權檔案。"].exists)
        screenshot(app, name: "p3-mosh-license")
    }
}
