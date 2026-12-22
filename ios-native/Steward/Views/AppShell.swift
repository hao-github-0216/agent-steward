// app 的骨架:結構跟管家網頁一樣(專案在最上層,下面是看板/程式碼/終端機),元件用 Apple 的:
//   底部系統分頁列:看板 · 程式碼 · 終端機(跟網頁的三個模式同順序)
//   每一頁頂端的系統導覽列:標題是目前專案,點一下打開選單換專案(或打開完整的專案清單)
//   問管家用貓咪入口:檔案頁放在底部工具列，其他頁面浮在角落；長按可圈選畫面
//   分頁容器從啟動就建立;還沒連上管家時，由 RootView 的設定、登入等畫面蓋在上面
import SwiftUI

struct AppShell: View {
    @Environment(AppModel.self) private var model
    @State private var chatDetent: PresentationDetent = .large
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var sizeClass

    private var ready: Bool { model.phase == .ready }
    private var floating: Bool { UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular }
    private var chatDetents: Set<PresentationDetent> {
        Set((5...19).map { .fraction(Double($0) / 20) } + [.large])
    }

    var body: some View {
        @Bindable var model = model
        @Bindable var snap = model.snap
        TabView(selection: Binding(get: { model.showingCachedBoard ? .board : model.mode }, set: { model.mode = $0 })) {
            BoardTab()
                .safeAreaInset(edge: .bottom, spacing: 0) { DemoBanner() }
                .tabItem { Label("看板", systemImage: "rectangle.split.3x1") }
                .tag(Mode.board)
            CodeTab()
                .safeAreaInset(edge: .bottom, spacing: 0) { DemoBanner() }
                .tabItem { Label("程式碼", systemImage: "chevron.left.forwardslash.chevron.right") }
                .tag(Mode.code)
            WebModeTab(mode: .terminal)
                .safeAreaInset(edge: .bottom, spacing: 0) { DemoBanner() }
                .tabItem { Label("終端機", systemImage: "terminal") }
                .tag(Mode.terminal)
        }
        .accessibilityHidden(!ready && !model.showingCachedBoard)
        .allowsHitTesting(ready)
        // 看檔案全螢幕:狀態列、Home 列也收起來(要掛在最外層,掛在分頁裡面系統不理)
        .statusBarHidden(model.isReaderFullScreen)
        .persistentSystemOverlays(model.isReaderFullScreen ? .hidden : .automatic)
        // 圈選層(看板用的原生圈選):截圖鋪滿螢幕,提示放在安全區域裡
        .overlay {
            if let screen = snap.screen {
                SnapOverlay(screen: screen, onDone: { snap.finish($0, label: model.screenLabel, kind: model.snapKind) }, onCancel: { snap.cancel() })
            }
        }
        .overlay { FloatingChatWindow() }
        // 從底下升起的視窗都掛在這裡;收好時叫 drainPending,接著打開排隊的下一個
        .sheet(item: $snap.result, onDismiss: { model.drainPending() }) { r in
            SnapSheet(snap: r, projectId: model.currentProjectId ?? "")
                .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: Binding(get: { model.showChat && !model.chatFloating }, set: { model.showChat = $0 }), onDismiss: { model.drainPending() }) {
            ChatPanel()
                .safeAreaInset(edge: .top, spacing: 0) { DemoWriteNotice() }
                .accessibilityIdentifier("chat-sheet")
                .presentationDetents(chatDetents, selection: $chatDetent)
                .presentationDragIndicator(.visible)
                .onAppear { restoreChatDetent() }
        }
        .sheet(item: Binding(get: { model.openCardId.map(CardRef.init) }, set: { model.openCardId = $0?.id }), onDismiss: { model.drainPending() }) { ref in
            CardPopup(cardId: ref.id)
                .safeAreaInset(edge: .top, spacing: 0) { DemoWriteNotice() }
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $model.showSettings, onDismiss: { model.drainPending() }) { SettingsView() }
        .sheet(item: $model.webSheet, onDismiss: { model.drainPending() }) { sheet in
            // 拆出子資料夾是原生畫面;其他(建立專案、整理 spaces、設定各頁)還是網頁
            if case .split(let p) = sheet { SplitProjectView(projectId: p) } else { WebSheetView(sheet: sheet) }
        }
        .sheet(isPresented: $model.showProjectPicker, onDismiss: { model.drainPending() }) { ProjectPicker() }
        .onChange(of: model.mode, initial: true) { _, mode in
            if mode != .terminal { model.mosh.surface?.resignFirstResponder() }
            model.updateTerminalConnection()
        }
        .onChange(of: model.phase) { _, phase in
            if phase == .setup { model.mosh.close() }
            else if case .needPassword = phase { model.mosh.close() }
            else { model.updateTerminalConnection() }
        }
        .onChange(of: model.currentProjectId) { _, project in
            if model.mode == .terminal { model.mosh.focus(project: project); model.updateTerminalConnection() }
        }
        .onChange(of: model.mosh.connectionMethod) { _, _ in model.updateTerminalConnection() }
        .onChange(of: model.mosh.fontSize) { _, _ in model.web.applyTerminalFont() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, model.phase == .ready, !model.isDemo {
                model.mosh.becameActive()
                model.updateTerminalConnection()
            }
        }
        .onChange(of: sizeClass, initial: true) { _, c in model.compact = c != .regular }
        .onChange(of: floating, initial: true) { _, value in model.chatFloating = value }
        .onChange(of: model.showChat) { _, shown in
            if shown && !model.chatFloating { restoreChatDetent() }
            if !shown && model.chatFloating { model.drainPending() }
        }
        .onChange(of: chatDetent) { _, detent in
            let step = (5...19).first { detent == .fraction(Double($0) / 20) }
            UserDefaults.standard.set(step.map { Double($0) / 20 } ?? 1, forKey: "chatSheetFraction")
        }
        .alert("這個專案還沒有 herdr space", isPresented: Binding(get: { model.mode == .terminal && model.needSpace != nil && model.needSpace == model.currentProjectId }, set: { if !$0 { model.needSpace = nil } })) {
            Button("建立並跳過去") { model.web.createSpace(); model.needSpace = nil }
            Button("先不要", role: .cancel) { model.needSpace = nil }
        } message: {
            Text("管家會在 herdr 開一個「\(model.current?.name ?? "")」的 space,終端機跳過去。")
        }
    }

