import Foundation
import UIKit

enum ReplyWaitResult: Equatable {
    case answered, missing, timedOut, waiting
}

struct ReplyWait {
    let known: Set<String>
    let expectsQuestion: Bool
    let deadline: Date

    func check(_ items: [ChatEntry], now: Date = .now) -> ReplyWaitResult {
        if answer(in: items) != nil { return .answered }
        if now >= deadline { return .timedOut }
        if expectsQuestion && !items.contains(where: { $0.isMine && !known.contains($0.id) }) { return .missing }
        return .waiting
    }

    func answer(in items: [ChatEntry]) -> ChatEntry? {
        let candidates: ArraySlice<ChatEntry>
        if expectsQuestion {
            guard let question = items.firstIndex(where: { $0.isMine && !known.contains($0.id) }) else { return nil }
            candidates = items.suffix(from: question + 1)
        } else {
            candidates = items[...]
        }
        return candidates.first(where: { $0.role == "bot" && !known.contains($0.id) })
    }
}

/// 切到背景時延長請求的執行時間，請求完成或時間用完就結束背景任務。
@MainActor final class BackgroundTime {
    private var id: UIBackgroundTaskIdentifier = .invalid

    init(name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            MainActor.assumeIsolated { self?.end() }
        }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
