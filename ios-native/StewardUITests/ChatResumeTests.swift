import XCTest

/// 問管家送出後切到別的 App:回來時要從紀錄補上管家的回答,不能只顯示「連不上管家」。
/// 要接一個回答很慢的測試管家(回答時間比 iOS 給背景的時間長):
/// TEST_RUNNER_STEWARD_SLOW_CHAT_SERVER=http://127.0.0.1:<port>,專案 id 用 TEST_RUNNER_STEWARD_SLOW_CHAT_PROJECT(預設 p1)。
/// 不要接真的管家跑:會真的問模型、寫進聊天紀錄。
final class ChatResumeTests: XCTestCase {
    func testAnswerArrivesAfterReturningFromBackground() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["STEWARD_SLOW_CHAT_SERVER"], let url = URL(string: server), url.host == "127.0.0.1" else {
            throw XCTSkip("需要本機的慢回答測試管家")
        }
        let project = env["STEWARD_SLOW_CHAT_PROJECT"] ?? "p1"
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(zh-Hant)", "-AppleLocale", "zh_TW", "-noPush", "YES",
                               "-isDemo", "NO", "-faceIDLock", "NO", "-serverURL", server, "-openURL", "agentsteward://project/\(project)/chat"]
        app.launch()

        let field = app.textFields["問管家這個專案的事…"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20), "沒有打開問管家")
        field.tap()
        let question = "背景測試\(Int.random(in: 1000...9999))"
        field.typeText(question)
        app.buttons["送出"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["管家想一下…"].waitForExistence(timeout: 5), "送出後沒有在等管家")

        // 切到主畫面,待得比 iOS 給背景的時間(約 30 秒)還久,讓連線一定斷掉
        XCUIDevice.shared.press(.home)
        sleep(45)
        app.activate()

        let answer = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "背景答案：\(question)")).firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 60), "回到 App 後沒有補上管家的回答")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "連不上管家")).firstMatch.exists, "還是顯示連不上管家")
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "chat-resume"
        shot.lifetime = .keepAlways
        add(shot)
    }
}
