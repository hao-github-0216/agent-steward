// 整個 app 共用的狀態。排版照管家網頁:標題列「專案管家 ▸」(打開專案欄換專案)+ 看板|程式碼|終端機 三種模式,
// 角落的貓咪浮動球:點一下問管家,長按圈選畫面;程式碼/終端機另有管家側欄。
// 「目前專案」在最上層,三種模式都是看這個專案(跟網頁的 sel 一樣,跨裝置同步)。
import Foundation
import Observation
import UIKit
import UserNotifications
import LocalAuthentication
import OSLog

enum Mode: String, CaseIterable, Identifiable {
    case board, code, terminal
    var id: String { rawValue }

    var title: String {
        switch self {
        case .board: String(localized: "看板", bundle: AppLanguage.bundle)
        case .code: String(localized: "程式碼", bundle: AppLanguage.bundle)
        case .terminal: String(localized: "終端機", bundle: AppLanguage.bundle)
        }
    }

    /// 網頁 setMode 用的名稱
    var webName: String {
        switch self {
        case .board: "board"
        case .code: "code"
        case .terminal: "term"
        }
    }

    /// 只有終端機是管家網頁;看板和程式碼是原生畫面
    var isWeb: Bool { self == .terminal }
}

/// 從別的地方(圈選、網頁程式碼頁的「問管家」)帶著東西打開問管家
enum ChatIntent: Equatable {
    case quote(ChatQuote)
    case draft(String)
    /// 程式碼頁「問管家這個檔案」:附上這個檔案
    case file(String)
}

/// 終端機的支線狀態(網頁的 renderBranchBtns 告訴我們)
struct TermState: Equatable {
    var agent = false
    var branchMain: String?
    var mainAlive = false
}

enum BallCorner: String {
    case br, bl, tr, tl
    var isBottom: Bool { self == .br || self == .bl }
    var isRight: Bool { self == .br || self == .tr }
}