    private func restoreChatDetent() {
        let saved = UserDefaults.standard.object(forKey: "chatSheetFraction") as? Double ?? 1
        let step = Int((min(1, max(0.25, saved)) * 20).rounded())
        chatDetent = step == 20 ? .large : .fraction(Double(step) / 20)
    }
}

struct CardRef: Identifiable { let id: String }

private struct CachedBoardBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.showingCachedBoard, let savedAt = model.cachedBoardSavedAt {
            Text("連線中…顯示上次的資料(\(time(savedAt)))")
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal).padding(.vertical, 10)
                .background(Color.orange.opacity(0.16))
                .accessibilityIdentifier("board-cache-banner")
        }
    }

    private func time(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }
}

private struct DemoBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if #available(iOS 26.0, *) {
            DemoWriteNotice()
        } else if model.isDemo {
            VStack(spacing: 0) {
                HStack {
                    Text("示範模式・資料都是範例")
                    Spacer()
                    Button("離開") { model.leaveDemo() }
                        .accessibilityIdentifier("demo-exit-banner")
                }
                .font(.footnote)
                .padding(.horizontal).padding(.vertical, 8)
                .background(Theme.accent.opacity(0.1), ignoresSafeAreaEdges: [])
                DemoWriteNotice()
            }
            .background(Color(.systemBackground), ignoresSafeAreaEdges: [])
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("demo-banner")
        }
    }
}

private struct DemoWriteNotice: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.isDemo, let message = model.lastError {
            HStack {
                Label(message, systemImage: "info.circle")
                    .accessibilityIdentifier("demo-write-notice")
                Spacer()
                Button { model.lastError = nil } label: { Image(systemName: "xmark") }
                    .accessibilityLabel("關閉提示")
            }
            .font(.footnote)
            .padding(.horizontal).padding(.vertical, 8)
            .background(Color(.secondarySystemBackground))
        }
    }
}

