import XCTest

final class ReadingPositionTests: XCTestCase {
    private var appUnderTest: XCUIApplication?
    private let project = "pdf-lock-fixture"

    override func setUp() { continueAfterFailure = false }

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

    private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any)[identifier].firstMatch
    }

    private func link(_ path: String) -> URL {
        URL(string: "agentsteward://project/\(project)/code?file=\(path)")!
    }

    private func launch(_ path: String, reset: Bool = true) -> XCUIApplication {
        let app = XCUIApplication()
        appUnderTest = app
        app.launchArguments = [
            "-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW",
            "-settingsFixture", "YES", "-lockFixture", "NO", "-faceIDLock", "NO",
            "-noPush", "YES", "-demo", "NO", "-isDemo", "NO",
            "-settingsFixtureLocked", "NO", "-settingsFixtureLoggedOut", "NO",
            "-settingsFixtureNoDevice", "NO", "-settingsFixtureMissingDevice", "NO",
            "-settingsFixtureFailure", "NO", "-pdfMarkupTestEdit", "NO",
            "-mode", "code", "-codeSection", "files", "-codeSidebar", "YES",
            "-openURL", link(path).absoluteString, "-resetCodeLayout", "YES"
        ]
        if reset { app.launchArguments += ["-resetReadingPositions", "YES"] }
        app.launch()
        XCTAssertTrue(element(app, "tab-file:\(path)").waitForExistence(timeout: 15), app.debugDescription)
        return app
    }

    private func openOtherFile(_ app: XCUIApplication, _ path: String) {
        if UIDevice.current.userInterfaceIdiom == .phone {
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
        let row = element(app, "row-\(path)")
        XCTAssertTrue(row.waitForExistence(timeout: 5), app.debugDescription)
        row.tap()
        waitFor("the other file is selected", app) { self.element(app, "tab-file:\(path)").isSelected }
    }

    private func returnToTab(_ app: XCUIApplication, _ path: String) {
        let tab = element(app, "tab-file:\(path)")
        XCTAssertTrue(tab.waitForExistence(timeout: 5), app.debugDescription)
        tab.tap()
        waitFor("the original file is selected", app) { tab.isSelected }
    }

    private func waitFor(_ description: String, _ app: XCUIApplication, condition: @escaping () -> Bool) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in condition() }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 8), .completed, "\(description)\n\(app.debugDescription)")
    }

    private func dragUp(_ view: XCUIElement, distance: CGFloat) {
        let start = view.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.85))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -distance)),
                    withVelocity: .fast, thenHoldForDuration: 0.2)
    }

    private func movePDFToThirdPage(_ app: XCUIApplication) -> XCUIElement {
        let pdf = element(app, "pdf-view")
        XCTAssertTrue(pdf.waitForExistence(timeout: 10), app.debugDescription)
        waitFor("PDF width-fit scale is ready", app) { (pdf.value as? String)?.contains("100%") == true }
        let heading = pdf.staticTexts["Reading PDF page 3"].firstMatch
        for _ in 0..<20 {
            let offset = heading.exists ? heading.frame.minY - pdf.frame.minY : pdf.frame.height
            if (-220 ... -60).contains(offset) { break }
            let delta = offset + 120
            let distance = min(abs(delta) * 0.7, pdf.frame.height * 0.4)
            let start = pdf.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: delta > 0 ? 0.8 : 0.2))
            start.press(forDuration: 0.05,
                        thenDragTo: start.withOffset(CGVector(dx: 0, dy: delta > 0 ? -distance : distance)),
                        withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        XCTAssertTrue(heading.exists, app.debugDescription)
        XCTAssertTrue((-220 ... -60).contains(heading.frame.minY - pdf.frame.minY),
                      "The viewport must be inside page three before testing restoration.\n\(app.debugDescription)")
        return pdf
    }

    private func pdfPage(_ pdf: XCUIElement) -> Int? {
        let value = pdf.value as? String ?? ""
        return value.components(separatedBy: "page=").last.flatMap(Int.init)
    }

    private func pdfZoom(_ pdf: XCUIElement) -> Int? {
        let value = pdf.value as? String ?? ""
        return value.components(separatedBy: "%").first
            .flatMap { Int($0.filter(\.isNumber)) }
    }

    private func textLine(_ app: XCUIApplication, _ number: Int) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", String(format: "Reading line %03d", number))).firstMatch
    }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testPDFRestoresPageAndRelativeZoomAfterSwitchingTabs() {
        let app = launch("notes.pdf")
        let pdf = movePDFToThirdPage(app)
        pdf.pinch(withScale: 2.2, velocity: 1)
        waitFor("PDF is zoomed to twice the width-fit scale", app) { (190...210).contains(self.pdfZoom(pdf) ?? 0) }
        shot(app, "readpos-01-pdf-before-switch")
        openOtherFile(app, "reading.txt")
        returnToTab(app, "notes.pdf")
        let restored = element(app, "pdf-view")
        waitFor("PDF restores page three and 200 percent zoom", app) {
            self.pdfPage(restored) == 3 && (190...210).contains(self.pdfZoom(restored) ?? 0)
        }
        shot(app, "readpos-01-pdf-restored")
        XCTAssertEqual(pdfPage(restored), 3)
        XCTAssertEqual(Double(pdfZoom(restored) ?? 0), 200, accuracy: 10)
    }

    func testPDFShowsCurrentPageWhileScrollingThenFades() {
        let app = launch("notes.pdf")
        let pdf = movePDFToThirdPage(app)
        // 捲動後馬上出現,頁碼是畫面中間那頁
        pdf.swipeUp(velocity: .slow)
        let badge = element(app, "pdf-page-badge")
        XCTAssertTrue(badge.waitForExistence(timeout: 2), app.debugDescription)
        let label = badge.label
        shot(app, "readpos-05-pdf-page-badge")
        XCTAssertTrue(label.hasPrefix("第 3 頁") || label.hasPrefix("第 4 頁"), label)
        XCTAssertTrue(label.contains("共 "), label)
        // 停下後淡出
        waitFor("page badge fades out", app) { !badge.exists }
    }

    func testTextRestoresNearLine300AfterSwitchingTabs() {
        let app = launch("reading.txt")
        let target = textLine(app, 300)
        XCTAssertTrue(textLine(app, 1).waitForExistence(timeout: 10), app.debugDescription)
        let scroll = app.scrollViews.matching(NSPredicate(format: "label != %@", "分頁")).firstMatch
        for _ in 0..<25 {
            if target.exists && target.isHittable { break }
            dragUp(scroll, distance: scroll.frame.height * 0.6)
        }
        XCTAssertTrue(target.isHittable, app.debugDescription)
        XCTAssertFalse(textLine(app, 1).isHittable)
        shot(app, "readpos-02-text-before-switch")
        openOtherFile(app, "notes.pdf")
        returnToTab(app, "reading.txt")
        waitFor("line 300 is visible again", app) { target.exists && target.isHittable }
        shot(app, "readpos-02-text-restored")
        XCTAssertTrue(target.isHittable, app.debugDescription)
        XCTAssertFalse(textLine(app, 1).isHittable)
    }

    func testMarkdownRestoresMiddleHeadingAfterSwitchingTabs() {
        let app = launch("reading.md")
        let web = element(app, "markdown-view")
        XCTAssertTrue(web.waitForExistence(timeout: 10), app.debugDescription)
        let first = app.staticTexts["Reading first paragraph."]
        let heading = app.staticTexts["Reading middle heading"]
        waitFor("Markdown has rendered", app) { first.exists && first.isHittable }
        for _ in 0..<80 {
            if heading.exists && heading.isHittable { break }
            dragUp(web, distance: web.frame.height * 0.6)
        }
        XCTAssertTrue(heading.isHittable, app.debugDescription)
        XCTAssertFalse(first.isHittable)
        shot(app, "readpos-03-markdown-before-switch")
        openOtherFile(app, "notes.pdf")
        returnToTab(app, "reading.md")
        waitFor("the middle heading is visible again", app) { heading.exists && heading.isHittable }
        shot(app, "readpos-03-markdown-restored")
        XCTAssertTrue(heading.isHittable, app.debugDescription)
        XCTAssertFalse(first.isHittable)
    }

    func testPDFRestoresThirdPageAfterRelaunch() {
        var app = launch("notes.pdf")
        let pdf = movePDFToThirdPage(app)
        waitFor("PDF is on page three before termination", app) { self.pdfPage(pdf) == 3 }
        shot(app, "readpos-04-pdf-before-termination")
        app.terminate()
        app = launch("notes.pdf", reset: false)
        let restored = element(app, "pdf-view")
        waitFor("PDF restores page three after relaunch", app) { self.pdfPage(restored) == 3 }
        shot(app, "readpos-04-pdf-relaunched")
        XCTAssertEqual(pdfPage(restored), 3)
    }
}
