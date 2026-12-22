// 管家 API 回傳的資料。欄位一律可有可無:舊版管家或還沒整理過的專案會缺東西,不能讓整個畫面解不出來。
import Foundation

struct ProjectState: Codable, Hashable {
    var goal: String?
    var progress: String?
    var nextSteps: [String]?
    var decisions: [String]?
    var blockers: [String]?
    var recent: [RecentWork]?
    var updatedAt: String?
}

struct RecentWork: Codable, Hashable {
    var at: String?
    var agent: String?
    var summary: String?
}

struct Project: Codable, Hashable, Identifiable {
    var id: String
    var root: String?
    var name: String
    var kind: String?
    var status: String?
    var `private`: Bool?
    var state: ProjectState?
    var lastActivityAt: String?
    var seenAt: String?
    var createdAt: String?
    var closedAt: String?
    var stateLite: Bool?

    /// 看板上要顯示的:真正的專案、而且在進行中(雜務、總覽、收起來的不算)
    var isActiveProject: Bool { kind == "project" && status == "active" }

    var lastActive: Date? { Fmt.date(lastActivityAt) ?? Fmt.date(state?.updatedAt) }
}

/// 工作卡追問對話的一則:使用者的問題、做這張卡的 agent 的回覆
struct CardTurn: Codable, Hashable, Identifiable {
    var id: String
    var role: String
    var text: String
    var at: String?
    /// 問題的狀態:queued 排隊 / sent 等回覆 / answered 已回覆 / failed 送不出去
    var status: String?
    var note: String?
    /// 第一次追問時記下的「原本的結果」
    var original: Bool?

    var isUser: Bool { role == "user" }
}

struct Card: Codable, Hashable, Identifiable {
    var id: String
    var projectId: String
    var title: String
    var agent: String?
    var instructions: String?
    var doneCriteria: String?
    var column: String
    var note: String?
    var paneId: String?
    var terminalId: String?
    var attempts: Int?
    /// 追問對話(完成/卡住後接著問做這張卡的 agent)
    var thread: [CardTurn]?
    var createdAt: String?
    var updatedAt: String?
    var lite: Bool?

    var lastChanged: Date? { Fmt.date(updatedAt) ?? Fmt.date(createdAt) }
    /// 可以追問:完成、卡住;進行中的先排隊(這一輪做完再送)
    var askable: Bool { ["done", "blocked", "running"].contains(column) }

    /// 這張卡現在可以做的動作(跟管家的 moveRule 一致)
    var actions: [CardAction] {
        switch column {
        case "proposed": [.dispatch, .reject]
        case "approved", "running": [.markDone, .markBlocked]
        case "blocked": [.redispatch, .markDone, .backToProposed]
        case "done": [.redispatch, .backToProposed]
        case "rejected": [.backToProposed]
        default: []
        }
    }

    var columnLabel: String {
        switch column {
        case "proposed": String(localized: "提案", bundle: AppLanguage.bundle)
        case "approved": String(localized: "已核准", bundle: AppLanguage.bundle)
        case "running": String(localized: "進行中", bundle: AppLanguage.bundle)
        case "blocked": String(localized: "卡住", bundle: AppLanguage.bundle)
        case "done": String(localized: "完成", bundle: AppLanguage.bundle)
        case "rejected": String(localized: "退回", bundle: AppLanguage.bundle)
        default: column
        }
    }
}

enum CardAction: String, Identifiable {
    case dispatch, redispatch, reject, markDone, markBlocked, backToProposed
    var id: String { rawValue }

    var column: String {
        switch self {
        case .dispatch, .redispatch: "approved"
        case .reject: "rejected"
        case .markDone: "done"
        case .markBlocked: "blocked"
        case .backToProposed: "proposed"
        }
    }