// MARK: - 每一頁共用的頂端:標題是目前專案(點了換專案)

/// 標題用系統的導覽列標題:名字太長系統會自己縮短,右邊的按鈕放不下時收進「⋯」,不會互相蓋住
/// (自己畫的標題系統不會幫忙讓位,長名字會被右邊的按鈕蓋住、左邊被切掉)。
/// 點標題打開選單:直接換專案,或打開完整的專案清單(建立、改名、停止追蹤…)
struct ProjectChrome: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass

    func body(content: Content) -> some View {
        content
            .navigationTitle(model.current?.name ?? String(localized: "選專案", bundle: AppLanguage.bundle))
            .navigationBarTitleDisplayMode(.inline)
            .toolbarTitleMenu { ProjectTitleMenu() }
            .modifier(ProjectSubtitle())
            .if(UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular) { $0.toolbarRole(.editor) }
    }
}

/// 點標題的選單:最近有動靜的專案在前、目前的打勾;雜務/總覽;最後是完整的專案清單
struct ProjectTitleMenu: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let selection = Binding(get: { model.currentProjectId ?? "" }, set: { model.switchProject($0) })
        Picker("專案", selection: selection) {
            ForEach(model.projects) { p in item(p).tag(p.id) }
        }
        .pickerStyle(.inline)
        if !model.specialProjects.isEmpty {
            Picker("其他", selection: selection) {
                ForEach(model.specialProjects) { p in item(p).tag(p.id) }
            }
            .pickerStyle(.inline)
        }
        Section {
            Button { model.present(.projectPicker) } label: { Label("所有專案…", systemImage: "list.bullet") }
        }
        Section {
            if model.isDemo {
                Button(role: .destructive) { model.leaveDemo() } label: { Label("離開示範模式", systemImage: "rectangle.portrait.and.arrow.right") }
                    .accessibilityIdentifier("demo-exit")
            }
        }
    }

    @ViewBuilder
    private func item(_ p: Project) -> some View {
        let wt = model.worktreeCounts[p.id].map { $0 > 0 ? " ⑂\($0)" : "" } ?? ""
        if p.private == true { Label(p.name + wt, systemImage: "lock.fill") } else { Text(p.name + wt) }
    }
}

/// iOS 26 起在標題下面顯示示範模式或隱私專案，示範模式優先。
private struct ProjectSubtitle: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.navigationSubtitle(model.isDemo ? Text("示範模式") : model.current?.private == true ? Text("隱私專案") : Text(""))
        } else {
            content
        }
    }
}

// MARK: - 看板分頁

struct BoardTab: View {
    @Environment(AppModel.self) private var model
    @State private var showRules = false

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            BoardView()
                .safeAreaInset(edge: .top, spacing: 0) { CachedBoardBanner() }
                .overlay { BallLayer() }
                .modifier(ProjectChrome())
                .toolbar {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Menu {
                            Toggle("顯示所有專案的工作卡", isOn: $model.allCards)
                            Toggle("收起看板", isOn: $model.boardCollapsed)
                            Button("工作卡規則…") { showRules = true }
                            Section {
                                Button { model.present(.settings) } label: { Label("設定…", systemImage: "gearshape") }
                                    .accessibilityIdentifier("menu-settings")
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                        }
                        .accessibilityLabel("看板選項")
                        .accessibilityIdentifier("more-menu")
                    }
                }
                .alert("工作卡的規則", isPresented: $showRules) {
                    Button("好") {}
                } message: {
                    Text("提案 → 已核准:派工\n卡住/完成 → 已核准:重新派工(附上次結果)\n進行中/卡住 → 完成:手動標記\n任何 → 提案:退回\n「進行中」只能由派工產生\n\n點卡片看詳情;長按卡片選動作,或拖到別欄。")
                }
        }
    }
}

// MARK: - 程式碼/終端機分頁(管家網頁)

