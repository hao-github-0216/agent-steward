// 連線相關畫面:掃描配對、手動輸入、密碼登入與離線引導。
import SwiftUI

struct SetupView: View {
    @Environment(AppModel.self) private var model
    @State private var text = ""
    @State private var code = ""
    @State private var linkURLs: [URL] = []
    @State private var manual = false
    @State private var scanning = false
    @State private var error: String?
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(spacing: 10) {
                        CatLogo().frame(width: 84, height: 84)
                        Text("專案管家").font(.title2.bold())
                        Text("連到你電腦上的專案管家")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }
                Section {
                    if PairingScanner.available {
                        Button {
                            focused = false
                            scanning = true
                        } label: {
                            Label("掃描 QR code", systemImage: "qrcode.viewfinder")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("pairing-scan")
                    } else {
                        Label("這台裝置目前無法掃描，請手動輸入配對碼", systemImage: "qrcode")
                            .foregroundStyle(.secondary)
                            .accessibilityIdentifier("pairing-scan-unavailable")
                    }
                } footer: {
                    Text("在電腦的管家「設定 → 遠端存取 → 新增手機或平板」取得 QR code 或配對碼。")
                }
                if model.pairing {
                    Section { ProgressView("正在配對…").accessibilityIdentifier("pairing-progress") }
                }
                if let message = error ?? model.pairingError {
                    Section {
                        Text(message).foregroundStyle(.red).accessibilityIdentifier("pairing-error")
                        if model.pairingNeedsTailscale {
                            TailscaleGuidance(retry: retryPairing)
                        } else if model.pairingRequest != nil {
                            Button("再試一次", action: retryPairing)
                                .accessibilityIdentifier("pairing-retry")
                        }
                    }
                }
                Section {
                    DisclosureGroup(isExpanded: $manual) {
                        TextField("https://你的電腦.xxxx.ts.net:8793/", text: $text)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($focused)
                            .submitLabel(.go)
                            .onSubmit(save)
                            .onChange(of: text) { previous, value in
                                if value.count > previous.count + 1 { readLink(value) }
                                else if value != linkURLs.first?.absoluteString { linkURLs = [] }
                            }
                            .accessibilityIdentifier("server-url")
                        TextField("配對碼（選填）", text: $code)
                            .onChange(of: code) { _, value in
                                let formatted = PairingCode.display(value)
                                if code != formatted { code = formatted }
                            }
                            .keyboardType(.asciiCapable)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .textContentType(.oneTimeCode)
                            .submitLabel(.go)
                            .onSubmit(save)
                            .accessibilityIdentifier("pairing-code")
                        Button("連線", action: save)
                            .frame(maxWidth: .infinity)
                            .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .accessibilityIdentifier("pairing-connect")
                    } label: {
                        Text("手動輸入").accessibilityIdentifier("pairing-manual")
                    }
                } footer: {
                    if manual { Text("配對碼留空時，會改用管理密碼登入。也可以直接貼上配對連結。") }
                }
                Section {
                    Button("先看示範") {
                        focused = false
                        model.enterDemo()
                        Task { await model.connect() }
                    }
                    .frame(maxWidth: .infinity)
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("demo-enter")
                } footer: {
                    Text("不用連管家，用範例資料看看各個畫面")
                }
            }
            .disabled(model.pairing)
            .toolbar {
                if model.server != nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { Task { await model.connect() } }.disabled(model.pairing)
                    }
                }
            }
            .sheet(isPresented: $scanning) {
                NavigationStack {
                    PairingScanner { url in
                        scanning = false
                        model.openPairingLink(url)
                    } onFailure: { message in
                        scanning = false
                        error = message
                    }
                    .ignoresSafeArea(edges: .bottom)
                    .navigationTitle("掃描 QR code")
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { scanning = false } } }
                }
            }
        }
    }

    private func readLink(_ value: String) {
        guard let url = URL(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
              let link = PairingLink(url: url) else {
            if value != linkURLs.first?.absoluteString { linkURLs = [] }
            return
        }
        linkURLs = link.urls
        code = PairingCode.display(link.code)
        text = link.urls[0].absoluteString
    }

    private func save() {
        focused = false
        if let url = URL(string: text), url.scheme?.lowercased() == "agentsteward" {
            error = nil
            model.openPairingLink(url)
            return
        }
        guard let url = API.normalize(text) else {
            error = String(localized: "網址看起來不對,例如 https://my-mac.tail1234.ts.net:8793/", bundle: AppLanguage.bundle)
            return
        }
        error = nil
        if !PairingCode.normalize(code).isEmpty {
            let urls = linkURLs.isEmpty ? [url] : linkURLs
            Task { await model.pair(urls: urls, code: code) }
        } else {
            model.setServer(url)
            Task { await model.connect() }
        }
    }

    private func retryPairing() {
        guard let request = model.pairingRequest else { return }
        error = nil
        Task { await model.pair(urls: request.urls, code: request.code) }
    }
}