@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case setup // 還沒填管家網址
        case checking
        case needPassword(String)
        case locked
        case ready
        case offline(String)
    }

    /// 管家網址存在 UserDefaults(key: serverURL);測試時可以用 `simctl spawn … defaults write` 先填好
    private let serverStore = ServerStore()
    private(set) var server: URL?
    var servers: [RememberedServer] { serverStore.servers }
    private(set) var pairing = false
    private(set) var pairingError: String?
    private(set) var pairingNeedsTailscale = false
    private(set) var pairingRequest: PairingLink?
    private(set) var offlineNeedsTailscale = false
    private(set) var isDemo = UserDefaults.standard.bool(forKey: "isDemo") {
        didSet { UserDefaults.standard.set(isDemo, forKey: "isDemo") }
    }
    var phase: Phase = .setup {
        didSet {
            if phase == .ready {
                hasShownContent = true
                showingCachedBoard = false
                cachedBoardSavedAt = nil
            } else {
                switch phase {
                case .needPassword, .locked, .offline, .setup: clearCachedBoard()
                default: break
                }
                if phase == .setup { hasShownContent = false }
            }
        }
    }
    private(set) var hasShownContent = false
    private(set) var showingCachedBoard = false
    private(set) var cachedBoardSavedAt: Date?
    @ObservationIgnored let boardCache: BoardCache
    var keepsContent: Bool { showingCachedBoard || phase == .ready || (hasShownContent && phase != .setup) }
    let appLock = AppLock()
    var lockError: String?
    private(set) var unlocking = false
    private(set) var webSessionVersion = 0
    private var autoUnlockPending = false
    private var connectionRevision = 0
    @ObservationIgnored private var lockedObserver: NSObjectProtocol?
    @ObservationIgnored private var needLoginObserver: NSObjectProtocol?
    @ObservationIgnored private var pendingURL: URL?
    /// 管家記得的所有專案(含雜務、總覽、收起來的、停止追蹤的、待登記的資料夾)
    var allProjects: [Project] = []
    var cards: [Card] = []
    var spaces: [String: SpaceInfo] = [:]
    var loading = false
    var lastError: String?
    var agents: [AgentInfo] = []
    var live = false

    // MARK: 畫面狀態(跟網頁一樣記住:模式、看板收合、顯示所有專案的工作卡、浮動球角落)

    private(set) var currentProjectId: String? = UserDefaults.standard.string(forKey: "currentProject") {
        // 換專案:程式碼頁換成那個專案在這台裝置上的版面
        didSet { if currentProjectId != oldValue { codeWorktree = nil; code.use(project: codeKey); readerFullScreen = nil } }
    }
    /// 程式碼頁正在看的 worktree(nil = 主資料夾);換專案就回主資料夾
    var codeWorktree: CodeWorktree? {
        didSet { if codeWorktree != oldValue { code.use(project: codeKey); codePath = []; readerFullScreen = nil } }
    }
    /// 程式碼頁版面和草稿用的鑰匙:worktree 有自己的分頁和草稿,不會跟主資料夾的混在一起存錯地方
    private var codeKey: String? { currentProjectId.map { id in codeWorktree.map { "\(id)@wt:\($0.id)" } ?? id } }
    /// 專案欄徽章:專案 ID → 主資料夾以外的 worktree 數
    var worktreeCounts: [String: Int] = [:]
    /// 看檔案時點一下畫面的全螢幕(記是哪一個分頁或檔案):導覽列、分頁列、浮動球、管家側欄都收起來;換模式、換專案就結束
    var readerFullScreen: String?
    var isReaderFullScreen: Bool { readerFullScreen != nil }
    var mode: Mode = Mode(rawValue: UserDefaults.standard.string(forKey: "mode") ?? "") ?? .board {
        didSet {
            UserDefaults.standard.set(mode.rawValue, forKey: "mode")
            web.setMode(mode)
            if mode != oldValue { readerFullScreen = nil; termTyping = false }
        }
    }
    var showProjectPicker = false
    var showChat = false
    var chatFloating = false
    var showSettings = false
    /// 程式碼/終端機下面的管家側欄展開了沒(網頁的 body.drawer)
    /// 管家側欄:從底下升起的視窗(程式碼、終端機才有;每次開 app 都是收著的)
    var drawerOpen = false
    /// 管家側欄裡點開的工作卡(疊在側欄上面一層)
    var drawerCardId: String? {
        didSet { if let drawerCardId { Task { await loadFullCard(drawerCardId) } } }
    }
    /// 窄畫面(iPhone、iPad 分割畫面的窄邊):管家側欄是從底下升起的視窗;寬畫面(iPad)是右邊一欄
    /// 先照裝置猜(iPad 先當寬畫面),畫面量好後 AppShell 會改成實際的;
    /// 不然開 app 時連結打開的檔案會在 iPad 側欄裡推進 iPhone 的編輯畫面
    var compact = UIDevice.current.userInterfaceIdiom != .pad
    /// 管家側欄是不是正用「從底下升起的視窗」開著(這時其他視窗要等它收好才開得起來)
    var drawerShown: Bool { drawerOpen && mode != .board && compact }
    var allCards = UserDefaults.standard.bool(forKey: "allCards") {
        didSet { UserDefaults.standard.set(allCards, forKey: "allCards") }
    }
    var boardCollapsed = UserDefaults.standard.bool(forKey: "boardCollapsed") {
        didSet { UserDefaults.standard.set(boardCollapsed, forKey: "boardCollapsed") }
    }
    var foldedColumns: Set<String> = Set(UserDefaults.standard.stringArray(forKey: "foldedColumns") ?? []) {
        didSet { UserDefaults.standard.set(Array(foldedColumns), forKey: "foldedColumns") }
    }
    var ballCorner = BallCorner(rawValue: UserDefaults.standard.string(forKey: "ballCorner") ?? "") ?? .br {
        didSet { UserDefaults.standard.set(ballCorner.rawValue, forKey: "ballCorner") }
    }
    /// 程式碼頁:目前看檔案還是版本控制、導覽路徑(資料夾、提交紀錄;iPhone 還有編輯畫面)
    var codeSection = UserDefaults.standard.string(forKey: "codeSection") ?? "files" {
        didSet { UserDefaults.standard.set(codeSection, forKey: "codeSection") }
    }
    var codePath: [CodeRoute] = []
    /// 程式碼頁的編輯區版面(欄 → 格 → 分頁;每個專案在這台裝置各自記)
    let code = CodeWorkspace()
    /// 連結帶的「打開檔案後選這幾行」「打開後尋找」(檔案畫面載好時拿走)
    @ObservationIgnored var codeOpenLines: (path: String, lines: ClosedRange<Int>)?
    @ObservationIgnored var codeOpenFind: (path: String, text: String)?
    /// 程式碼頁:顯示 . 開頭的檔案(跟網頁檔案樹的「顯示 .」一樣)
    var showHiddenFiles = UserDefaults.standard.bool(forKey: "showHiddenFiles") {
        didSet { UserDefaults.standard.set(showHiddenFiles, forKey: "showHiddenFiles") }
    }
    /// 上傳這台裝置的檔案到專案
    let uploads = UploadCenter()
    /// 看板要捲到哪一欄(連結 agentsteward://cards/<欄位>)
    var scrollToColumn: String?
    /// 打開的工作卡視窗
    var openCardId: String? {
        didSet { if let openCardId { Task { await loadFullCard(openCardId) } } }
    }
    private(set) var cardLoadErrors: Set<String> = []
    @ObservationIgnored private var fullCardTasks: [String: (id: UUID, task: Task<Card, Error>)] = [:]
    /// 要帶到問管家的東西
    var pendingChat: ChatIntent?
    /// 下一個要升起的視窗:兩個視窗不能同時從畫面底下升起,等目前這個收好(onDismiss)再打開
    var pendingPresentation: Presentation?
    /// 問管家面板裡打開的工作卡(在面板上面再升起一層)
    var chatCardId: String? {
        didSet { if let chatCardId { Task { await loadFullCard(chatCardId) } } }
    }
    /// 問管家:等回答中(貓咪眼睛動)、有沒看過的回答(貓咪上的點)
    var chatBusy = false
    var chatUnread = false
    var chatRevision: [String: Int] = [:]
    private(set) var awaitingProjects: [String: Int] = [:]
    /// 每個專案最後一次開始等回答的時間;聊天框在等待中被關掉時不會結束等待,靠這個讓它過期
    private var awaitingSince: [String: Date] = [:]
    /// 終端機:這個專案還沒有 herdr space,問要不要建立
    var needSpace: String?
    var termState = TermState()
    var termMods = (ctrl: 0, alt: 0)
    var termTyping = false

    var terminalKeysFixture: Bool {
        #if DEBUG
        TerminalKeysFixture.enabled
        #else
        false
        #endif
    }
    /// 一次性的畫面:建立專案、整理 spaces、設定各頁是網頁;拆出子資料夾是原生(SplitProjectView)
    var webSheet: WebSheet?

    /// 圈選提問(原生畫面用;程式碼和終端機用網頁自己的圈選)
    let snap = SnapState()
    /// 程式碼和終端機共用一個網頁(跟網頁一樣在同一頁切模式)
    @ObservationIgnored private(set) var web: WebStore!

    private var eventsTask: Task<Void, Never>?
    private var refreshTask: Task<Void, Never>?

    var api: API? { terminalKeysFixture ? nil : server.map { API(base: $0, worktree: codeWorktree?.id) } }

    init(boardCache: BoardCache = BoardCache()) {
        self.boardCache = boardCache
        server = serverStore.current
        if UserDefaults.standard.bool(forKey: "resetChatWindow") {
            UserDefaults.standard.removeObject(forKey: "chatWindowFrame")
            UserDefaults.standard.removeObject(forKey: "chatSheetFraction")
        }
        #if DEBUG
        if terminalKeysFixture {
            server = nil
            isDemo = false
            allProjects = [TerminalKeysFixture.project]
            currentProjectId = TerminalKeysFixture.project.id
        }
        #endif
        if isDemo { server = DemoData.baseURL; currentProjectId = DemoData.projectID }
        phase = terminalKeysFixture ? .ready : (server == nil ? .setup : .checking)
        hasShownContent = phase == .ready
        appLock.isDemo = isDemo
        APIActivity.shared.update(active: UIApplication.shared.applicationState == .active)
        web = WebStore(model: self)
        lockedObserver = NotificationCenter.default.addObserver(forName: .stewardAPILocked, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                guard let self, let base = note.object as? URL, self.server == base else { return }
                self.lock(reason: note.userInfo?["reason"] as? String)
            }
        }
        needLoginObserver = NotificationCenter.default.addObserver(forName: .stewardAPINeedLogin, object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                guard let self, let base = note.object as? URL, self.server == base else { return }
                self.requireLogin(note.userInfo?["reason"] as? String ?? String(localized: "請先登入", bundle: AppLanguage.bundle))
            }
        }
        snap.terminalText = { [weak self] rect in await self?.web.terminalText(in: rect) }
        code.use(project: currentProjectId)
        WatchBridge.shared.start()
    }

    deinit {
        if let lockedObserver { NotificationCenter.default.removeObserver(lockedObserver) }
        if let needLoginObserver { NotificationCenter.default.removeObserver(needLoginObserver) }
    }

    /// 在程式碼頁打開分頁(檔案或差異):開在目前這一格;iPhone 和窄視窗再推進編輯畫面
    func openCode(_ tab: EditorTab, in paneId: UUID? = nil, zone: SplitZone = .center) {
        if zone == .center { code.open(tab, in: paneId) } else { code.place(tab, at: paneId ?? code.activePaneID, zone: zone) }
        mode = .code
        if compact {
            codePath.removeAll { $0 == .editor }
            codePath.append(.editor)
        }
    }

    /// 程式碼頁現在看得到編輯區(iPad 一直看得到;iPhone 和窄視窗要在編輯畫面)
    var codeShowsFile: Bool { !compact || codePath.last == .editor }

    /// 程式碼頁目前這一格打開的檔案(問管家的「目前檔案」、圈選用)
    var activeCodeFile: (path: String, unsaved: String?)? {
        guard let t = code.activeTab, t.kind == .file else { return nil }
        return (t.path, code.dirty.contains(t.id) ? code.drafts[t.id]?.text : nil)
    }

    /// 開始圈選:終端機時把網頁畫面一起截進來;程式碼頁打開檔案時,圈到的字對回檔名和行號
    func beginSnap() {
        // 每一格目前顯示的檔案和它在視窗裡的位置:圈到哪一格就對回哪一格的行號
        snap.codeFiles = mode == .code ? code.panes.compactMap { p in
            guard let t = p.activeTab, t.kind == .file, let text = code.texts[t.id], let frame = code.paneFrames[p.id] else { return nil }
            return (frame, t.path, text)
        } : []
        snap.begin(web: mode == .terminal ? web.mainView : nil)
    }

    /// 圈選的種類:終端機 / 程式碼(有打開檔案)/ 其他畫面
    var snapKind: String {
        if mode == .terminal { return "terminal" }
        if mode == .code, codeShowsFile, code.activeTab?.kind == .file { return "code" }
        return "page"
    }

    // MARK: 專案清單(分組跟網頁的專案欄一樣)

    private func byActivity(_ a: Project, _ b: Project) -> Bool { (a.lastActive ?? .distantPast) > (b.lastActive ?? .distantPast) }
    var projects: [Project] { allProjects.filter(\.isActiveProject).sorted(by: byActivity) }
    /// 雜務、總覽
    var specialProjects: [Project] { allProjects.filter { $0.kind != nil && $0.kind != "project" } }
    var pendingFolders: [Project] { allProjects.filter { $0.status == "pending" } }
    var closedProjects: [Project] {
        allProjects.filter { $0.kind == "project" && $0.status == "closed" }.sorted { ($0.closedAt ?? "") > ($1.closedAt ?? "") }
    }
    /// 停止追蹤、但還有紀錄的(沒紀錄的略過資料夾不列)
    var stoppedProjects: [Project] {
        allProjects.filter { p in p.kind == "project" && p.status == "ignored" && (p.state?.updatedAt?.isEmpty == false || cards.contains { $0.projectId == p.id }) }
    }

    var current: Project? { currentProjectId.flatMap(project) }
    func project(_ id: String) -> Project? { allProjects.first { $0.id == id } }
    func card(_ id: String) -> Card? { cards.first { $0.id == id } }
    func working(_ p: Project) -> Int { spaces[p.id]?.working ?? 0 }
    /// 專案欄的數字:提案 + 卡住(跟網頁一樣)
    func openCount(_ p: Project) -> Int { cards.filter { $0.projectId == p.id && ($0.column == "proposed" || $0.column == "blocked") }.count }

    /// 換目前專案。fromWeb:網頁(herdr 自己切了 space)告訴我們的,不用再叫網頁換
    func switchProject(_ id: String, fromWeb: Bool = false) {
        guard project(id) != nil else { return }
        Task { await loadFullProject(id) }
        guard id != currentProjectId else {
            // 已經是這個專案(例如點通知、連結打開):還是算「剛在這台選的」,
            // 不然開 app 時的同步會拿別的裝置換過的專案蓋回來。不叫網頁 select(同一個專案不用重選,herdr 也不會跳)
            if !fromWeb {
                lastLocalSwitch = .now
                if let api { Task { try? await api.putCurrent(project: id) } }
            }
            return
        }
        currentProjectId = id
        UserDefaults.standard.set(id, forKey: "currentProject")
        needSpace = nil
        codePath = []
        if !fromWeb {
            lastLocalSwitch = .now
            web.select(id)
            if let api { Task { try? await api.putCurrent(project: id) } }
        }
    }
    private var lastLocalSwitch = Date.distantPast

    /// 專案清單載好後確定有個目前專案:這支手機上次選的 → 管家記的最後一個 → 最近活動的
    private func ensureCurrent(remote: API.CurrentInfo?, requested: Bool) async {
        if let id = currentProjectId, project(id) != nil { return }
        guard let api else { return }
        let revision = connectionRevision
        let remote = requested ? remote : (try? await api.getCurrent())
        guard server == api.base, connectionRevision == revision else { return }
        if let id = remote?.project, project(id) != nil {
            currentProjectId = id
        } else {
            currentProjectId = projects.first?.id
        }
        UserDefaults.standard.set(currentProjectId, forKey: "currentProject")
    }

    /// 回到前景:別的裝置換過專案就跟上(跟網頁的 syncCurrent 一樣,不會即時拉走正在看的畫面)
    func syncCurrentFromServer() async {
        // 剛在這支手機換過:管家那邊可能還沒收到,不要拿舊的蓋回來
        guard Date.now.timeIntervalSince(lastLocalSwitch) > 10 else { return }
        guard let api, let r = try? await api.getCurrent(), let id = r.project, id != currentProjectId, project(id) != nil else { return }
        switchProject(id, fromWeb: true)
        web.select(id)
    }

    private func loadFullProject(_ id: String) async {
        guard phase == .ready, project(id)?.stateLite == true, let api else { return }
        let revision = connectionRevision
        guard let full = try? await api.project(id: id), server == api.base,
              connectionRevision == revision, phase == .ready,
              let index = allProjects.firstIndex(where: { $0.id == id }) else { return }
        allProjects[index] = full
    }

    // MARK: 連線

    func enterDemo() {
        let defaults = UserDefaults.standard
        if !isDemo {
            defaults.set(server?.absoluteString, forKey: "serverBeforeDemo")
            defaults.set(currentProjectId, forKey: "projectBeforeDemo")
        }
        resetConnectionState()
        isDemo = true
        appLock.isDemo = true
        server = DemoData.baseURL
        currentProjectId = DemoData.projectID
        mode = .board
        boardCollapsed = false
        allCards = false
        foldedColumns = []
        codeSection = "files"
        phase = .checking
    }

    func leaveDemo() {
        guard isDemo else { return }
        resetConnectionState()
        let defaults = UserDefaults.standard
        isDemo = false
        appLock.isDemo = false
        server = defaults.string(forKey: "serverBeforeDemo").flatMap(API.normalize)
        defaults.set(server?.absoluteString, forKey: "serverURL")
        currentProjectId = defaults.string(forKey: "projectBeforeDemo")
        defaults.set(currentProjectId, forKey: "currentProject")
        defaults.removeObject(forKey: "serverBeforeDemo")
        defaults.removeObject(forKey: "projectBeforeDemo")
        phase = .setup
    }

    private func resetConnectionState() {
        showingCachedBoard = false
        cachedBoardSavedAt = nil
        hasShownContent = false
        connectionRevision += 1
        appLock.reset()
        autoUnlockPending = false
        lockError = nil
        offlineNeedsTailscale = false
        pairingError = nil
        pairingNeedsTailscale = false
        pendingURL = nil
        stopEvents()
        web.reset()
        allProjects = []
        cards = []
        cardLoadErrors = []
        for request in fullCardTasks.values { request.task.cancel() }
        fullCardTasks = [:]
        spaces = [:]
        agents = []
        worktreeCounts = [:]
        missingRoutes = []
        lastError = nil
        currentProjectId = nil
        codeWorktree = nil
        codePath = []
        readerFullScreen = nil
        openCardId = nil
        chatCardId = nil
        drawerCardId = nil
        showChat = false
        showSettings = false
        showProjectPicker = false
        drawerOpen = false
        webSheet = nil
        pendingPresentation = nil
        pendingChat = nil
        chatBusy = false
        chatUnread = false
        needSpace = nil
        termState = TermState()
        termMods = (ctrl: 0, alt: 0)
        termTyping = false
    }

    func setServer(_ url: URL) {
        if url.host == DemoData.baseURL.host { enterDemo(); return }
        if isDemo { leaveDemo() }
        if server != url { resetConnectionState() }
        serverStore.use(url)
        server = serverStore.current
        phase = .checking
    }

    func beginAddingServer() {
        if isDemo { leaveDemo() }
        resetConnectionState()
        phase = .setup
    }

    func renameServer(_ url: URL, to name: String) {
        serverStore.rename(url, to: name)
    }

    func removeServer(_ url: URL) throws {
        try? boardCache.remove(server: url)
        try DeviceKey(server: url).delete()
        serverStore.remove(url)
        if server == url {
            resetConnectionState()
            server = nil
            phase = .setup
        }
    }

    func forgetServer() {
        if isDemo { leaveDemo(); return }
        guard let server else { phase = .setup; return }
        do { try removeServer(server) }
        catch { phase = .offline(error.localizedDescription) }
    }

    func pair(urls: [URL], code: String) async {
        guard !pairing else { return }
        resetConnectionState()
        phase = .setup
        pairing = true
        let revision = connectionRevision
        let request = PairingLink(urls: urls, code: code)
        pairingRequest = request
        var serverError: String?
        var connectionError: String?
        var needsTailscale = false
        for url in request.urls {
            let api = API(base: url)
            do {
                try await api.redeemPairing(code: request.code, device: UIDevice.current.name)
                guard connectionRevision == revision else { pairing = false; return }
                setServer(url)
                pairing = false
                mode = .board
                await finishLogin(api: api)
                pairingRequest = nil
                return
            } catch {
                guard connectionRevision == revision else { pairing = false; return }
                if case APIError.transport = error {
                    connectionError = error.localizedDescription
                    needsTailscale = needsTailscale || TailscaleAddress.needsGuidance(url: url, error: error)
                } else if case APIError.network = error {
                    connectionError = error.localizedDescription
                } else {
                    serverError = serverError ?? error.localizedDescription
                }
            }
        }
        pairing = false
        pairingError = serverError ?? connectionError ?? String(localized: "配對連結不完整，請重新掃描或手動輸入", bundle: AppLanguage.bundle)
        pairingNeedsTailscale = serverError == nil && needsTailscale
    }

    func openPairingLink(_ url: URL) {
        guard let request = PairingLink(url: url) else {
            beginAddingServer()
            pairingError = String(localized: "配對連結不完整，請重新掃描或手動輸入", bundle: AppLanguage.bundle)
            return
        }
        Task { await pair(urls: request.urls, code: request.code) }
    }

    func connect() async {
        if terminalKeysFixture || pairing { return }
        guard let api else { phase = .setup; return }
        connectionRevision += 1
        let revision = connectionRevision
        offlineNeedsTailscale = false
        if phase != .ready {
            phase = .checking
            restoreCachedBoard()
        }
        do {
            let s = try await api.authStatus()
            guard server == api.base, connectionRevision == revision else { return }
            if appLock.shouldLock() {
                lock()
                return
            }
            if s.authed {
                if s.unlocked == false { lock(); return }
                let needsCurrent = currentProjectId.flatMap(project) == nil
                async let board = api.board(lite: true, full: currentProjectId)
                async let counts = try? api.worktreeCounts()
                async let remote = initialCurrent(api: api, needed: needsCurrent)
                let b = try await board
                let fetchedCounts = await counts
                let fetchedCurrent = await remote
                guard server == api.base, connectionRevision == revision else { return }
                applyBoard(b)
                if let fetchedCounts { worktreeCounts = fetchedCounts }
                await ensureCurrent(remote: fetchedCurrent, requested: needsCurrent)
                guard server == api.base, connectionRevision == revision else { return }
                publishBoard(b)
                saveBoard(b, server: api.base)
                appLock.didUnlock()
                phase = .ready
                if let id = currentProjectId { Task { await loadFullProject(id) } }
                webSessionVersion += 1
                web.load()
                startEvents()
                if agents.isEmpty {
                    let list = (try? await api.agents()) ?? []
                    guard server == api.base, connectionRevision == revision else { return }
                    agents = list
                }
                if let url = pendingURL {
                    pendingURL = nil
                    open(url)
                } else if !isDemo, let link = UserDefaults.standard.string(forKey: "openURL"), let url = URL(string: link) {
                    open(url)
                }
            } else {
                requireLogin(s.reason ?? String(localized: "請輸入管家的管理密碼", bundle: AppLanguage.bundle))
            }
        } catch APIError.locked(let why) {
            guard server == api.base else { return }
            lock(reason: why)
        } catch APIError.needLogin(let why) {
            guard server == api.base, connectionRevision == revision else { return }
            phase = .needPassword(why)
        } catch {
            guard server == api.base, connectionRevision == revision else { return }
            offlineNeedsTailscale = TailscaleAddress.needsGuidance(url: api.base, error: error)
            phase = .offline(error.localizedDescription)
        }
    }

    private func initialCurrent(api: API, needed: Bool) async -> API.CurrentInfo? {
        guard needed else { return nil }
        return try? await api.getCurrent()
    }

    func restoreCachedBoard() {
        guard phase != .ready, !isDemo, !appLock.shouldLock(), let server,
              let entry = boardCache.load(server: server) else { return }
        allProjects = entry.board.projects
        cards = entry.board.cards ?? []
        spaces = entry.board.spaceInfo ?? [:]
        missingRoutes = entry.board.setup?.missing ?? []
        currentProjectId = entry.currentProjectId
        cachedBoardSavedAt = entry.savedAt
        showingCachedBoard = true
    }

    private func clearCachedBoard() {
        guard showingCachedBoard else { return }
        showingCachedBoard = false
        cachedBoardSavedAt = nil
        hasShownContent = false
        allProjects = []
        cards = []
        spaces = [:]
        missingRoutes = []
        worktreeCounts = [:]
        currentProjectId = nil
        cardLoadErrors = []
    }

    private func saveBoard(_ board: Board, server: URL) {
        guard !isDemo else { return }
        do { try boardCache.save(board: board, currentProjectId: currentProjectId, server: server) }
        catch { Logger(subsystem: Bundle.main.bundleIdentifier ?? "Steward", category: "BoardCache").warning("Board cache write failed: \(error.localizedDescription)") }
    }

    private func requireLogin(_ reason: String) {
        if let server, !isDemo { try? boardCache.remove(server: server) }
        connectionRevision += 1
        stopEvents()
        phase = .needPassword(reason)
    }

    func lock(reason: String? = nil) {
        guard !isDemo, server != nil else { return }
        guard phase != .locked else { return }
        connectionRevision += 1
        stopEvents()
        showChat = false
        showSettings = false
        showProjectPicker = false
        drawerOpen = false
        openCardId = nil
        chatCardId = nil
        drawerCardId = nil
        webSheet = nil
        needSpace = nil
        snap.cancel()
        snap.result = nil
        pendingPresentation = nil
        lockError = reason
        autoUnlockPending = appLock.enabled
        phase = appLock.enabled ? .locked : .needPassword(reason ?? String(localized: "請輸入管家的管理密碼", bundle: AppLanguage.bundle))
    }

    func usePassword() {
        autoUnlockPending = false
        phase = .needPassword(String(localized: "請輸入管家的管理密碼", bundle: AppLanguage.bundle))
    }

    func lockOnResumeIfNeeded() {
        let needsLock = appLock.didBecomeActive()
        if needsLock, phase == .ready || showingCachedBoard { lock() }
    }

    func autoUnlockIfNeeded() async {
        guard phase == .locked, autoUnlockPending, UIApplication.shared.applicationState == .active else { return }
        autoUnlockPending = false
        await unlockWithFaceID()
    }

    func unlockWithFaceID() async {
        guard !unlocking, phase == .locked, !isDemo,
              UIApplication.shared.applicationState == .active, let api else { return }
        unlocking = true
        lockError = nil
        let revision = connectionRevision
        let backgroundRevision = appLock.backgroundRevision
        defer { unlocking = false }
        do {
            let context = try await appLock.gate.authenticate()
            guard server == api.base, connectionRevision == revision, phase == .locked,
                  appLock.backgroundRevision == backgroundRevision else { return }
            let key = DeviceKey(server: api.base)
            guard let id = key.registeredID, key.exists else {
                key.registeredID = nil
                phase = .needPassword(String(localized: "第一次使用，請輸入管家密碼", bundle: AppLanguage.bundle))
                return
            }
            let challenge = try await api.deviceChallenge(id: id)
            let signature = try key.sign(challenge: challenge, id: id, context: context)
            try await api.deviceLogin(id: id, challenge: challenge, signature: DeviceKey.base64URL(signature))
            guard server == api.base, connectionRevision == revision, phase == .locked,
                  appLock.backgroundRevision == backgroundRevision else { return }
            appLock.didUnlock()
            await connect()
        } catch APIError.server(404, _) {
            guard server == api.base, connectionRevision == revision else { return }
            DeviceKey(server: api.base).registeredID = nil
            phase = .needPassword(String(localized: "第一次使用，請輸入管家密碼", bundle: AppLanguage.bundle))
        } catch APIError.needLogin(let why) {
            guard server == api.base, connectionRevision == revision else { return }
            phase = .needPassword(why)
        } catch {
            guard server == api.base, connectionRevision == revision, phase == .locked else { return }
            if let error = error as? LAError, [.userCancel, .appCancel, .systemCancel].contains(error.code) {
                lockError = String(localized: "已取消解鎖，請再試一次或輸入管家密碼", bundle: AppLanguage.bundle)
            } else {
                lockError = error.localizedDescription
            }
        }
    }

    func login(_ password: String) async {
        guard let api else { return }
        do {
            let status = try await api.authStatus()
            if status.authed { try await api.unlock(password: password) }
            else { try await api.login(password: password) }
            guard server == api.base else { return }
            await finishLogin(api: api)
        } catch APIError.locked(let why) {
            guard server == api.base else { return }
            lock(reason: why)
        } catch {
            guard server == api.base else { return }
            phase = .needPassword(error.localizedDescription)
        }
    }

    private func finishLogin(api: API) async {
        appLock.didUnlock()
        if appLock.enabled, !isDemo {
            do { try await registerDeviceIfNeeded(api: api) }
            catch { Logger(subsystem: Bundle.main.bundleIdentifier ?? "Steward", category: "DeviceKey").error("Device registration failed: \(error.localizedDescription)") }
        }
        guard server == api.base else { return }
        await connect()
    }

    private func registerDeviceIfNeeded(api: API) async throws {
        let key = DeviceKey(server: api.base)
        guard key.registeredID == nil || !key.exists else { return }
        try key.create()
        let publicKey = try key.publicKeyX963()
        let id = try await api.deviceRegister(publicKey: DeviceKey.base64URL(publicKey), name: UIDevice.current.name)
        guard server == api.base, appLock.enabled, !isDemo else { return }
        key.registeredID = id
    }

    func setFaceIDLock(_ enabled: Bool) async throws {
        appLock.enabled = enabled
        guard !isDemo, let api else { return }
        let key = DeviceKey(server: api.base)
        if !enabled {
            let id = key.registeredID
            try key.delete()
            if let id { try await api.deleteCredential(id: id) }
        } else {
            let status = try await api.authStatus()
            if status.authed, status.unlocked != false {
                try await registerDeviceIfNeeded(api: api)
                appLock.didUnlock()
            }
        }
    }

    /// 還沒接上模型的核心工作:看板上方提醒(不會自動記錄進度、不會開工作卡)
    var missingRoutes: [String] = []

    func refresh() async {
        guard let api else { return }
        let revision = connectionRevision
        loading = true
        defer { loading = false }
        do {
            async let board = api.board(lite: true, full: currentProjectId)
            async let worktrees = try? api.worktreeCounts()
            let b = try await board
            let counts = await worktrees
            guard server == api.base, connectionRevision == revision else { return }
            applyBoard(b)
            publishBoard(b)
            if let counts { worktreeCounts = counts }
            if lastError != DemoData.writeNotice { lastError = nil }
            // 目前專案被停止追蹤或收起來了:換到最近活動的專案
            if phase == .ready, let p = current, p.status != "active", let next = projects.first?.id { switchProject(next) }
            saveBoard(b, server: api.base)
        } catch APIError.locked(let why) {
            guard server == api.base else { return }
            lock(reason: why)
        } catch APIError.needLogin(let why) {
            guard server == api.base, connectionRevision == revision else { return }
            requireLogin(why)
        } catch {
            guard server == api.base else { return }
            lastError = error.localizedDescription
        }
    }

    private func publishBoard(_ board: Board) {
        WatchBridge.shared.publish(board: board, demo: isDemo)
        if !isDemo, let attention = board.attention {
            UNUserNotificationCenter.current().setBadgeCount((attention.waiting ?? 0) + (attention.blocked ?? 0)) { _ in }
        }
    }

    func applyBoard(_ board: Board) {
        let previous = Dictionary(cards.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        allProjects = board.projects
        cards = (board.cards ?? []).map { incoming in
            if incoming.lite == true, let full = previous[incoming.id], full.lite != true,
               let updatedAt = incoming.updatedAt, updatedAt == full.updatedAt {
                return full
            }
            return incoming
        }
        spaces = board.spaceInfo ?? [:]
        missingRoutes = board.setup?.missing ?? []
        cardLoadErrors.formIntersection(Set(cards.filter { $0.lite == true }.map(\.id)))
    }

    // MARK: 即時更新

    func startEvents() {
        guard eventsTask == nil, phase == .ready, APIActivity.shared.isActive else { return }
        eventsTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let api = self.api, let req = try? api.events() else { return }
                do {
                    let (bytes, resp) = try await API.streamSession.bytes(for: req)
                    let code = (resp as? HTTPURLResponse)?.statusCode
                    if code == 401 || code == 403 {
                        var body = ""
                        for try await line in bytes.lines {
                            body += line
                            if body.utf8.count > 16_384 { break }
                        }
                        guard self.server == api.base, !Task.isCancelled else { return }
                        let object = (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any]
                        if object?["locked"] as? Bool == true {
                            self.lock(reason: object?["error"] as? String)
                        } else {
                            self.requireLogin(object?["error"] as? String ?? String(localized: "請先登入", bundle: AppLanguage.bundle))
                        }
                        return
                    }
                    guard code == 200 else { throw APIError.network("events") }
                    guard self.phase == .ready, !Task.isCancelled else { return }
                    self.live = true
                    for try await line in bytes.lines where line.hasPrefix("data:") {
                        if let data = String(line.dropFirst(5)).data(using: .utf8),
                           let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                           event["what"] as? String == "chat", let project = event["project"] as? String {
                            self.chatRevision[project, default: 0] += 1
                        } else {
                            self.scheduleRefresh()
                        }
                    }
                } catch {
                    if Task.isCancelled { break }
                }
                self.live = false
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    func stopEvents() {
        eventsTask?.cancel()
        eventsTask = nil
        refreshTask?.cancel()
        refreshTask = nil
        live = false
    }

    private func scheduleRefresh() {
        guard phase == .ready else { return }
        refreshTask?.cancel()
        refreshTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            if Task.isCancelled { return }
            await self?.refresh()
        }
    }

    func beginAwaiting(_ project: String) {
        awaitingProjects[project, default: 0] += 1
        awaitingSince[project] = .now
    }

    func endAwaiting(_ project: String) {
        guard let count = awaitingProjects[project] else { return }
        if count > 1 { awaitingProjects[project] = count - 1 }
        else { awaitingProjects.removeValue(forKey: project); awaitingSince.removeValue(forKey: project) }
    }

    func reportAway(_ away: Bool) async {
        // 開始等超過 5 分鐘還沒結束(管家最多答 4 分鐘):當成已經結束,不再跟管家說在等
        for (project, since) in awaitingSince where Date.now.timeIntervalSince(since) > 300 {
            awaitingProjects.removeValue(forKey: project)
            awaitingSince.removeValue(forKey: project)
        }
        guard !isDemo, let token = PushState.shared.token, let api else { return }
        for project in Array(awaitingProjects.keys) {
            if away { try? await api.chatAway(project: project, token: token) }
            else { try? await api.chatBack(project: project, token: token) }
        }
    }

    // MARK: 工作卡

    func loadFullCard(_ id: String) async {
        do { _ = try await fullCard(id) }
        catch {
            guard phase == .ready, card(id)?.lite == true else { return }
            cardLoadErrors.insert(id)
        }
    }

    func fullCard(_ id: String) async throws -> Card {
        guard let card = card(id) else {
            throw APIError.server(404, String(localized: "找不到這張工作卡", bundle: AppLanguage.bundle))
        }
        guard card.lite == true else { return card }
        guard phase == .ready, let api else { throw CancellationError() }
        let revision = connectionRevision
        let request: (id: UUID, task: Task<Card, Error>)
        if let pending = fullCardTasks[id] { request = pending }
        else {
            request = (UUID(), Task { try await api.card(id: id) })
            fullCardTasks[id] = request
            cardLoadErrors.remove(id)
        }
        defer { if fullCardTasks[id]?.id == request.id { fullCardTasks.removeValue(forKey: id) } }
        let full = try await request.task.value
        guard server == api.base, connectionRevision == revision, phase == .ready,
              full.lite != true, let index = cards.firstIndex(where: { $0.id == id }),
              cards[index].updatedAt == card.updatedAt || cards[index].updatedAt == full.updatedAt else {
            throw CancellationError()
        }
        cards[index] = full
        cardLoadErrors.remove(id)
        return full
    }

    func updateCardAgent(_ id: String, agent: String) async throws {
        _ = try await fullCard(id)
        guard let api else { return }
        let revision = connectionRevision
        let updated = try await api.updateCard(id, agent: agent)
        guard server == api.base, connectionRevision == revision else { return }
        if let index = cards.firstIndex(where: { $0.id == id }) { cards[index] = updated }
        await refresh()
    }

    /// 移動工作卡(拖拉或工作卡視窗的按鈕);管家拒絕時丟出它說的原因
    func move(_ cardId: String, to column: String) async throws {
        _ = try await fullCard(cardId)
        guard let api else { return }
        let revision = connectionRevision
        let updated = try await api.moveCard(cardId, to: column)
        guard server == api.base, connectionRevision == revision else { return }
        if let i = cards.firstIndex(where: { $0.id == cardId }) { cards[i] = updated }
        await refresh()
    }

    /// 追問這張卡
    func ask(_ cardId: String, _ text: String) async throws {
        _ = try await fullCard(cardId)
        guard let api else { return }
        let revision = connectionRevision
        let updated = try await api.askCard(cardId, text: text)
        guard server == api.base, connectionRevision == revision else { return }
        if let i = cards.firstIndex(where: { $0.id == cardId }) { cards[i] = updated }
    }

    /// 取消排隊中的問題(cancel)/ 送不出去的再送(retry)
    func followUp(_ cardId: String, turn: String, _ action: String) async throws {
        _ = try await fullCard(cardId)
        guard let api else { return }
        let revision = connectionRevision
        let updated = try await api.followUp(cardId, turn: turn, action)
        guard server == api.base, connectionRevision == revision else { return }
        if let i = cards.firstIndex(where: { $0.id == cardId }) { cards[i] = updated }
    }

    /// 在終端機看這張卡的窗格
    func showInTerminal(_ card: Card) async throws {
        try await api?.focusCard(card.id)
        finishTerminalTransition(projectId: card.projectId)
    }

    private func finishTerminalTransition(projectId: String?) {
        if let projectId, projectId != currentProjectId { switchProject(projectId) }
        // 從問管家裡的工作卡來的:先收工作卡,下一輪再收問管家(同時收兩層會卡住)
        chatCardId = nil
        openCardId = nil
        drawerCardId = nil
        DispatchQueue.main.async { self.showChat = false }
        mode = .terminal
    }

    /// 有視窗開著:等它收好再打開這個;沒有就馬上打開
    func present(_ p: Presentation) {
        guard phase == .ready else { return }
        // 管家側欄開著:工作卡疊在側欄上面;其他視窗先把側欄收起來,收好再開
        if drawerShown {
            if case .card(let id) = p { drawerCardId = id; return }
            pendingPresentation = p
            drawerCardId = nil
            drawerOpen = false
            return
        }
        if anySheetShown { pendingPresentation = p } else { show(p) }
    }

    /// 根視窗收好了(每個 .sheet 的 onDismiss 都叫這個)。晚一拍再開:這時視窗的開關狀態可能還沒歸零
    func drainPending() {
        DispatchQueue.main.async { [self] in
            guard phase == .ready, let p = pendingPresentation, !anySheetShown else { return }
            pendingPresentation = nil
            show(p)
        }
    }

    private var anySheetShown: Bool {
        (showChat && !chatFloating) || openCardId != nil || showSettings || webSheet != nil || showProjectPicker || snap.result != nil || drawerShown
    }

    private func show(_ p: Presentation) {
        switch p {
        case .chat: showChat = true
        case .card(let id): openCardId = id
        case .settings: showSettings = true
        case .web(let w): webSheet = w
        case .projectPicker: showProjectPicker = true
        }
    }

    func updateProject(_ id: String, _ body: [String: Any]) async throws {
        try await api?.updateProject(id, body)
        await refresh()
    }

    // MARK: 連結

    /// agentsteward://project/<id>[/chat|/code|/terminal]、agentsteward://card/<id>、agentsteward://cards/<欄位>
    /// 工作卡終端機連結：agentsteward://card/<id>/terminal[?project=<id>]
    func open(_ url: URL) {
        guard url.scheme?.lowercased() == "agentsteward" else { return }
        switch url.host?.lowercased() {
        case "pair":
            openPairingLink(url)
            return
        default:
            break
        }
        guard phase == .ready else { pendingURL = url; return }
        let parts = url.pathComponents.filter { $0 != "/" }
        switch url.host() {
        case "nav":
            present(.projectPicker)
        case "split":
            // 拆出子資料夾(目前專案)
            if let id = currentProjectId { present(.web(.split(id))) }
        case "snap":
            // 圈選提問(跟按圈選鈕一樣);等畫面畫好再截圖。?all=1:直接圈整個畫面(捷徑用)
            let all = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains { $0.name == "all" } == true
            Task {
                try? await Task.sleep(for: .milliseconds(all ? 1500 : 600))
                beginSnap()
                if all {
                    // 終端機的網頁截圖是非同步的:等它合成好再圈整個畫面
                    try? await Task.sleep(for: .milliseconds(800))
                    if let img = snap.screen { snap.finish(CGRect(origin: .zero, size: img.size), label: screenLabel, kind: snapKind) }
                }
            }
        case "cards":
            mode = .board
            boardCollapsed = false
            scrollToColumn = parts.first
        case "card":
            guard let id = parts.first else { return }
            if parts.dropFirst().first == "terminal" {
                let projectId = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "project" }?.value
                Task { @MainActor in
                    do {
                        try await api?.focusCard(id)
                        finishTerminalTransition(projectId: projectId ?? card(id)?.projectId)
                    } catch {
                        if let projectId = projectId ?? card(id)?.projectId, projectId != currentProjectId { switchProject(projectId) }
                        mode = .board
                        present(.card(id))
                    }
                }
            } else {
                if let c = card(id) { switchProject(c.projectId) }
                mode = .board
                present(.card(id))
            }
        case "project":
            guard let id = parts.first else { return }
            switchProject(id)
            switch parts.dropFirst().first {
            case "chat": present(.chat)
            case "code":
                // ?file=<路徑> 打開檔案、?git=1 版本控制、?diff=<路徑>&which=<staged|unstaged|untracked> 看差異
                mode = .code
                let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                let v = { (k: String) in q.first { $0.name == k }?.value }
                if let f = v("file") {
                    codeSection = "files"; codePath = []; openCode(.file(f))
                    // &line=12 或 &line=12-20:打開後選好這幾行並捲過去;&find=字:打開後在檔案中尋找
                    let parts = (v("line") ?? "").split(separator: "-").compactMap { Int($0) }
                    if let a = parts.first, a > 0 { codeOpenLines = (f, a...max(a, parts.last ?? a)) }
                    if let q = v("find"), !q.isEmpty { codeOpenFind = (f, q) }
                    // &snap=1:打開後直接圈整個畫面問管家
                    if v("snap") != nil {
                        Task {
                            try? await Task.sleep(for: .milliseconds(2500))
                            beginSnap()
                            try? await Task.sleep(for: .milliseconds(300))
                            if let img = snap.screen { snap.finish(CGRect(origin: .zero, size: img.size), label: screenLabel, kind: snapKind) }
                        }
                    }
                }
                else if let d = v("diff") { codeSection = "git"; codePath = []; openCode(.diff(d, which: v("which") ?? "unstaged")) }
                else if v("git") != nil { codeSection = "git"; codePath = [] }
            case "terminal": mode = .terminal
            default: mode = .board
            }
        default:
            break
        }
    }

    /// 圈選提問的出處說明
    var screenLabel: String {
        if showChat { return String(localized: "iPhone app 問管家(\(current?.name ?? ""))", bundle: AppLanguage.bundle) }
        if let id = openCardId, let c = card(id) { return String(localized: "iPhone app 工作卡「\(c.title)」", bundle: AppLanguage.bundle) }
        return "iPhone app \(mode.title)(\(current?.name ?? ""))"
    }

    /// 網頁傳來的訊息(見 web/index.html 的 toApp)
    func handleWeb(_ msg: [String: Any]) {
        switch msg["type"] as? String {
        case "locked":
            lock()
        case "project":
            if let id = msg["id"] as? String { switchProject(id, fromWeb: true) }
        case "chat":
            if let id = msg["project"] as? String { switchProject(id) }
            if let q = msg["quote"] as? [String: Any], let text = q["text"] as? String {
                pendingChat = .quote(ChatQuote(path: q["path"] as? String, from: q["from"] as? Int, to: q["to"] as? Int, text: text))
            }
            present(.chat)
        case "draft":
            if let id = msg["project"] as? String { switchProject(id) }
            if let m = msg["message"] as? String { pendingChat = .draft(m) }
            present(.chat)
        case "needSpace":
            needSpace = msg["project"] as? String
        case "snap":
            // iPad 外接鍵盤在終端機按 Alt+S:用 app 自己的圈選
            beginSnap()
        case "termMods":
            termMods = (ctrl: msg["ctrl"] as? Int ?? 0, alt: msg["alt"] as? Int ?? 0)
        case "termState":
            let b = msg["branch"] as? [String: Any]
            termState = TermState(agent: msg["agent"] as? Bool ?? false, branchMain: b?["mainLabel"] as? String, mainAlive: b?["mainAlive"] as? Bool ?? false)
        default:
            break
        }
    }
}

/// 從畫面底下升起的視窗
enum Presentation: Equatable {
    case chat
    case card(String)
    case settings
    case web(WebSheet)
    case projectPicker
}

/// 一次性的網頁畫面
enum WebSheet: Identifiable, Equatable {
    case settings(String, String) // 分頁 id、標題
    case create
    case tidy
    case split(String) // 專案 id
    case codeEditor // 網頁版的程式碼編輯器(編譯 LaTeX、執行 Notebook、分割編輯器)
    case full

    var id: String {
        switch self {
        case .settings(let s, _): "settings-\(s)"
        case .create: "create"
        case .tidy: "tidy"
        case .split(let p): "split-\(p)"
        case .codeEditor: "codeEditor"
        case .full: "full"
        }
    }
}
