import XCTest

final class PDFInkVectorTests: XCTestCase {
    private var appUnderTest: XCUIApplication?

    override func setUp() { continueAfterFailure = false }

    override func tearDown() {
        if let app = appUnderTest {
            let screenshot = XCTAttachment(screenshot: app.screenshot())
            screenshot.name = "\(name)-final"
            screenshot.lifetime = .keepAlways
            add(screenshot)
            let hierarchy = XCTAttachment(string: app.debugDescription)
            hierarchy.name = "\(name)-hierarchy"
            hierarchy.lifetime = .keepAlways
            add(hierarchy)
            app.terminate()
        }
        appUnderTest = nil
        super.tearDown()
    }

    private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any)[identifier].firstMatch
    }

    private func launch(failure: String = "none") -> XCUIApplication {
        let app = XCUIApplication()
        appUnderTest = app
        app.launchArguments = [
            "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW",
            "-settingsFixture", "YES", "-lockFixture", "NO", "-faceIDLock", "NO",
            "-fakeBiometrics", "success", "-noPush", "YES", "-demo", "NO", "-isDemo", "NO",
            "-settingsFixtureLocked", "NO", "-settingsFixtureLoggedOut", "NO",
            "-settingsFixtureNoDevice", "NO", "-settingsFixtureMissingDevice", "NO",
            "-settingsFixtureFailure", "NO", "-pdfMarkupTestEdit", "YES",
            "-pdfInkFixture", "YES", "-pdfInkFixtureFailure", failure,
            "-mode", "code", "-codeSection", "files", "-resetReadingPositions", "YES",
            "-openURL", "agentsteward://project/pdf-lock-fixture/code?file=notes.pdf",
            "-resetCodeLayout", "YES"
        ]
        app.launch()
        XCTAssertTrue(element(app, "pdf-view").waitForExistence(timeout: 15), app.debugDescription)
        return app
    }

    private func saveAndReadState(_ app: XCUIApplication, posts: Int) throws -> [String: Any] {
        let markup = element(app, "pdf-markup")
        XCTAssertTrue(markup.waitForExistence(timeout: 5), app.debugDescription)
        markup.tap()
        // iPhone 開著檔案時頂端沒有「更多」選單，按返回回到有選單的頁面;存檔在背景繼續跑
        func hittableMore() -> XCUIElement? {
            app.buttons.matching(identifier: "more-menu").allElementsBoundByIndex.first { $0.isHittable }
        }
        var more = hittableMore()
        let back = app.buttons["BackButton"].firstMatch
        for _ in 0..<3 where more == nil && back.exists {
            // 存檔中返回鍵回報為不可點，直接點它的位置
            back.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            _ = app.buttons["more-menu"].firstMatch.waitForExistence(timeout: 5)
            more = hittableMore()
        }
        XCTAssertNotNil(more, app.debugDescription)
        more?.tap()
        let settings = app.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@", "menu-settings", "設定…")).firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 5), app.debugDescription)
        settings.tap()
        // iPhone 的設定先顯示分類清單，探針在分類頁裡;iPad 已經並排顯示
        let probe = element(app, "fixture-pdf-ink")
        let general = element(app, "settings-general")
        if !probe.waitForExistence(timeout: 3), general.waitForExistence(timeout: 5) { general.tap() }
        XCTAssertTrue(probe.waitForExistence(timeout: 10), app.debugDescription)
        let saved = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard let data = probe.label.data(using: .utf8),
                  let state = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
            return state["get"] as? Int == 1 && state["post"] as? Int == posts && state["rawAfterInk"] as? Bool == true
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [saved], timeout: 10), .completed, app.debugDescription)
        XCTAssertFalse(app.alerts["存檔失敗"].exists, app.debugDescription)
        XCTAssertFalse(element(app, "pdf-markup-unsaved").exists, app.debugDescription)
        let stateData = try XCTUnwrap(probe.label.data(using: .utf8))
        let attachment = XCTAttachment(data: stateData, uniformTypeIdentifier: "public.json")
        attachment.name = "saved-pdf-appearance"
        attachment.lifetime = .keepAlways
        add(attachment)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: stateData) as? [String: Any])
    }

    private func assertPreserved(_ state: [String: Any]) {
        XCTAssertEqual(state["valid"] as? Bool, true)
        XCTAssertEqual(state["akPreserved"] as? Bool, true)
        // 標註本身不能多出欄位，否則 Apple 標示會把手寫當成圖片、不能再編輯
        XCTAssertEqual(state["markerOnAnnotation"] as? Bool, false)
        XCTAssertEqual(state["rectPreserved"] as? Bool, true)
    }

    func testSaveReplacesAppleStampImageWithVectorAppearance() throws {
        let state = try saveAndReadState(launch(), posts: 1)
        assertPreserved(state)
        XCTAssertEqual(state["image"] as? Bool, false)
        XCTAssertEqual(state["stroke"] as? Bool, true)
        XCTAssertEqual(state["marker"] as? Bool, true)
        XCTAssertEqual(state["pending"] as? Int, 0)
        XCTAssertEqual(state["replaced"] as? Int, 1)
    }

    func testInkListFailureDoesNotFailPDFSave() throws {
        let state = try saveAndReadState(launch(failure: "get"), posts: 0)
        assertPreserved(state)
        XCTAssertEqual(state["image"] as? Bool, true)
        XCTAssertEqual(state["stroke"] as? Bool, false)
        XCTAssertEqual(state["marker"] as? Bool, false)
        XCTAssertEqual(state["replaced"] as? Int, 0)
    }

    func testInkConversionFailureDoesNotFailPDFSave() throws {
        let state = try saveAndReadState(launch(failure: "post"), posts: 1)
        assertPreserved(state)
        XCTAssertEqual(state["image"] as? Bool, true)
        XCTAssertEqual(state["stroke"] as? Bool, false)
        XCTAssertEqual(state["marker"] as? Bool, false)
        XCTAssertEqual(state["replaced"] as? Int, 0)
    }
}