struct LoginView: View {
    @Environment(AppModel.self) private var model
    let reason: String
    @State private var password = ""
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SecureField("管理密碼", text: $password)
                        .textContentType(.password)
                        .accessibilityIdentifier("login.password")
                        .submitLabel(.go)
                        .onSubmit(go)
                } header: {
                    Text("登入管家")
                } footer: {
                    Text(reason)
                }
                Section {
                    Button(action: go) {
                        if busy { ProgressView().frame(maxWidth: .infinity) } else { Text("登入").frame(maxWidth: .infinity) }
                    }
                    .disabled(password.isEmpty || busy)
                    Button("更換管家網址", role: .destructive) { model.forgetServer() }
                }
            }
            .navigationTitle(model.server?.host() ?? String(localized: "管家", bundle: AppLanguage.bundle))
        }
    }

    private func go() {
        busy = true
        Task {
            await model.login(password)
            busy = false
        }
    }
}

struct OfflineView: View {
    @Environment(AppModel.self) private var model
    let reason: String

    var body: some View {
        ScrollView {
            ContentUnavailableView {
                Label("連不上管家", systemImage: "wifi.exclamationmark")
            } description: {
                if model.offlineNeedsTailscale { Text(reason) }
                else { Text("\(reason)\n\n電腦有開著嗎?手機的 Tailscale 有連上嗎?") }
            } actions: {
                if model.offlineNeedsTailscale {
                    TailscaleGuidance { Task { await model.connect() } }
                } else {
                    Button("再試一次") { Task { await model.connect() } }
                        .buttonStyle(.borderedProminent)
                }
                Button("更換管家網址") { model.forgetServer() }
            }
        }
    }
}

struct TailscaleGuidance: View {
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("這台手機要先安裝 Tailscale，並登入跟電腦同一個帳號")
                .font(.headline)
            Text("1. 從 App Store 安裝 Tailscale")
            Text("2. 登入跟電腦同一個 Tailscale 帳號")
            Text("3. 開啟 Tailscale 連線，再回來重試")
            Link("到 App Store 安裝 Tailscale", destination: URL(string: "https://apps.apple.com/app/tailscale/id1470499037")!)
                .accessibilityIdentifier("tailscale-app-store")
            Button("再試一次", action: retry)
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("tailscale-retry")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tailscale-guide")
    }
}

/// 管家的貓(跟網頁浮動球同一隻),用 SwiftUI 畫,不用圖片檔
struct CatLogo: View {
    var body: some View {
        Canvas { ctx, size in
            let s = min(size.width, size.height) / 64
            func p(_ x: Double, _ y: Double) -> CGPoint { CGPoint(x: x * s, y: y * s) }
            func tri(_ a: (Double, Double), _ b: (Double, Double), _ c: (Double, Double), _ color: Color) {
                var path = Path()
                path.move(to: p(a.0, a.1)); path.addLine(to: p(b.0, b.1)); path.addLine(to: p(c.0, c.1)); path.closeSubpath()
                ctx.fill(path, with: .color(color))
            }
            func oval(_ cx: Double, _ cy: Double, _ rx: Double, _ ry: Double, _ color: Color) {
                ctx.fill(Path(ellipseIn: CGRect(x: (cx - rx) * s, y: (cy - ry) * s, width: rx * 2 * s, height: ry * 2 * s)), with: .color(color))
            }
            let orange = Color(red: 0.965, green: 0.627, blue: 0.302)
            tri((11, 27), (13, 6), (28, 17), orange)
            tri((53, 27), (51, 6), (36, 17), orange)
            tri((15, 22), (16, 11), (24, 17), Color(red: 1, green: 0.70, blue: 0.76))
            tri((49, 22), (48, 11), (40, 17), Color(red: 1, green: 0.70, blue: 0.76))
            oval(32, 37, 24, 21, orange)
            oval(32, 44, 15, 11, Color(red: 1, green: 0.965, blue: 0.918))
            let eye = Color(red: 0.231, green: 0.165, blue: 0.125)
            oval(22.5, 35, 4.2, 5, eye); oval(41.5, 35, 4.2, 5, eye)
            oval(24, 33, 1.6, 1.6, .white); oval(43, 33, 1.6, 1.6, .white)
            tri((30, 41.5), (34, 41.5), (32, 43.9), Color(red: 1, green: 0.48, blue: 0.58))
            var mouth = Path()
            mouth.move(to: p(27.5, 45.5))
            mouth.addQuadCurve(to: p(32, 45.5), control: p(29.7, 48.1))
            mouth.addQuadCurve(to: p(36.5, 45.5), control: p(34.3, 48.1))
            ctx.stroke(mouth, with: .color(eye), style: StrokeStyle(lineWidth: 1.5 * s, lineCap: .round))
        }
        .accessibilityHidden(true)
    }
}
