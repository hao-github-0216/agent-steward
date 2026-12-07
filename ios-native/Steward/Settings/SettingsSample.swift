import CryptoKit
import Foundation

/// 設定範例只保存在記憶體，重新啟動 App 後還原。
final class SettingsSample {
    enum UpdateScenario: String {
        case currentDesktop, currentService, currentServiceBadURL, currentServiceModified, currentServiceDev, legacy
    }

    // 示範內容跟隨系統首選語言，不使用介面字串目錄。
    private static func text(_ chinese: String, _ english: String) -> String {
        (Locale.preferredLanguages.first ?? "").hasPrefix("zh") ? chinese : english
    }

    private let lock = NSLock()
    private let demo: Bool
    private let desktop: Bool
    private let failingWrites: Bool
    private let updateScenario: UpdateScenario
    private var values = SettingsSample.initialSettings
    private var pluginPolls = 0
    private var loginActive = false
    private var loginPolls = 0
    private var passwordSet = true
    private var authed: Bool
    private var unlocked = true
    private var devices: [String: [String: Any]] = [:]
    private var challenges: [String: String] = [:]

    init(demo: Bool = false, desktop: Bool = true, failingWrites: Bool = false, updateScenario: UpdateScenario = .currentDesktop, authed: Bool = true) {
        self.demo = demo
        self.desktop = updateScenario == .currentDesktop ? desktop : false
        self.failingWrites = failingWrites
        self.updateScenario = updateScenario
        self.authed = authed
    }

    private static let initialSettings: [String: Any] = [
        "version": 1,
        "user": ["name": SettingsSample.text("測試使用者", "Test User")], "ui": ["lang": "zh-TW"], // i18n-ok: 依系統語言選擇的示範資料
        "desktop": ["herdrCli": true, "herdrConfig": true, "autostart": true, "autoUpdate": true, "notify": true],
        "paths": ["createRoot": "~/Projects", "privacy": ["~/Private"], "usePiPrivacy": false],
        "code": ["autoFetch": "ask", "autoFetchMinutes": 3],
        "cards": ["defaultAgent": ""],
        "access": ["passwordHash": "set", "tailscale": ["enabled": false], "tailscaleUsers": [], "lan": ["enabled": false]],
        "server": ["publicUrl": "", "port": 8800, "terminalPort": 8801, "hosts": ["127.0.0.1"]],
        "providers": [
            ["id": "openai", "type": "builtin", "builtin": "openai", "auth": "apiKey", "name": "OpenAI", "apiKey": "••••test"],
            ["id": "ollama", "type": "openai-compatible", "name": "Ollama", "baseUrl": "http://localhost:11434/v1", "local": true, "models": ["llama3", "bge-m3"]],
            ["id": "claude-cli", "type": "agent-cli", "name": "Claude CLI", "cli": "claude", "local": false]
        ],
        "routing": [
            "chat": ["primary": "openai/gpt-4.1", "fallback": "ollama/llama3"],
            "suggest": ["primary": "openai/gpt-4.1", "fallback": ""],
            "digest": ["primary": "openai/gpt-4.1", "fallback": ""],
            "judge": ["primary": "openai/gpt-4.1", "fallback": ""],
            "commitmsg": ["primary": "claude-cli/default", "fallback": ""],
            "privacy": "ollama/llama3", "embedding": "ollama/bge-m3"
        ],
        "notify": ["kind": "telegram", "telegram": ["botToken": "••••test", "chatId": "12345"], "webhook": ["url": ""], "hermes": ["url": "", "route": "steward"]],
        "plugins": ["latex": ["enabled": false], "notebook": ["enabled": false], "office": ["enabled": true]],
        "futureSetting": ["unknown": "kept"]
    ]

    private func merged(_ old: [String: Any], _ incoming: [String: Any]) -> [String: Any] {
        var result = old
        for (name, value) in incoming {
            if let text = value as? String, text.hasPrefix("••••") { continue }
            if let nested = value as? [String: Any] { result[name] = merged(result[name] as? [String: Any] ?? [:], nested) }
            else { result[name] = value }
        }
        return result
    }

