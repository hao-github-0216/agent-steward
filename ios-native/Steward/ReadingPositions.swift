import Foundation
import UIKit

/// 一筆閱讀位置；各欄位依 kind 有意義地取用，其餘留預設值。
struct ReadingPosition: Codable, Equatable {
    enum Kind: String, Codable {
        case pdf
        case text
        case markdown
    }

    var kind: Kind
    var page: Int = 0
    var point: CGPoint = .zero
    var scale: CGFloat = 1
    var line: Int = 0
    var x: CGFloat = 0
    var fraction: Double = 0
    var y: Double = 0
    /// 存檔時的內容高度，Markdown 還原時用來判斷高度是否一致
    var contentHeight: Double = 0
    var savedAt: Date = .now

    /// Markdown 還原的捲動位置：高度接近時用絕對 y，否則用比例換算，並夾在可捲動範圍內。
    func markdownY(height: Double, viewport: Double) -> Double {
        let maximum = max(0, height - viewport)
        let candidate: Double
        if contentHeight > 0, abs(height - contentHeight) / contentHeight < 0.05 {
            candidate = y
        } else {
            candidate = fraction * maximum
        }
        return min(max(0, candidate), maximum)
    }
}

/// 閱讀位置存放：非 Demo 走 UserDefaults（節流寫入），Demo 只留記憶體。
@MainActor
final class ReadingPositions: NSObject {
    static let shared = ReadingPositions()

    private static let defaultsKey = "readingPositions"
    private static let maxEntries = 200
    private static let writeInterval: TimeInterval = 2

    private let defaults: UserDefaults
    private var positions: [String: ReadingPosition] = [:]
    private var demoPositions: [String: ReadingPosition] = [:]
    private var lastWrite: Date = .distantPast
    private var pendingWrite: DispatchWorkItem?
    private var dirty = false

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        super.init()
#if DEBUG
        if defaults.bool(forKey: "resetReadingPositions") {
            defaults.removeObject(forKey: Self.defaultsKey)
        }
#endif
        if let data = defaults.data(forKey: Self.defaultsKey),
           let decoded = try? JSONDecoder().decode([String: ReadingPosition].self, from: data) {
            positions = Self.trimmed(decoded)
        }
        NotificationCenter.default.addObserver(self, selector: #selector(flush),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    deinit {
        pendingWrite?.cancel()
        NotificationCenter.default.removeObserver(self)
    }

    func position(project: String, path: String, isDemo: Bool = false) -> ReadingPosition? {
        let k = Self.key(project, path)
        return isDemo ? demoPositions[k] : positions[k]
    }

    func save(_ position: ReadingPosition, project: String, path: String, isDemo: Bool = false) {
        let k = Self.key(project, path)
        if isDemo {
            demoPositions[k] = position
            demoPositions = Self.trimmed(demoPositions)
            return
        }
        positions[k] = position
        positions = Self.trimmed(positions)
        dirty = true
        scheduleWrite()
    }

    /// 取消排程並立即寫入 UserDefaults。
    @objc func flush() {
        pendingWrite?.cancel()
        pendingWrite = nil
        guard dirty else { return }
        dirty = false
        if let data = try? JSONEncoder().encode(positions) {
            defaults.set(data, forKey: Self.defaultsKey)
        }
        lastWrite = Date()
    }

    private static func key(_ project: String, _ path: String) -> String {
        "\(project)\u{1F}\(path)"
    }

    /// 超過上限時按 savedAt 丟最舊的。
    private static func trimmed(_ dict: [String: ReadingPosition]) -> [String: ReadingPosition] {
        guard dict.count > maxEntries else { return dict }
        let kept = dict.sorted { $0.value.savedAt > $1.value.savedAt }.prefix(maxEntries)
        return Dictionary(uniqueKeysWithValues: kept.map { ($0.0, $0.1) })
    }

    private func scheduleWrite() {
        // 已有排程就只更新記憶體，最後一次位置由該排程帶出
        guard pendingWrite == nil else { return }
        let remaining = Self.writeInterval - Date().timeIntervalSince(lastWrite)
        guard remaining > 0 else {
            flush()
            return
        }
        let work = DispatchWorkItem { [weak self] in self?.flush() }
        pendingWrite = work
        DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: work)
    }
}
