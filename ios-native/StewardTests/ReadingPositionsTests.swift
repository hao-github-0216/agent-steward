import XCTest
import UIKit
@testable import Steward

@MainActor
final class ReadingPositionsTests: XCTestCase {
    private var suiteName: String!
    private var suite: UserDefaults!

    override func setUp() async throws {
        suiteName = "ReadingPositionsTests-\(UUID().uuidString)"
        suite = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() async throws {
        suite?.removePersistentDomain(forName: suiteName)
        suite = nil
        suiteName = nil
        try await super.tearDown()
    }

    private func persisted(_ defaults: UserDefaults) -> [String: ReadingPosition]? {
        guard let data = defaults.data(forKey: "readingPositions") else { return nil }
        return try? JSONDecoder().decode([String: ReadingPosition].self, from: data)
    }

    private func pos(_ kind: ReadingPosition.Kind = .text, line: Int = 0, at time: TimeInterval = 1000) -> ReadingPosition {
        ReadingPosition(kind: kind, line: line, savedAt: Date(timeIntervalSince1970: time))
    }

    // MARK: - save / load

    func testSaveLoadPersistedAndMemory() async {
        let saved = pos(.text, line: 42)
        let store = ReadingPositions(defaults: suite)
        store.save(saved, project: "p", path: "a.txt")
        XCTAssertEqual(store.position(project: "p", path: "a.txt"), saved) // 記憶體即時可見
        store.flush()
        XCTAssertEqual(persisted(suite)?["p\u{1F}a.txt"], saved)
        let reopened = ReadingPositions(defaults: suite)
        XCTAssertEqual(reopened.position(project: "p", path: "a.txt"), saved)
        reopened.flush()
        store.flush()
    }

    func testDifferentProjectsSamePathAreSeparate() async {
        let store = ReadingPositions(defaults: suite)
        let a = pos(line: 1)
        let b = pos(line: 2)
        store.save(a, project: "p1", path: "a.txt")
        store.save(b, project: "p2", path: "a.txt")
        XCTAssertEqual(store.position(project: "p1", path: "a.txt"), a)
        XCTAssertEqual(store.position(project: "p2", path: "a.txt"), b)
        XCTAssertNil(store.position(project: "p3", path: "a.txt"))
        store.flush()
        XCTAssertEqual(persisted(suite)?.count, 2)
    }

    func testOver200DropsOldestSavedAtNotInsertionOrder() async {
        let base = TimeInterval(1_000_000)
        let store = ReadingPositions(defaults: suite)
        for i in 0..<200 {
            store.save(pos(line: i, at: base + Double(i)), project: "p", path: "f\(i)")
        }
        // 更新最早插入的 f0，讓它 savedAt 變成最新
        store.save(pos(line: 999, at: base + 1000), project: "p", path: "f0")
        // 插入新檔，觸發淘汰；應丟 savedAt 最舊的 f1，而非最早插入顺序以外的誰
        store.save(pos(line: 500, at: base + 500), project: "p", path: "new")
        XCTAssertEqual(store.position(project: "p", path: "f0")?.line, 999, "被更新的檔案要保留")
        XCTAssertNil(store.position(project: "p", path: "f1"), "savedAt 最舊的要被丟掉")
        XCTAssertNotNil(store.position(project: "p", path: "new"))
        XCTAssertNotNil(store.position(project: "p", path: "f2"))
        store.flush()
        XCTAssertEqual(persisted(suite)?.count, 200)
    }

    func testJSONRoundTripAllKinds() async throws {
        let savedAt = Date(timeIntervalSince1970: 1_700_000_000)
        for kind in [ReadingPosition.Kind.pdf, .text, .markdown] {
            var p = ReadingPosition(kind: kind)
            p.page = 3
            p.point = CGPoint(x: 12, y: 34)
            p.scale = 1.5
            p.line = 7
            p.x = 8.5
            p.fraction = 0.25
            p.y = 99
            p.contentHeight = 1200
            p.savedAt = savedAt
            let data = try JSONEncoder().encode(p)
            let back = try JSONDecoder().decode(ReadingPosition.self, from: data)
            XCTAssertEqual(back, p)
        }
        // memberwise init 預設值
        let d = ReadingPosition(kind: .pdf)
        XCTAssertEqual(d.page, 0)
        XCTAssertEqual(d.point, .zero)
        XCTAssertEqual(d.scale, 1)
        XCTAssertEqual(d.line, 0)
        XCTAssertEqual(d.x, 0)
        XCTAssertEqual(d.fraction, 0)
        XCTAssertEqual(d.y, 0)
        XCTAssertEqual(d.contentHeight, 0)
    }

    // MARK: - demo

    func testDemoStaysInMemoryAndNeverTouchesUserDefaults() async {
        let real = pos(line: 1)
        let demo = pos(line: 99)
        let store = ReadingPositions(defaults: suite)
        // 只有 demo：完全不進 UserDefaults
        store.save(demo, project: "p", path: "f", isDemo: true)
        XCTAssertEqual(store.position(project: "p", path: "f", isDemo: true), demo)
        store.flush()
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        XCTAssertNil(suite.data(forKey: "readingPositions"))
        // 既存非 demo 不受 demo 影響
        store.save(real, project: "p", path: "f")
        store.flush()
        let before = suite.data(forKey: "readingPositions")
        store.save(demo, project: "p", path: "f", isDemo: true)
        store.flush()
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        XCTAssertEqual(suite.data(forKey: "readingPositions"), before)
        XCTAssertEqual(store.position(project: "p", path: "f"), real)
        XCTAssertEqual(store.position(project: "p", path: "f", isDemo: true), demo)
        XCTAssertEqual(persisted(suite), ["p\u{1F}f": real])
        store.flush()
    }

    // MARK: - throttle

    func testThrottleMemoryImmediateDefaultsDelayed() async {
        let v1 = pos(line: 1)
        let v2 = pos(line: 2)
        let store = ReadingPositions(defaults: suite)
        store.save(v1, project: "p", path: "f")
        store.flush() // 首次立即寫
        XCTAssertEqual(persisted(suite)?["p\u{1F}f"], v1)
        store.save(v2, project: "p", path: "f") // 距上次寫入不到 2 秒 → 排程
        XCTAssertEqual(store.position(project: "p", path: "f"), v2, "記憶體要即時")
        XCTAssertEqual(persisted(suite)?["p\u{1F}f"], v1, "flush 前 UserDefaults 仍是舊值")
        store.flush()
        XCTAssertEqual(persisted(suite)?["p\u{1F}f"], v2)
        store.flush()
    }

    func testBackgroundNotificationFlushesLatest() async {
        let v1 = pos(line: 1)
        let v2 = pos(line: 2)
        let store = ReadingPositions(defaults: suite)
        store.save(v1, project: "p", path: "f")
        store.flush()
        store.save(v2, project: "p", path: "f")
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        XCTAssertEqual(persisted(suite)?["p\u{1F}f"], v2, "進背景要立刻寫最新")
        store.flush()
    }

    // MARK: - DEBUG reset

    #if DEBUG
    func testDebugResetFlagClearsStoredPositions() async throws {
        let old = ["p\u{1F}a.txt": pos(line: 1)]
        suite.set(try JSONEncoder().encode(old), forKey: "readingPositions")
        suite.set(true, forKey: "resetReadingPositions")
        let store = ReadingPositions(defaults: suite)
        XCTAssertNil(store.position(project: "p", path: "a.txt"))
        XCTAssertNil(suite.data(forKey: "readingPositions"))
        store.flush()
    }
    #endif

    func testInitTrimsDecodedDictionaryTo200() async throws {
        var old: [String: ReadingPosition] = [:]
        let base = TimeInterval(1_000_000)
        for i in 0..<250 {
            old["p\u{1F}f\(i)"] = pos(line: i, at: base + Double(i))
        }
        suite.set(try JSONEncoder().encode(old), forKey: "readingPositions")
        let store = ReadingPositions(defaults: suite)
        XCTAssertNil(store.position(project: "p", path: "f0"), "載入時按 savedAt 淘汰最舊")
        XCTAssertNotNil(store.position(project: "p", path: "f249"))
        // 再存一筆觸發寫入，確認淘汰後的 200 筆會被持久化
        store.save(pos(line: 300, at: base + 300), project: "p", path: "f300")
        store.flush()
        XCTAssertEqual(persisted(suite)?.count, 200)
    }

    // MARK: - markdown restore

    func testMarkdownYUsesAbsoluteYWhenHeightMatches() async {
        let p = ReadingPosition(kind: .markdown, fraction: 0.9, y: 300, contentHeight: 1000)
        XCTAssertEqual(p.markdownY(height: 1000, viewport: 400), 300)
        // 高度差 <5% 也算一致
        XCTAssertEqual(p.markdownY(height: 1020, viewport: 400), 300)
    }

    func testMarkdownYFallsBackToFractionWhenHeightDiffers() async {
        let p = ReadingPosition(kind: .markdown, fraction: 0.5, y: 300, contentHeight: 1000)
        // 高度差 >5% → 用 fraction * (height - viewport)
        XCTAssertEqual(p.markdownY(height: 2000, viewport: 500), 750)
        // contentHeight 未知 → 用 fraction
        let unknown = ReadingPosition(kind: .markdown, fraction: 0.5, y: 300)
        XCTAssertEqual(unknown.markdownY(height: 2000, viewport: 500), 750)
    }

    func testMarkdownYClampsToRange() async {
        let above = ReadingPosition(kind: .markdown, y: 900, contentHeight: 1000)
        XCTAssertEqual(above.markdownY(height: 1000, viewport: 800), 200, "y 超過可捲範圍要夾住")
        let overFraction = ReadingPosition(kind: .markdown, fraction: 2)
        XCTAssertEqual(overFraction.markdownY(height: 1000, viewport: 400), 600)
        let negative = ReadingPosition(kind: .markdown, fraction: -0.5)
        XCTAssertEqual(negative.markdownY(height: 1000, viewport: 400), 0)
        let noScroll = ReadingPosition(kind: .markdown, y: 50, contentHeight: 1000)
        XCTAssertEqual(noScroll.markdownY(height: 1000, viewport: 1200), 0, "內容比視口矮時回 0")
    }
}
