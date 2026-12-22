import XCTest

@MainActor
final class BoardCacheTests: XCTestCase {
    private let originalTitle = "Synthetic live card before update"
    private let doneTitle = "Synthetic done card"
    private let projectName = "CACHE BOARD"
    private let instructionsEnd = "BOARD_CACHE_FULL_INSTRUCTIONS_😀_END"

    override func setUp() {
        continueAfterFailure = false
    }

    private func isolatedURL(_ key: String) throws -> URL {
        let raw = try XCTUnwrap(ProcessInfo.processInfo.environment[key], "Run scripts/run-board-cache-test.sh inside sim-lock")
        let url = try XCTUnwrap(URL(string: raw))
        guard url.scheme == "http", ["127.0.0.1", "localhost"].contains(url.host ?? ""),
              let port = url.port, port > 1024, port != 8791 else {
            throw NSError(domain: "BoardCacheTests.UnsafeURL", code: 1)
        }
        return url
    }

    private func arguments(server: URL, language: String, locked: Bool = false) -> [String] {
        ["-serverURL", server.absoluteString, "-noPush", "YES", "-mode", "board", "-isDemo", "NO", "-demo", "NO",
         "-settingsFixture", "NO", "-terminalKeysFixture", "NO", "-faceIDLock", locked ? "YES" : "NO",
         "-fakeBiometrics", "cancel", "-AppleLanguages", "(\(language))", "-AppleLocale", language == "en" ? "en_US" : "zh_TW",
         "-currentProject", "boardB-project-0", "-boardCollapsed", "NO", "-allCards", "NO", "-foldedColumns", "()"]
    }

