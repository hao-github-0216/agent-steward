// 管家設定使用原生表單，這支 iPhone 的網址與推播設定留在首頁。
import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var confirmForget = false
    @State private var settings = SettingsStore()

    /// 跟網頁相同的八個設定分頁。
    private static let webTabs: [(String, String, String)] = [
        ("general", String(localized: "一般", bundle: AppLanguage.bundle), "gearshape"), ("ai", String(localized: "AI 接口", bundle: AppLanguage.bundle), "cpu"), ("routing", String(localized: "路由", bundle: AppLanguage.bundle), "arrow.triangle.branch"),
        ("agents", "Agent", "person.2"), ("access", String(localized: "存取", bundle: AppLanguage.bundle), "lock.shield"), ("notify", String(localized: "推播", bundle: AppLanguage.bundle), "bell"),
        ("plugins", String(localized: "外掛", bundle: AppLanguage.bundle), "puzzlepiece.extension"), ("about", String(localized: "關於", bundle: AppLanguage.bundle), "info.circle"),
    ]

    var body: some View {
        NavigationStack {
            Form {
                if !model.isDemo {
                    Section {
                        NavigationLink { ServersSettingsView() } label: {
                            Label("管家", systemImage: "server.rack")
                        }
                        .accessibilityIdentifier("settings-servers")
                    }
                }
                Section("管家設定") {
                    ForEach(Self.webTabs, id: \.0) { t in
                        NavigationLink {
                            settingsPage(t.0)
                        } label: {
                            Label(t.1, systemImage: t.2)
                        }
                        .accessibilityIdentifier("settings-\(t.0)")
                    }
                    if settings.loading { ProgressView("讀取中…") }
                }
                Section {
                    LabeledContent("管家網址", value: model.server?.absoluteString ?? "—")
                    if model.isDemo {
                        Button("離開示範模式", role: .destructive) { dismiss(); model.leaveDemo() }
                    } else {
                        Button("更換管家網址", role: .destructive) { confirmForget = true }
                    }
                } header: {
                    Text("這支 iPhone")
                } footer: {
                    if model.isDemo {
                        Text("示範模式不會要求通知權限，也不會註冊或傳送推播。")
                    }
                }
                if !model.isDemo {
                    PushSettingsSection()
                }
                Section {
                    LabeledContent("版本", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
                }
                Section {
                    NavigationLink { WebPage(sheet: .full) } label: { Label("完整網頁版", systemImage: "safari") }
                } footer: {
                    Text("跟電腦上打開的網頁一模一樣(看板拖拉、建立專案、整理 spaces 都在)。")
                }
            }
            .navigationTitle("設定")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
            }
            .confirmationDialog("要更換管家網址嗎?", isPresented: $confirmForget, titleVisibility: .visible) {
                Button("更換", role: .destructive) { dismiss(); model.forgetServer() }
            }
        }
        .environment(settings)
        .task { await settings.load(api: model.api) }
        .alert("設定失敗", isPresented: Binding(get: { settings.error != nil }, set: { if !$0 { settings.error = nil } })) {
            Button("好") { settings.error = nil }
        } message: {
            Text(settings.error ?? "")
        }
    }

    @ViewBuilder
    private func settingsPage(_ tab: String) -> some View {
        switch tab {
        case "general": GeneralSettingsView()
        case "ai": AISettingsView()
        case "routing": RoutingSettingsView()
        case "agents": AgentSettingsView()
        case "access": AccessSettingsView()
        case "notify": NotifySettingsView()
        case "plugins": PluginSettingsView()
        default: AboutSettingsView()
        }
    }
}

struct PushSettingsSection: View {
    @Environment(AppModel.self) private var model
    @State private var push = PushState.shared
    @State private var serverReady: Bool?
    @State private var testing = false
    @State private var result: String?

    var body: some View {
        Section {
            LabeledContent("iPhone 權限") {
                switch push.authorized {
                case .some(true): Text("已允許").foregroundStyle(.green)
                case .some(false): Text("已關閉").foregroundStyle(.red)
                case .none: Text("還沒問過")
                }
            }
            LabeledContent("管家推播金鑰") {
                switch serverReady {
                case .some(true): Text("已設定").foregroundStyle(.green)
                case .some(false): Text("還沒設定").foregroundStyle(.orange)
                case .none: ProgressView()
                }
            }
            if push.authorized == false {
                Button("到 iPhone 設定打開通知") {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
                }
            } else if push.authorized == nil {
                Button("允許推播通知") { Task { await push.requestAndRegister() } }
            }
            Button {
                Task { await test() }
            } label: {
                if testing { ProgressView() } else { Text("傳一則測試通知") }
            }
            .disabled(push.token == nil || serverReady != true || testing)
        } header: {
            Text("推播通知")
        } footer: {
            Text(result ?? push.lastError ?? String(localized: "有新提案、工作卡卡住、派出去的工作完成或在等你回應時通知你;點通知會打開那個專案。", bundle: AppLanguage.bundle))
        }
        .task {
            guard !model.isDemo else { return }
            await push.refreshAuthorization()
            serverReady = (try? await model.api?.pushStatus())?.configured ?? false
        }
    }

    private func test() async {
        guard !model.isDemo, let api = model.api, let token = push.token else { return }
        testing = true
        defer { testing = false }
        await push.sendToken(api: api)
        do {
            try await api.testPush(token: token)
            result = String(localized: "已送出,幾秒內會收到。", bundle: AppLanguage.bundle)
        } catch {
            result = error.localizedDescription
        }
    }
}
