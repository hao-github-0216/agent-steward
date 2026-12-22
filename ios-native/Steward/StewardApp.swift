import SwiftUI

@main
struct StewardApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel()
    @State private var push = PushState.shared
    @State private var privacyShield = AppPrivacyShield()
    @Environment(\.scenePhase) private var scenePhase

    #if DEBUG
    init() {
        if SettingsFixture.enabled {
            SettingsFixture.install()
            let fixtureModel = AppModel()
            fixtureModel.setServer(SettingsFixture.base)
            SettingsFixture.prepare(model: fixtureModel)
            _model = State(initialValue: fixtureModel)
        }
    }
    #endif

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .environment(\.locale, AppLanguage.locale)
                .tint(Theme.accent) // 跟網頁一樣的藍
                .task {
                    if UserDefaults.standard.bool(forKey: "demo") { model.enterDemo() }
                    await model.connect()
                }
                .onOpenURL { model.open($0) }
                .onContinueUserActivity("io.github.haogithub0216.agentsteward.native.open") { activity in
                    if let value = activity.userInfo?["url"] as? String, let url = URL(string: value) {
                        model.open(url)
                    }
                }
                // 連上管家後:要推播權限、把 token 交給管家
                .onChange(of: model.phase) { _, now in
                    // 啟動參數 -noPush(模擬器截圖用)時不問推播權限
                    if now == .ready, !model.isDemo, !UserDefaults.standard.bool(forKey: "noPush") {
                        Task {
                            guard !model.isDemo else { return }
                            await push.requestAndRegister()
                            guard !model.isDemo else { return }
                            await push.sendToken(api: model.api)
                        }
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: .stewardPushToken)) { _ in
                    guard !model.isDemo, model.phase == .ready else { return }
                    Task { await push.sendToken(api: model.api) }
                }
                .onReceive(NotificationCenter.default.publisher(for: .stewardDemoWrite).receive(on: RunLoop.main)) { _ in
                    if model.isDemo { model.lastError = DemoData.writeNotice }
                }
                // 點了通知:跳到那個專案
                .onChange(of: push.pendingLink) { _, link in
                    if let link {
                        if !model.isDemo { model.open(link) }
                        push.pendingLink = nil
                    }
                }
                .onChange(of: scenePhase, initial: true) { _, now in
                    APIActivity.shared.update(active: now == .active)
                    if now == .active {
                        model.lockOnResumeIfNeeded()
                        privacyShield.hide()
                        Task { await model.reportAway(false) }
                        Task {
                            if model.phase == .locked { await model.autoUnlockIfNeeded() }
                            else if model.phase == .ready {
                                model.startEvents()
                                await model.refresh()
                                if model.phase == .ready { await model.syncCurrentFromServer() }
                            }
                        }
                    } else {
                        privacyShield.show()
                        if now == .background {
                            model.appLock.didEnterBackground()
                            model.stopEvents()
                            model.code.flushDrafts()
                            let bg = BackgroundTime(name: "StewardChatAway")
                            Task {
                                defer { bg.end() }
                                await model.reportAway(true)
                            }
                        }
                    }
                }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            // 連線成功後保留分頁，重設連線或回到設定時移除。
            if model.keepsContent { AppShell() }
            if !model.hasShownContent && model.phase != .ready && !model.showingCachedBoard {
                AppConnectionOverlay()
            }
        }
        .background {
            AppLockWindow(model: model, locale: locale, scenePhase: scenePhase, colorScheme: colorScheme,
                          shown: model.keepsContent && model.phase != .ready && !model.showingCachedBoard)
                .frame(width: 0, height: 0)
        }
    }
}

private struct AppConnectionOverlay: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            switch model.phase {
            case .setup:
                SetupView()
            case .checking:
                VStack(spacing: 14) {
                    CatLogo().frame(width: 72, height: 72)
                    ProgressView("連線到管家…")
                }
            case .needPassword(let why):
                LoginView(reason: why)
            case .locked:
                LockView()
            case .offline(let why):
                OfflineView(reason: why)
            case .ready:
                EmptyView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(.systemBackground).ignoresSafeArea())
        .accessibilityAddTraits(.isModal)
    }
}

/// 以可互動的獨立視窗覆蓋已開啟的表單，保留底層的檔案與標註畫面。
private struct AppLockWindow: UIViewRepresentable {
    let model: AppModel
    let locale: Locale
    let scenePhase: ScenePhase
    let colorScheme: ColorScheme
    let shown: Bool

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> AnchorView { AnchorView() }

    func updateUIView(_ view: AnchorView, context: Context) {
        let root = AnyView(AppConnectionOverlay()
            .environment(model)
            .environment(\.locale, locale)
            .environment(\.scenePhase, scenePhase)
            .environment(\.colorScheme, colorScheme)
            .tint(Theme.accent))
        let coordinator = context.coordinator
        view.onWindowChange = { [weak view] in
            guard let view else { return }
            coordinator.update(anchor: view, root: root, shown: shown)
        }
        coordinator.update(anchor: view, root: root, shown: shown)
    }

    static func dismantleUIView(_ view: AnchorView, coordinator: Coordinator) {
        view.onWindowChange = nil
        coordinator.hide()
    }

    final class AnchorView: UIView {
        var onWindowChange: (() -> Void)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            onWindowChange?()
        }
    }

    @MainActor
    final class Coordinator {
        private var window: UIWindow?
        private var host: UIHostingController<AnyView>?
        private weak var previousKeyWindow: UIWindow?

        func update(anchor: UIView, root: AnyView, shown: Bool) {
            guard shown, let scene = anchor.window?.windowScene else { hide(); return }
            if let host {
                host.rootView = root
                return
            }
            previousKeyWindow = scene.windows.first(where: \.isKeyWindow) ?? anchor.window
            let host = UIHostingController(rootView: root)
            let window = UIWindow(windowScene: scene)
            window.windowLevel = .alert
            window.rootViewController = host
            window.isUserInteractionEnabled = true
            self.host = host
            self.window = window
            window.makeKeyAndVisible()
        }

        func hide() {
            guard let window else { return }
            window.isHidden = true
            window.rootViewController = nil
            self.window = nil
            host = nil
            if let previousKeyWindow, !previousKeyWindow.isHidden { previousKeyWindow.makeKey() }
            previousKeyWindow = nil
        }
    }
}

/// 以獨立視窗遮住整個 App，包括已開啟的表單與對話框。
@MainActor
private final class AppPrivacyShield {
    private var windows: [UIWindow] = []

    func show() {
        guard windows.isEmpty else { return }
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            let window = UIWindow(windowScene: scene)
            window.windowLevel = .alert + 1
            window.rootViewController = UIHostingController(rootView:
                ZStack {
                    Color(.systemBackground).ignoresSafeArea()
                    CatLogo().frame(width: 84, height: 84)
                }
                .accessibilityIdentifier("app.privacyShield")
            )
            window.isUserInteractionEnabled = false
            window.isHidden = false
            windows.append(window)
        }
    }

    func hide() {
        for window in windows { window.isHidden = true }
        windows.removeAll()
    }
}