    private func control(_ path: String, _ body: [String: Any]) async throws {
        let base = try isolatedURL("BOARD_CACHE_CONTROL")
        var request = URLRequest(url: base.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.timeoutInterval = 5
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, "Isolated proxy control failed")
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func card(_ app: XCUIApplication, title: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
    }

    private func screenshot(_ app: XCUIApplication, _ name: String) throws {
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = "boardB-" + name
        attachment.lifetime = .keepAlways
        add(attachment)
        let documents = try XCTUnwrap(FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first)
        try FileManager.default.createDirectory(at: documents, withIntermediateDirectories: true)
        try screenshot.pngRepresentation.write(to: documents.appendingPathComponent("boardB-\(name).png"))
    }

    private func showDoneColumn(_ app: XCUIApplication) throws {
        let done = card(app, title: doneTitle)
        // iPad pages the board several columns at a time, so jump to the done column with the
        // App's own column link first and swipe only if it is still off screen.
        if !(done.exists && done.isHittable) {
            app.open(URL(string: "agentsteward://cards/done")!)
            _ = done.waitForExistence(timeout: 5)
        }
        for _ in 0..<6 {
            if done.exists && done.isHittable { return }
            let horizontal = app.scrollViews.allElementsBoundByIndex
                .filter { $0.isHittable && $0.frame.width > app.frame.width * 0.7 }
                .max { $0.frame.width < $1.frame.width }
            try XCTUnwrap(horizontal, "Cannot find the board's horizontal columns").swipeLeft()
        }
        XCTAssertTrue(done.exists && done.isHittable, "Cannot reveal the synthetic done card")
    }

    private func revealLoadingInstructions(_ app: XCUIApplication) {
        let loading = element(app, "card-loading-instructions")
        for _ in 0..<3 {
            if loading.exists && loading.isHittable { return }
            app.collectionViews.allElementsBoundByIndex.filter(\.isHittable)
                .max { $0.frame.height < $1.frame.height }?.swipeUp()
        }
    }

    private func sampledLaunch(_ app: XCUIApplication, language: String, locked: Bool = false) async throws -> [String: Any] {
        let documents = try XCTUnwrap(FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first)
        let file = documents.appendingPathComponent(locked ? "boardB-locked-launch.json" : "boardB-cold-launch.json")
        try? FileManager.default.removeItem(at: file)
        let foreground = documents.appendingPathComponent(locked ? "boardB-foreground-locked" : "boardB-foreground-cache")
        try? FileManager.default.removeItem(at: foreground)
        NSLog(locked ? "BOARD_CACHE_LOCKED_LAUNCH_READY language=%@" : "BOARD_CACHE_COLD_LAUNCH_READY language=%@", language)
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
        try Data("foreground".utf8).write(to: foreground, options: .atomic)
        if !locked {
            let banner = element(app, "board-cache-banner")
            XCTAssertTrue(banner.waitForExistence(timeout: 10))
            XCTAssertTrue(banner.label.contains(language == "en" ? "Showing the last data" : "顯示上次的資料"))
            XCTAssertTrue(card(app, title: originalTitle).exists)
            XCTAssertEqual(app.webViews.count, 0, "Web content must not load while cached data is shown")
        }
        let measured = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            FileManager.default.fileExists(atPath: file.path)
        }, object: nil)
        await fulfillment(of: [measured], timeout: 60)
        let result = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        // The connecting overlay would stay up for the whole 20-second hold, so sampling at
        // least every 2.5 seconds is enough to catch it on both iPhone and the slower iPad capture.
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(result["sampleCount"] as? Int), 8)
        XCTAssertLessThanOrEqual(try XCTUnwrap(result["maxGapSeconds"] as? Double), 2.5)
        XCTAssertGreaterThan(try XCTUnwrap(result["holdSeconds"] as? Double), 19)
        return result
    }

    private func verify(language: String) async throws {
        let server = try isolatedURL("BOARD_CACHE_URL")
        let password = try XCTUnwrap(ProcessInfo.processInfo.environment["BOARD_CACHE_PASSWORD"])
        let app = XCUIApplication()
        app.launchArguments = arguments(server: server, language: language)
        addTeardownBlock {
            if (self.testRun?.failureCount ?? 0) > 0 {
                let hierarchy = XCTAttachment(string: app.debugDescription)
                hierarchy.name = "boardB-failure-hierarchy"
                hierarchy.lifetime = .keepAlways
                self.add(hierarchy)
                let screenshot = XCTAttachment(screenshot: app.screenshot())
                screenshot.name = "boardB-failure"
                screenshot.lifetime = .keepAlways
                self.add(screenshot)
            }
            app.terminate()
        }

        let firstStart = Date.now
        app.launch()
        let field = app.secureTextFields["login.password"]
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText(password + "\n")
        let firstCard = card(app, title: originalTitle)
        XCTAssertTrue(firstCard.waitForExistence(timeout: 20), "First slow-proxy launch must reach real board data")
        XCTAssertFalse(element(app, "board-cache-banner").exists)
        NSLog("BOARD_CACHE_FIRST_DISPLAY language=%@ seconds=%.3f (110ms each direction, 40000 bytes/s; includes first login)", language, Date.now.timeIntervalSince(firstStart))

        app.terminate()
        let measurement = try await sampledLaunch(app, language: language)
        let seconds = try XCTUnwrap(measurement["seconds"] as? Double)
        let text = try XCTUnwrap(measurement["text"] as? String)
        let compact = text.lowercased().filter { !$0.isWhitespace }
        XCTAssertLessThan(seconds, 10, "The first App frame must show cached data well before the 20-second hold ends")
        XCTAssertTrue(compact.contains(projectName.lowercased().filter { !$0.isWhitespace }), text)
        if language == "en" {
            XCTAssertTrue(compact.contains("connecting") && compact.contains("thelastdata"), text)
        } else {
            XCTAssertTrue(compact.contains("顯示上次") && compact.contains("資料"), text)
        }
        XCTAssertTrue(try XCTUnwrap(measurement["loadingFrames"] as? [Double]).isEmpty,
                      "No sampled frame during the hold may show the connecting overlay")
        let updateSeconds = try XCTUnwrap(measurement["updateSeconds"] as? Double)
        XCTAssertGreaterThan(updateSeconds, 0)
        XCTAssertLessThan(updateSeconds, try XCTUnwrap(measurement["holdSeconds"] as? Double))
        let banner = element(app, "board-cache-banner")
        let updatedTitle = "Synthetic live card updated during hold " + language
        XCTAssertTrue(banner.waitForNonExistence(timeout: 8), "The cached-data banner must disappear after reconnection")
        XCTAssertTrue(card(app, title: updatedTitle).waitForExistence(timeout: 8), "Reconnection must replace the cached card with the API update")
        XCTAssertFalse(card(app, title: originalTitle).exists)

        try await control("configure", ["holdMs": 0])
        try showDoneColumn(app)
        try await control("configure", ["holdMs": 6_000])
        card(app, title: doneTitle).tap()
        revealLoadingInstructions(app)
        XCTAssertTrue(element(app, "card-loading-instructions").exists, "A done card must show a loading indicator before its full content arrives")
        let instructions = app.staticTexts["card-instructions"]
        XCTAssertTrue(instructions.waitForExistence(timeout: 15))
        XCTAssertTrue(instructions.label.hasSuffix(instructionsEnd), "Instructions must include the synthetic full-content suffix, not a truncated preview")
        XCTAssertFalse(element(app, "card-loading-instructions").exists)
        try screenshot(app, "done-" + language)

        app.terminate()
        let locked = try await sampledLaunch(app, language: language, locked: true)
        XCTAssertTrue(try XCTUnwrap(locked["projectFrames"] as? [Double]).isEmpty,
                      "No sampled frame during the locked launch may expose the cached project name")
        XCTAssertTrue(app.staticTexts["lock.screen"].waitForExistence(timeout: 10))
        XCTAssertFalse(card(app, title: updatedTitle).exists)
        XCTAssertFalse(element(app, "board-cache-banner").exists)
    }

    func testCachedBoardChinese() async throws {
        try await verify(language: "zh-Hant")
    }

    func testCachedBoardEnglish() async throws {
        try await verify(language: "en")
    }
}