struct WebModeTab: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    let mode: Mode
    @State private var attachToken = 0

    private var regularPad: Bool { UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular }
    private var showsTerminalKeys: Bool { mode == .terminal && !model.isDemo && model.current != nil && model.phase == .ready }
    private var nativeTerminal: Bool {
        mode == .terminal && [.connecting, .mosh, .failed].contains(model.mosh.state)
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Group {
                if model.isDemo {
                    DemoWebUnavailableView()
                        .overlay { BallLayer() }
                } else if model.current != nil && model.keepsContent && !model.showingCachedBoard {
                    ZStack {
                        WebContainer(token: attachToken)
                            .opacity(nativeTerminal ? 0 : 1)
                            .allowsHitTesting(!nativeTerminal)
                            .accessibilityHidden(nativeTerminal)
                        if nativeTerminal { MoshTerminalPane(controller: model.mosh) }
                    }
                    .overlay { BallLayer() }
                    .overlay(alignment: .topTrailing) {
                        if mode == .terminal { MoshStatusCapsule(controller: model.mosh) }
                    }
                } else {
                    ContentUnavailableView("還沒有專案", systemImage: "tray")
                }
            }
            .overlay(alignment: .bottomLeading) {
                if showsTerminalKeys, model.mode == .terminal, !nativeTerminal {
                    TerminalInput(isTyping: $model.termTyping, target: model.terminalTarget)
                        .frame(width: 1, height: 1)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if showsTerminalKeys {
                    TerminalKeyBar()
                }
            }
            .modifier(DrawerPanel(mode: mode))
            .modifier(ProjectChrome())
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if regularPad {
                        Button { model.drawerOpen.toggle() } label: { Image(systemName: "sidebar.right") }
                            .accessibilityIdentifier("drawer-toggle")
                            .accessibilityLabel(model.drawerOpen ? String(localized: "收起管家", bundle: AppLanguage.bundle) : String(localized: "管家", bundle: AppLanguage.bundle))
                    }
                    Menu {
                        if mode == .terminal { branchTools }
                        if !regularPad {
                            Divider()
                            Button(model.drawerOpen ? String(localized: "收起管家側欄", bundle: AppLanguage.bundle) : String(localized: "打開管家側欄", bundle: AppLanguage.bundle)) { model.drawerOpen.toggle() }
                                .accessibilityIdentifier("drawer-toggle")
                        }
                        Section {
                            Button { model.present(.settings) } label: { Label("設定…", systemImage: "gearshape") }
                                .accessibilityIdentifier("menu-settings")
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                    .accessibilityLabel("更多")
                    .accessibilityIdentifier("more-menu")
                }
            }
        }
        // 程式碼和終端機共用同一個網頁:這一頁出現時把網頁搬過來
        .onAppear { attachToken += 1 }
    }

    /// 終端機的支線工具(跟網頁一樣:herdr 停在 agent 上才能開支線;停在支線上換成「帶回」)
    @ViewBuilder
    private var branchTools: some View {
        if let main = model.termState.branchMain {
            Button("帶回") { model.web.handoff() }
                .disabled(!model.termState.mainAlive)
                .accessibilityLabel(model.termState.mainAlive ? String(localized: "把這條支線的結論帶回「\(main)」", bundle: AppLanguage.bundle) : String(localized: "主線已經關閉,沒辦法帶回", bundle: AppLanguage.bundle))
        } else if model.termState.agent {
            Button("開支線(另開 worktree)") { model.web.openBranch(here: false) }
            Button("同資料夾開(不建 worktree)") { model.web.openBranch(here: true) }
        }
    }
}

// MARK: - 貓咪入口(點一下問管家，長按圈選畫面)

struct BallLayer: View {
    @Environment(AppModel.self) private var model
    @State private var drag: CGSize = .zero

    private let size: CGFloat = 56
    private let inset: CGFloat = 16