    var label: String {
        switch self {
        case .dispatch: String(localized: "核准並派工", bundle: AppLanguage.bundle)
        case .redispatch: String(localized: "重新派工", bundle: AppLanguage.bundle)
        case .reject: String(localized: "不要了", bundle: AppLanguage.bundle)
        case .markDone: String(localized: "標成完成", bundle: AppLanguage.bundle)
        case .markBlocked: String(localized: "標成卡住", bundle: AppLanguage.bundle)
        case .backToProposed: String(localized: "退回提案", bundle: AppLanguage.bundle)
        }
    }

    var icon: String {
        switch self {
        case .dispatch, .redispatch: "paperplane.fill"
        case .reject: "xmark"
        case .markDone: "checkmark"
        case .markBlocked: "exclamationmark.triangle"
        case .backToProposed: "arrow.uturn.backward"
        }
    }

    var destructive: Bool { self == .reject }
}

struct AgentInfo: Codable, Hashable, Identifiable {
    var id: String
    var name: String?
}

struct CardDraft: Codable, Hashable {
    var title: String
    var agent: String
    var instructions: String
    var doneCriteria: String
    var status: String // draft | proposed | dispatched
    var cardId: String?
}

struct SpaceInfo: Codable, Hashable {
    var label: String?
    var nameDiffers: Bool?
    var strays: Int?
    var panes: Int?
    var working: Int?
}

struct BoardAttention: Codable {
    var waiting: Int?
    var blocked: Int?
}

struct Board: Codable {
    var projects: [Project]
    var cards: [Card]?
    var spaceInfo: [String: SpaceInfo]?
    var attention: BoardAttention?
    /// 還沒接上模型的核心工作(整理 agent 回報、提案檢查);只裝了 agent CLI 的人會有
    var setup: BoardSetup?
    var lite: Bool?
}

struct BoardSetup: Codable {
    var missing: [String]?
}

struct ChatQuote: Codable, Hashable {
    var path: String?
    var from: Int?
    var to: Int?
    var text: String?
}

struct ChatEntry: Codable, Hashable, Identifiable {
    var id: String
    var role: String // "me" | "bot"
    var text: String
    var quote: ChatQuote?
    var via: String?
    var files: [String]?
    var at: String?
    var error: Bool?
    var alt: String?
    var draft: CardDraft?
    var images: [String]? // 附的圖片縮圖(data URL)
    var retryable: Bool? // 主要模型沒回應,可以改用備用模型

    var isMine: Bool { role == "me" }
}

struct FileEntry: Codable, Hashable, Identifiable {
    var name: String
    var rel: String
    var type: String // dir | file
    var size: Int?
    var ignored: Bool?
    var git: String? // U 新檔、M 修改、A 新增、D 刪除、! 衝突、• 資料夾裡有變更
    var id: String { rel }
    var isDir: Bool { type == "dir" }
}

struct ChatPage: Codable {
    var items: [ChatEntry]
    var more: Bool?
}

struct ChatReply: Codable {
    var answer: String?
    var error: String?
    var me: ChatEntry?
    var bot: ChatEntry?
    var card: Card?
    /// 圈選提問:管家認出來圈的是哪個專案、哪個 agent 窗格(終端機才有窗格)
    var snap: SnapReply?
}

struct SnapReply: Codable {
    var project: String?
    var pane: SnapPane?
}

struct SnapPane: Codable {
    var paneId: String
    var agent: String?
}

struct Suggestions: Codable {
    var items: [String]?
}

struct AuthStatus: Codable {
    var authed: Bool
    var unlocked: Bool?
    var how: String?
    var user: String?
    var hasPassword: Bool?
    var reason: String?
}

enum Fmt {
    // 管家的時間是 ISO 8601、帶毫秒(2026-10-29T07:41:07.420Z);沒毫秒的舊資料也要吃
    private static let withMs: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let plain = ISO8601DateFormatter()

    static func date(_ s: String?) -> Date? {
        guard let s, !s.isEmpty else { return nil }
        return withMs.date(from: s) ?? plain.date(from: s)
    }

    private static let relative: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.locale = AppLanguage.locale
        f.unitsStyle = .short
        return f
    }()

    static func ago(_ d: Date?) -> String {
        guard let d else { return "" }
        return relative.localizedString(for: d, relativeTo: .now)
    }
}