    private var plugins: [[String: Any]] {
        let running = (1...2).contains(pluginPolls)
        return [
            ["id": "latex", "name": SettingsSample.text("LaTeX 編譯", "LaTeX compilation"), "enabled": pluginPolls >= 3, "status": running ? "installing" : pluginPolls >= 3 ? "installed" : "missing", "size": SettingsSample.text("約 250 MB(TinyTeX)", "About 250 MB (TinyTeX)"), "description": SettingsSample.text("程式碼頁打開 .tex 時可以編譯,錯誤會列出來並跳到那一行,PDF 在旁邊自動更新。缺少的 LaTeX 套件會在編譯時自動安裝。", "Compile .tex files in Code, list errors and jump to their lines, and update the PDF alongside. Missing LaTeX packages are installed automatically during compilation."), "detail": SettingsSample.text("還沒安裝", "Not installed"), "removable": pluginPolls >= 3, "job": pluginPolls > 0 ? ["running": running, "progress": min(100, pluginPolls * 35), "message": running ? SettingsSample.text("下載中…", "Downloading…") : SettingsSample.text("安裝完成", "Installation complete"), "log": [SettingsSample.text("準備安裝…", "Preparing to install…"), SettingsSample.text("下載中…", "Downloading…")]] : NSNull()], // i18n-ok: 依系統語言選擇的示範資料
            ["id": "notebook", "name": SettingsSample.text("Notebook 執行", "Notebook execution"), "enabled": false, "status": "system", "size": SettingsSample.text("約 300 MB(Python + Jupyter)", "About 300 MB (Python + Jupyter)"), "description": SettingsSample.text("程式碼頁的 .ipynb 可以直接執行儲存格。", "Run .ipynb cells directly in Code."), "detail": SettingsSample.text("沿用電腦上已經裝了 ipykernel 的 Python", "Using Python with ipykernel installed on this computer"), "removable": false], // i18n-ok: 依系統語言選擇的示範資料
            ["id": "office", "name": SettingsSample.text("Office 編輯", "Office editing"), "enabled": true, "status": "ready", "size": SettingsSample.text("不用下載", "No download required"), "description": SettingsSample.text("程式碼頁的 Word / Excel / PowerPoint 檔多一個「用 Office 編輯」。", "Word / Excel / PowerPoint files in Code have an additional “Edit in Office” option."), "detail": SettingsSample.text("不需要安裝(Office 在你自己的電腦上)", "No installation needed (Office runs on your computer)"), "removable": false] // i18n-ok: 依系統語言選擇的示範資料
        ]
    }

    private static func base64URLData(_ value: String) -> Data? {
        var base64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while base64.count % 4 != 0 { base64 += "=" }
        return Data(base64Encoded: base64)
    }