    var body: some View {
        GeometryReader { geo in
            let c = model.ballCorner
            let x = c.isRight ? geo.size.width - inset - size / 2 : inset + size / 2
            let y = c.isBottom ? geo.size.height - inset - size / 2 : inset + size / 2
            ZStack {
                CatBall(busy: model.chatBusy, unread: model.chatUnread)
                    .frame(width: size, height: size)
                    .position(x: x + drag.width, y: y + drag.height)
                    .gesture(
                        DragGesture(minimumDistance: 8)
                            .onChanged { v in drag = v.translation }
                            .onEnded { v in
                                // 放開:吸到最近的角落(跟網頁一樣)
                                let fx = x + v.translation.width, fy = y + v.translation.height
                                let right = fx > geo.size.width / 2, bottom = fy > geo.size.height / 2
                                model.ballCorner = bottom ? (right ? .br : .bl) : (right ? .tr : .tl)
                                drag = .zero
                            }
                    )
                    .simultaneousGesture(
                        LongPressGesture(minimumDuration: 0.5)
                            .exclusively(before: TapGesture())
                            .onEnded { gesture in
                                switch gesture {
                                case .first(true): model.beginSnap()
                                case .second: openChat()
                                default: break
                                }
                            }
                    )
                    .accessibilityElement()
                    .accessibilityLabel("問管家")
                    .accessibilityIdentifier("steward-ball")
                    .accessibilityHint("可以拖到畫面四個角落")
                    .accessibilityAddTraits(.isButton)
                    .accessibilityAction { openChat() }
                    .accessibilityAction(named: Text("圈選畫面問管家")) { model.beginSnap() }
            }
            .animation(.spring(duration: 0.25), value: model.ballCorner)
        }
    }

    private func openChat() {
        model.chatUnread = false
        model.present(.chat)
    }
}

struct ToolbarCatButton: View {
    @Environment(AppModel.self) private var model
    let action: () -> Void

    var body: some View {
        CatBall(busy: model.chatBusy, unread: model.chatUnread)
            .frame(width: 44, height: 44)
            .gesture(
                LongPressGesture(minimumDuration: 0.5)
                    .exclusively(before: TapGesture())
                    .onEnded { gesture in
                        switch gesture {
                        case .first(true): model.beginSnap()
                        case .second: action()
                        default: break
                        }
                    }
            )
            .accessibilityElement()
            .accessibilityLabel("問管家")
            .accessibilityIdentifier("file-ask")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { action() }
            .accessibilityAction(named: Text("圈選畫面問管家")) { model.beginSnap() }
    }
}

struct CatBall: View {
    let busy: Bool
    let unread: Bool
    @State private var pulse = false

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Circle().fill(Theme.ball)
                .shadow(color: .black.opacity(0.25), radius: 8, y: 4)
            CatLogo().padding(4)
                .scaleEffect(busy && pulse ? 1.06 : 1)
            if unread {
                Circle().fill(.red).frame(width: 12, height: 12)
                    .overlay(Circle().stroke(Color.white, lineWidth: 2))
                    .accessibilityLabel("有新的回答")
            }
        }
        .onChange(of: busy) { _, b in
            if b { withAnimation(.easeInOut(duration: 0.6).repeatForever()) { pulse = true } } else { pulse = false }
        }
    }
}

// MARK: - 管家側欄(程式碼/終端機下面,網頁的 #drawer)

/// 寬畫面在內容右邊放管家側欄；窄畫面從底下升起，預設半高且後面的內容仍可操作。
struct DrawerPanel: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    let mode: Mode
    @State private var detent: PresentationDetent = .medium

    func body(content: Content) -> some View {
        let base = model.drawerOpen && model.mode == mode && !model.isReaderFullScreen && model.phase == .ready
        HStack(spacing: 0) {
            content
            if base && sizeClass == .regular {
                Divider()
                StewardDrawer(embedded: true).frame(width: 360)
            }
        }
        .sheet(isPresented: Binding(get: { base && sizeClass != .regular }, set: { if !$0 && !model.isReaderFullScreen { model.drawerCardId = nil; model.drawerOpen = false } })) {
            StewardDrawer()
                .presentationDetents([.medium, .large], selection: $detent)
                .presentationDragIndicator(.visible)
                .presentationBackgroundInteraction(.enabled(upThrough: .medium))
                .onAppear { detent = .medium }
        }
    }
}

/// 管家側欄(跟網頁的管家側欄一樣:待核准/進行中/卡住的工作卡、目前進度、下一步、卡住的地方)。
/// iPhone 上點工作卡在側欄上面再疊一層;iPad 上照常打開工作卡視窗
struct StewardDrawer: View {
    @Environment(AppModel.self) private var model
    var embedded = false

