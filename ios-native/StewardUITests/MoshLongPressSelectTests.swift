import XCTest
import UIKit

final class MoshLongPressSelectTests: XCTestCase {
    private let sample = "SELECT_ME_長按測試"

    override func setUp() {
        continueAfterFailure = false
    }

    private func state(_ app: XCUIApplication) -> [String: Any] {
        let probe = app.otherElements["mosh-selection-state"]
        guard probe.exists, let raw = probe.value as? String, let data = raw.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return value
    }

    private func rows(_ state: [String: Any]) -> [[String: Any]] {
        state["rows"] as? [[String: Any]] ?? []
    }

    private func wait(_ app: XCUIApplication, _ message: String, condition: @escaping ([String: Any]) -> Bool,
                      file: StaticString = #filePath, line: UInt = #line) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in condition(self.state(app)) }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 10), .completed, message, file: file, line: line)
    }

    private func copyButton(_ app: XCUIApplication) -> XCUIElement {
        app.menuItems.matching(NSPredicate(format: "label IN %@", ["拷貝", "複製", "Copy"])).firstMatch
    }

    private func launch() throws -> (XCUIApplication, XCUIElement) {
        let environment = ProcessInfo.processInfo.environment
        let raw = try XCTUnwrap(environment["MOSH_P2_URL"], "Run scripts/run-mosh-p2-test.sh")
        let url = try XCTUnwrap(URL(string: raw))
        XCTAssertEqual(url.scheme, "http")
        XCTAssertEqual(url.host, "127.0.0.1", "Never connect this test to a production server")
        XCTAssertEqual(url.port, 18891)
        guard url.scheme == "http", url.host == "127.0.0.1", url.port == 18891 else {
            throw NSError(domain: "MoshLongPressSelectTests", code: 1)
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
        addTeardownBlock {
            if (self.testRun?.failureCount ?? 0) > 0 {
                let hierarchy = XCTAttachment(string: app.debugDescription)
                hierarchy.name = "mosh-selection-failure-hierarchy"
                hierarchy.lifetime = .keepAlways
                self.add(hierarchy)
                let screenshot = XCTAttachment(screenshot: app.screenshot())
                screenshot.name = "mosh-selection-failure"
                screenshot.lifetime = .keepAlways
                self.add(screenshot)
            }
            app.terminate()
        }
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
        wait(app, "The native mosh terminal must be connected and have valid cell geometry") {
            $0["connection"] as? String == "mosh" && ($0["cellWidth"] as? Double ?? 0) > 0 && ($0["cellHeight"] as? Double ?? 0) > 0
        }
        let keyboard = app.keyboards.firstMatch
        app.buttons["termkey-kbd"].tap()
        terminal.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 3), "An armed terminal tap must still open the keyboard")
        // Bash 開啟滑鼠追蹤，並把實際收到的 SGR 滾輪事件顯示在第十二列。
        let command = "stty -echo -icanon; printf '\\033[?1002h\\033[?1006h\\033[2J\\033[H\\033[6;3HSELECT_ME_\\351\\225\\267\\346\\214\\211\\346\\270\\254\\350\\251\\246\\033[8;1H'; while IFS= read -r -d M report; do case \"$report\" in *'[<64;'*|*'[<65;'*) printf '\\033[12;1HWHEEL_SEEN';; esac; done"
        app.typeText(command + "\n")
        wait(app, "Real mosh output must contain the sample with mouse tracking enabled") { value in
            value["mouseTracking"] as? Bool == true && self.rows(value).contains { ($0["text"] as? String)?.contains(self.sample) == true }
        }
        app.buttons["termkey-kbd"].tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 3))
        wait(app, "The sample must remain visible after the terminal resizes") { value in
            self.rows(value).contains { ($0["text"] as? String)?.contains(self.sample) == true }
        }
        return (app, terminal)
    }

    private func sampleCoordinates(_ app: XCUIApplication, _ terminal: XCUIElement) throws -> (XCUICoordinate, XCUICoordinate, CGRect) {
        let value = state(app)
        let width = try XCTUnwrap(value["cellWidth"] as? Double)
        let height = try XCTUnwrap(value["cellHeight"] as? Double)
        let offset = try XCTUnwrap(value["offsetY"] as? Double)
        let row = try XCTUnwrap(rows(value).first { ($0["text"] as? String)?.contains(sample) == true }?["row"] as? Int)
        let frame = terminal.frame
        let y = frame.minY + (CGFloat(row) + 0.5) * height - offset
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let start = origin.withOffset(CGVector(dx: frame.minX + 2.5 * width, dy: y))
        let end = origin.withOffset(CGVector(dx: frame.minX + 19.5 * width, dy: y))
        let rect = CGRect(x: frame.minX + 2 * width, y: y - height / 2, width: 18 * width, height: height)
        XCTAssertTrue(frame.contains(rect), "The entire sample must be visible before dragging")
        return (start, end, rect)
    }

    private func captureSelection(_ app: XCUIApplication, rect: CGRect) throws {
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = "mosh-longpress-selection"
        attachment.lifetime = .keepAlways
        add(attachment)
        let document = try XCTUnwrap(FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first)
        try FileManager.default.createDirectory(at: document, withIntermediateDirectories: true)
        try screenshot.pngRepresentation.write(to: document.appendingPathComponent("longpress.png"))

        let image = try XCTUnwrap(screenshot.image.cgImage)
        let scale = CGFloat(image.width) / app.frame.width
        let crop = try XCTUnwrap(image.cropping(to: CGRect(x: rect.minX * scale, y: rect.minY * scale,
                                                         width: rect.width * scale, height: rect.height * scale).integral))
        var pixels = [UInt8](repeating: 0, count: crop.width * crop.height * 4)
        let colorSpace = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try XCTUnwrap(CGContext(data: &pixels, width: crop.width, height: crop.height, bitsPerComponent: 8,
                                             bytesPerRow: crop.width * 4, space: colorSpace,
                                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(crop, in: CGRect(x: 0, y: 0, width: crop.width, height: crop.height))
        var highlighted = 0
        var blackText = 0
        for index in stride(from: 0, to: pixels.count, by: 4) {
            if pixels[index] < 6, abs(Int(pixels[index + 1]) - 166) < 6, abs(Int(pixels[index + 2]) - 178) < 6 {
                highlighted += 1
            }
            if pixels[index] < 25, pixels[index + 1] < 25, pixels[index + 2] < 25 { blackText += 1 }
        }
        XCTAssertGreaterThan(highlighted, crop.width * crop.height / 4, "The sample must have a visible teal selection background")
        XCTAssertGreaterThan(blackText, 20, "Selected characters must remain visible in black")
    }

    func testLongPressDragShowsSelectionAndCopies() throws {
        let (app, terminal) = try launch()
        let (start, end, rect) = try sampleCoordinates(app, terminal)
        start.press(forDuration: 0.6, thenDragTo: end)
        wait(app, "Dragging after a long press must select the full UTF-8 sample") {
            ($0["selection"] as? String)?.contains(self.sample) == true
        }
        let copy = copyButton(app)
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "Releasing the selection must present the system Copy action")
        XCTAssertFalse(rows(state(app)).contains { ($0["text"] as? String)?.contains("WHEEL_SEEN") == true })
        try captureSelection(app, rect: rect)
        copy.tap()
        wait(app, "Copy must write the selected text to UIPasteboard and clear the selection") {
            ($0["lastCopy"] as? String)?.contains(self.sample) == true && $0["selectionActive"] as? Bool == false
        }
        let notice = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "已複製")).firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: 3), "Copy must use the existing copied-text notice")
        XCTAssertFalse(copyButton(app).exists)

        end.press(forDuration: 0.6, thenDragTo: start)
        wait(app, "A reverse drag must also select the full sample") { ($0["selection"] as? String)?.contains(self.sample) == true }
        XCTAssertTrue(copyButton(app).waitForExistence(timeout: 5))
        terminal.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)).tap()
        wait(app, "Tapping elsewhere must clear the selection") { $0["selectionActive"] as? Bool == false }
        XCTAssertFalse(copyButton(app).exists)
    }

    func testDirectDragStillSendsWheelWithoutSelection() throws {
        let (app, terminal) = try launch()
        let start = terminal.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
        let end = terminal.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0)
        wait(app, "Dragging without a long press must still send a real wheel event to the remote program") {
            self.rows($0).contains { ($0["text"] as? String)?.contains("WHEEL_SEEN") == true }
        }
        XCTAssertEqual(state(app)["selectionActive"] as? Bool, false)
        XCTAssertEqual(state(app)["selection"] as? String, "")
        XCTAssertEqual(state(app)["lastCopy"] as? String, "")
        XCTAssertFalse(copyButton(app).exists, "A direct drag must not open an edit menu")
    }
}