    func response(for request: URLRequest, body: Data?) -> (Int, [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        let input = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        switch (method, path) {
        case ("GET", "/api/auth/status"):
            return (200, ["authed": authed, "unlocked": authed && unlocked, "how": demo ? "demo" : "password", "hasPassword": passwordSet, "local": false])
        case ("GET", "/api/board"):
            return (200, ["projects": [], "cards": [], "spaceInfo": [:]])
        case ("GET", "/api/current"): return (200, [:])
        case ("GET", "/api/agents"): return (200, ["agents": []])
        case ("GET", "/api/worktree-counts"): return (200, ["counts": [:]])
        case ("GET", "/api/settings"):
            return (200, ["settings": values, "platform": "darwin", "desktop": desktop, "detected": ["tailscale": true, "piPrivacy": true, "hermes": false, "lanIps": ["192.0.2.10"], "port": 8800]])
        case ("PUT", "/api/settings"):
            if failingWrites { return (500, ["error": SettingsSample.text("測試儲存失敗", "Test save failed")]) } // i18n-ok: 依系統語言選擇的示範資料
            let patch = input["settings"] as? [String: Any] ?? [:]
            values = merged(values, patch)
            return (200, ["settings": values, "restartNeeded": patch["server"] != nil || (patch["access"] as? [String: Any])?["lan"] != nil])
        case ("GET", "/api/settings/models"):
            let providers = values["providers"] as? [[String: Any]] ?? []
            return (200, ["providers": providers.map { provider -> [String: Any] in
                let id = provider["id"] as? String ?? ""
                return ["id": id, "name": provider["name"] ?? id, "type": provider["type"] ?? "builtin", "local": provider["local"] ?? false, "signedIn": provider["auth"] as? String == "login", "models": provider["models"] ?? (id == "openai" ? ["gpt-4.1"] : ["default"]), "cli": provider["cli"] ?? NSNull()]
            }, "loginProviders": ["openai": "ChatGPT", "anthropic": "Claude", "github-copilot": "GitHub Copilot"], "cliProviders": [["id": "codex-cli", "name": "Codex CLI", "type": "agent-cli", "cli": "codex"]], "piProviders": [["id": "pi-local", "name": SettingsSample.text("pi 本地", "Local pi"), "type": "pi-models", "piProvider": "pi-local", "local": true]], "cliNotes": ["claude": SettingsSample.text("使用 Claude 訂閱", "Use Claude subscription")], "builtins": ["openai", "anthropic", "google"]]) // i18n-ok: 依系統語言選擇的示範資料
        case ("GET", "/api/settings/agents"):
            return (200, ["agents": [["id": "claude", "name": "Claude Code", "installed": true, "path": "/sample/bin/claude", "dispatch": true, "records": true, "can": ["brief": true, "mcp": true, "instructions": true], "on": ["brief": true, "mcp": true, "instructions": true], "integrated": true, "manual": "claude mcp add steward"], ["id": "codex", "name": "Codex", "installed": false, "dispatch": true, "records": true, "can": ["mcp": true], "on": [:], "integrated": false]]])
        case ("GET", "/api/settings/plugins"):
            if pluginPolls > 0 && pluginPolls < 3 { pluginPolls += 1 }
            return (200, ["plugins": plugins])
        case ("GET", "/api/settings/update"):
            var update: [String: Any] = ["current": "0.4.0", "latest": "0.4.1", "hasUpdate": true, "desktop": desktop, "dev": updateScenario == .currentServiceDev, "url": "https://example.invalid/release", "notes": SettingsSample.text("範例版本更新說明", "Sample release notes"), "downloadUrl": "https://example.invalid/download", "components": [["id": "herdr", "name": "herdr", "version": "1.0", "license": "MIT", "home": "https://example.invalid/herdr"]]] // i18n-ok: 依系統語言選擇的示範資料
            if updateScenario == .legacy {
                update["running"] = false
            } else {
                update["releaseUrl"] = "https://example.invalid/releases/0.4.0"
                let modified = updateScenario == .currentServiceModified
                update["integrity"] = ["status": modified ? "modified" : "ok", "counts": ["changed": modified ? 1 : 0, "missing": modified ? 1 : 0, "added": modified ? 1 : 0]]
                if updateScenario == .currentServiceBadURL { update["downloadUrl"] = "javascript:alert(1)" }
            }
            return (200, update)
        case ("GET", "/api/push/status"):
            if demo { return (200, ["configured": false, "mode": "none", "devices": [[String: Any]]()]) }
            return (200, ["configured": true, "mode": "relay", "devices": [["name": SettingsSample.text("測試 iPhone", "Test iPhone"), "platform": "ios", "encrypted": true], ["name": SettingsSample.text("舊版裝置", "Legacy device"), "platform": "ios", "encrypted": false]]]) // i18n-ok: 依系統語言選擇的示範資料
        case ("POST", "/api/settings/test-provider"):
            return (200, ["ok": true, "model": "gpt-4.1", "reply": "OK", "latencyMs": 12, "models": ["gpt-4.1"]])
        case ("POST", "/api/auth/password"):
            if !demo {
                guard (input["next"] as? String ?? "").count >= 8 else { return (400, ["error": SettingsSample.text("新密碼至少要 8 個字", "New password must be at least 8 characters")]) } // i18n-ok: 依系統語言選擇的示範資料
                passwordSet = true
            }
            return (200, ["ok": true])
        case ("POST", "/api/settings/tailscale"):
            if demo { return (200, ["ok": true, "url": "", "settings": values]) }
            let enabled = input["enable"] as? Bool ?? false
            let base = request.url.flatMap { URL(string: "/", relativeTo: $0)?.absoluteURL.absoluteString } ?? ""
            values = merged(values, ["access": ["tailscale": ["enabled": enabled]], "server": ["publicUrl": enabled ? base : ""]])
            return (200, ["ok": true, "url": enabled ? base : "", "settings": values])
        case ("POST", "/api/settings/update"):
            return (400, ["error": SettingsSample.text("這個安裝方式不支援自動更新，請改裝桌面 App", "This installation can't update itself. Please switch to the desktop app.")]) // i18n-ok: 依系統語言選擇的示範資料
        case ("POST", "/api/settings/login"):
            if !demo { loginActive = true; loginPolls = 0 }
            return (200, ["session": "0123456789abcdef01234567"])
        case ("POST", "/api/settings/logout-provider"), ("POST", "/api/settings/test-notify"), ("POST", "/api/push/test"), ("POST", "/api/desktop/update"):
            return (200, ["ok": true])
        case ("POST", "/api/auth/login"):
            authed = true
            unlocked = true
            return (200, ["ok": true])
        case ("POST", "/api/auth/unlock"):
            guard authed else { return (401, ["error": "Login required", "login": true]) }
            unlocked = true
            return (200, ["ok": true])
        case ("POST", "/api/auth/logout"):
            authed = false
            unlocked = false
            return (200, ["ok": true])
        case ("POST", "/api/auth/device/register"):
            guard authed && unlocked else { return (401, ["error": "Locked", "locked": true]) }
            guard let publicKey = input["publicKey"] as? String,
                  let keyData = Self.base64URLData(publicKey),
                  keyData.count == 65, keyData.first == 0x04,
                  (try? P256.Signing.PublicKey(x963Representation: keyData)) != nil else {
                return (400, ["error": "Invalid public key"])
            }
            let id = UUID().uuidString
            let now = ISO8601DateFormatter().string(from: .now)
            devices[id] = ["id": id, "name": input["name"] as? String ?? "iPhone", "publicKey": publicKey, "createdAt": now, "lastUsedAt": now]
            return (200, ["id": id])
        case ("POST", "/api/auth/device/challenge"):
            guard let id = input["id"] as? String, devices[id] != nil else { return (404, ["error": "Device not found"]) }
            let challenge = UUID().uuidString
            challenges[challenge] = id
            return (200, ["challenge": challenge])
        case ("POST", "/api/auth/device/login"):
            guard let id = input["id"] as? String, devices[id] != nil,
                  let challenge = input["challenge"] as? String,
                  challenges.removeValue(forKey: challenge) == id,
                  let keyString = devices[id]?["publicKey"] as? String,
                  let keyData = Self.base64URLData(keyString),
                  let key = try? P256.Signing.PublicKey(x963Representation: keyData),
                  let signatureString = input["signature"] as? String,
                  let signatureData = Self.base64URLData(signatureString),
                  let signature = try? P256.Signing.ECDSASignature(derRepresentation: signatureData),
                  key.isValidSignature(signature, for: DeviceKey.loginMessage(challenge: challenge, id: id)) else {
                return (401, ["error": "Invalid device signature"])
            }
            devices[id]?["lastUsedAt"] = ISO8601DateFormatter().string(from: .now)
            authed = true
            unlocked = true
            return (200, ["ok": true])
        case ("GET", "/api/auth/credentials"):
            let list = devices.values.map { device in device.filter { $0.key != "publicKey" } }
            return (200, ["credentials": [], "devices": list])
        default:
            if method == "DELETE", path.hasPrefix("/api/auth/credentials/") {
                let id = request.url?.lastPathComponent ?? ""
                guard devices.removeValue(forKey: id) != nil else { return (404, ["error": "Device not found"]) }
                return (200, ["ok": true])
            }
            if path.hasPrefix("/api/settings/login/") {
                // 示範登入直接完成，不提供會開啟瀏覽器的網址。
                if demo { return (200, ["ok": true, "status": "done"]) }
                if path.hasSuffix("/cancel") { loginActive = false; return (200, ["ok": true]) }
                if path.hasSuffix("/code") { loginPolls = 2; return (200, ["ok": true]) }
                loginPolls += 1
                return (200, ["status": loginPolls > 2 || !loginActive ? "done" : "waiting", "userCode": "TEST-CODE", "url": "https://example.invalid/login"])
            }
            if method == "POST", path.hasPrefix("/api/settings/agents/") {
                return (200, ["changed": demo ? [] : ["/sample/agent.json"]])
            }
            if method == "POST", path.hasPrefix("/api/settings/plugins/") {
                if demo { return (200, ["plugins": plugins, "started": false]) }
                if path.hasSuffix("/remove") { pluginPolls = 0 }
                else if input["enable"] as? Bool == true { pluginPolls = 1 }
                else { pluginPolls = 0 }
                return (200, ["plugins": plugins, "started": pluginPolls == 1])
            }
            return (404, ["error": SettingsSample.text("範例資料未定義的路由: \(method) \(path)", "Route not defined in sample data: \(method) \(path)")]) // i18n-ok: 依系統語言選擇的示範資料
        }
    }
}