    var body: some View {
        Group {
            if embedded {
                VStack(spacing: 0) {
                    HStack {
                        Text(model.current?.name ?? String(localized: "管家", bundle: AppLanguage.bundle))
                            .font(.headline)
                            .lineLimit(1)
                        Spacer()
                        Button("完成") { model.drawerCardId = nil; model.drawerOpen = false }
                    }
                    .padding(.horizontal)
                    .frame(height: 50)
                    drawerContent
                }
            } else {
                NavigationStack {
                    drawerContent
                        .navigationTitle(model.current?.name ?? String(localized: "管家", bundle: AppLanguage.bundle))
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("完成") { model.drawerCardId = nil; model.drawerOpen = false }
                            }
                        }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("drawer-panel")
        // 收好了:排隊的視窗(問管家、換專案…)接著打開
        .onDisappear { model.drainPending() }
        .sheet(item: Binding(get: { model.drawerCardId.map(CardRef.init) }, set: { model.drawerCardId = $0?.id })) { ref in
            CardPopup(cardId: ref.id)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }

    private var drawerContent: some View {
        Group {
            if let p = model.current {
                List { sections(p) }
                    .listStyle(.insetGrouped)
            } else {
                ContentUnavailableView("還沒有專案", systemImage: "tray", description: Text("在看板、程式碼頁面或 herdr 選一個專案"))
            }
        }
    }

    @ViewBuilder
    private func sections(_ p: Project) -> some View {
        let s = p.state
        let groups: [(String, [String])] = [(String(localized: "待核准", bundle: AppLanguage.bundle), ["proposed"]), (String(localized: "進行中", bundle: AppLanguage.bundle), ["approved", "running"]), (String(localized: "卡住", bundle: AppLanguage.bundle), ["blocked"])]
        ForEach(groups, id: \.0) { label, cols in
            let list = model.cards.filter { $0.projectId == p.id && cols.contains($0.column) }
            if !list.isEmpty {
                Section("\(label) \(list.count)") {
                    ForEach(list) { c in
                        Button { model.present(.card(c.id)) } label: { DrawerCardRow(card: c) }
                            .foregroundStyle(.primary)
                    }
                }
            }
        }
        Section {
            if let progress = s?.progress, !progress.isEmpty {
                MarkdownText(progress, fixEscapes: true).font(.subheadline)
            } else {
                Text("還沒有紀錄").foregroundStyle(.secondary)
            }
        } header: {
            Text(s?.updatedAt != nil ? String(localized: "目前進度 · \(Fmt.ago(Fmt.date(s?.updatedAt)))", bundle: AppLanguage.bundle) : String(localized: "目前進度", bundle: AppLanguage.bundle))
        }
        if let next = s?.nextSteps, !next.isEmpty {
            Section("下一步") {
                ForEach(Array(next.enumerated()), id: \.offset) { _, t in MarkdownText(t, fixEscapes: true).font(.subheadline) }
            }
        }
        if let blockers = s?.blockers, !blockers.isEmpty {
            Section("卡住的地方") {
                ForEach(Array(blockers.enumerated()), id: \.offset) { _, t in MarkdownText(t, fixEscapes: true).font(.subheadline) }
            }
        }
    }
}

/// 管家側欄裡的一張工作卡:欄位顏色點、標題、交給誰 · 多久前
private struct DrawerCardRow: View {
    let card: Card

    var body: some View {
        HStack(spacing: 10) {
            Circle().fill(columnColor(card.column)).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(card.title).lineLimit(2)
                let meta = [card.agent, card.lastChanged.map { Fmt.ago($0) }].compactMap { $0 }
                if !meta.isEmpty { Text(meta.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary) }
            }
        }
    }
}

/// 標題 + 項目符號清單(管家側欄用)
struct BulletList: View {
    let title: String
    let items: [String]?

    var body: some View {
        if let items, !items.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                if !title.isEmpty { Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary) }
                ForEach(Array(items.enumerated()), id: \.offset) { _, s in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("•").foregroundStyle(.secondary)
                        MarkdownText(s, fixEscapes: true).font(.subheadline)
                    }
                }
            }
        }
    }
}
