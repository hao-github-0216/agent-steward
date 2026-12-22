import Foundation
import Observation
import UIKit

struct MoshConnection: Decodable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let host: String
    let port: Int
    private let key: String

    init(host: String, port: Int, key: String) {
        self.host = host
        self.port = port
        self.key = key
    }

    func withKey<T>(_ body: (String) throws -> T) rethrows -> T { try body(key) }
    var description: String { "MoshConnection(port: \(port), key: [redacted])" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: ["port": port]) }
}

enum MoshFailure: Error, LocalizedError, Equatable {
    case unsupported, missing, noTailnet, network, authentication, invalidResponse, start, timeout, disconnected, image

    var errorDescription: String? {
        switch self {
        case .unsupported: String(localized: "這個平台不支援 mosh", bundle: AppLanguage.bundle)
        case .missing: String(localized: "管家尚未安裝 mosh-server", bundle: AppLanguage.bundle)
        case .noTailnet: String(localized: "管家沒有可用的 Tailscale IPv4 位址", bundle: AppLanguage.bundle)
        case .network: String(localized: "連不上管家的 mosh API", bundle: AppLanguage.bundle)
        case .authentication: String(localized: "請先登入並解鎖管家，再重試 mosh", bundle: AppLanguage.bundle)
        case .invalidResponse: String(localized: "管家的 mosh 回應格式不正確", bundle: AppLanguage.bundle)
        case .start: String(localized: "無法啟動 mosh 工作階段", bundle: AppLanguage.bundle)
        case .timeout: String(localized: "5 秒內未連上 mosh，請檢查 UDP 連線", bundle: AppLanguage.bundle)
        case .disconnected: String(localized: "mosh 工作階段已結束", bundle: AppLanguage.bundle)
        case .image: String(localized: "圖片上傳失敗，請再試一次", bundle: AppLanguage.bundle)
        }
    }
}

protocol MoshAPIClient {
    func createMoshSession() async throws -> MoshConnection
    func closeMoshSession(port: Int) async throws
    func focusMoshTerminal(project: String) async throws
    func pasteTerminalImage(data: Data, type: String) async throws -> String
}

protocol MoshSessionTransport: AnyObject {
    @discardableResult func send(_ bytes: Data) -> Bool
    @discardableResult func resize(cols: Int, rows: Int) -> Bool
    func stop()
}

extension MoshSession: MoshSessionTransport {}

@MainActor
@Observable
final class MoshTerminalController: TerminalTarget, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    enum ConnectionMethod: String, CaseIterable, Identifiable {
        case automatic, moshOnly, web
        var id: String { rawValue }
        var title: String {
            switch self {
            case .automatic: String(localized: "自動（優先 mosh）", bundle: AppLanguage.bundle)
            case .moshOnly: String(localized: "只用 mosh", bundle: AppLanguage.bundle)
            case .web: String(localized: "網頁", bundle: AppLanguage.bundle)
            }
        }
        var explanation: String {
            switch self {
            case .automatic: String(localized: "先試 mosh，5 秒連不上就改用網頁終端機。", bundle: AppLanguage.bundle)
            case .moshOnly: String(localized: "連不上時顯示錯誤，不改用網頁終端機。", bundle: AppLanguage.bundle)
            case .web: String(localized: "一律使用網頁終端機。", bundle: AppLanguage.bundle)
            }
        }
    }

    enum State: String { case idle, connecting, mosh, fallbackWeb, failed }
    typealias SessionFactory = (MoshConnection, Int, Int, @escaping (Data) -> Void, @escaping (MoshSession.State, String) -> Void) throws -> any MoshSessionTransport

    var connectionMethod: ConnectionMethod {
        didSet {
            defaults.set(connectionMethod.rawValue, forKey: "terminalConnectionMethod")
            if connectionMethod != oldValue { close() }
        }
    }
    private(set) var state = State.idle
    private(set) var failure: MoshFailure?
    private(set) var sessionState: MoshSession.State?
    private(set) var fontSize: Int
    private(set) var modifiers = (ctrl: 0, alt: 0)
    var isTyping = false
    var notice: String?
    private(set) var terminalTitle = ""
    private(set) var displayID = UUID()
    @ObservationIgnored var surface: MoshNativeTerminalView?
    @ObservationIgnored var onOutput: ((Data) -> Void)?
    @ObservationIgnored private var pendingOutput = Data()
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let makeSession: SessionFactory
    @ObservationIgnored private let sleep: (Duration) async throws -> Void
    @ObservationIgnored private var api: (any MoshAPIClient)?
    @ObservationIgnored private var session: (any MoshSessionTransport)?
    @ObservationIgnored private var port: Int?
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var deadlineTask: Task<Void, Never>?
    @ObservationIgnored private(set) var startTask: Task<Void, Never>?
    @ObservationIgnored private(set) var cleanupTask: Task<Void, Never>?
    @ObservationIgnored private(set) var focusTask: Task<Void, Never>?
    @ObservationIgnored private(set) var imageTask: Task<Void, Never>?
    @ObservationIgnored private var lastModTap: [String: TimeInterval] = [:]
    @ObservationIgnored private var project: String?
    @ObservationIgnored private var columns = 80
    @ObservationIgnored private var rows = 24

    init(defaults: UserDefaults = .standard,
         makeSession: @escaping SessionFactory = { connection, cols, rows, output, state in
             try connection.withKey { key in
                 try MoshSession(host: connection.host, port: String(connection.port), key: key,
                                 cols: cols, rows: rows, onOutput: output, onState: state)
             }
         },
         sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.defaults = defaults
        self.makeSession = makeSession
        self.sleep = sleep
        connectionMethod = ConnectionMethod(rawValue: defaults.string(forKey: "terminalConnectionMethod") ?? "") ?? .automatic
        fontSize = min(24, max(10, defaults.object(forKey: "steward.font") as? Int ?? 15))
    }

    nonisolated var description: String { "MoshTerminalController" }
    nonisolated var debugDescription: String { description }
    nonisolated var customMirror: Mirror { Mirror(self, children: [:]) }

    var statusLabel: String? {
        switch state {
        case .idle: nil
        case .connecting: String(localized: "mosh 連線中…", bundle: AppLanguage.bundle)
        case .mosh: "mosh"
        case .fallbackWeb: String(localized: "網頁（mosh 連不上）", bundle: AppLanguage.bundle)
        case .failed: String(localized: "mosh 已中斷", bundle: AppLanguage.bundle)
        }
    }

    func start(api: any MoshAPIClient, project: String? = nil) {
        guard connectionMethod != .web, state == .idle else { return }
        self.api = api
        self.project = project
        failure = nil
        state = .connecting
        sessionState = nil
        displayID = UUID()
        surface = nil
        pendingOutput.removeAll()
        let attempt = UUID()
        generation = attempt
        deadlineTask = Task { [weak self, sleep] in
            do { try await sleep(.seconds(5)) } catch { return }
            guard let self, self.generation == attempt, self.state == .connecting else { return }
            self.fail(.timeout)
        }
        startTask = Task { [weak self] in
            do {
                let connection = try await api.createMoshSession()
                guard let self, self.generation == attempt, self.state == .connecting else {
                    try? await api.closeMoshSession(port: connection.port)
                    return
                }
                self.port = connection.port
                self.sessionState = .running
                do {
                    self.session = try self.makeSession(connection, self.columns, self.rows,
                        { [weak self] bytes in
                            MainActor.assumeIsolated {
                                guard let self, self.generation == attempt else { return }
                                self.receive(bytes)
                            }
                        },
                        { [weak self] state, _ in
                            MainActor.assumeIsolated {
                                guard let self, self.generation == attempt else { return }
                                self.receive(state)
                            }
                        })
                    self.focus(project: self.project)
                } catch { self.fail(.start) }
            } catch {
                guard let self, self.generation == attempt else { return }
                self.fail(error as? MoshFailure ?? .network)
            }
        }
    }

    func retry() {
        guard let api else { return }
        let project = project
        close()
        start(api: api, project: project)
    }

    func becameActive() {
        guard connectionMethod != .web, let api else { return }
        if sessionState == .stopped || sessionState == .failed { retry() }
        else if state == .idle { start(api: api, project: project) }
    }

    func focus(project: String?) {
        self.project = project
        guard let project, let api, state == .mosh || state == .connecting else { return }
        focusTask?.cancel()
        focusTask = Task { try? await api.focusMoshTerminal(project: project) }
    }

    private func receive(_ bytes: Data) {
        guard !bytes.isEmpty else { return }
        if let surface { surface.feed(byteArray: Array(bytes)[...]) }
        else { pendingOutput.append(bytes) }
        onOutput?(bytes)
    }

    private func receive(_ value: MoshSession.State) {
        sessionState = value
        switch value {
        case .running: break
        case .connected:
            guard state == .connecting else { return }
            deadlineTask?.cancel()
            deadlineTask = nil
            state = .mosh
        case .failed, .stopped: fail(.disconnected)
        }
    }

    private func fail(_ reason: MoshFailure) {
        closeTransport()
        failure = reason
        state = connectionMethod == .automatic ? .fallbackWeb : .failed
    }

    func close() {
        closeTransport()
        failure = nil
        state = .idle
        sessionState = nil
        terminalTitle = ""
        notice = nil
        api = nil
        project = nil
    }

    private func closeTransport() {
        generation = UUID()
        deadlineTask?.cancel()
        deadlineTask = nil
        focusTask?.cancel()
        imageTask?.cancel()
        if let session { session.stop(); sessionState = .stopped }
        session = nil
        surface?.resignFirstResponder()
        surface = nil
        pendingOutput.removeAll()
        isTyping = false
        modifiers = (0, 0)
        if let port, let api {
            cleanupTask = Task { try? await api.closeMoshSession(port: port) }
        }
        port = nil
    }

    func attach(_ view: MoshNativeTerminalView) {
        surface = view
        if !pendingOutput.isEmpty {
            view.feed(byteArray: Array(pendingOutput)[...])
            pendingOutput.removeAll()
        }
    }

    func resize(cols: Int, rows: Int) {
        guard cols > 0, rows > 0 else { return }
        columns = min(500, cols)
        self.rows = min(500, rows)
        session?.resize(cols: columns, rows: self.rows)
    }

    func setFontSize(_ size: Int) {
        fontSize = min(24, max(10, size))
        defaults.set(fontSize, forKey: "steward.font")
    }

    func font(_ delta: Int) { setFontSize(fontSize + delta) }
    func keyboard() {
        guard let surface else { return }
        if surface.isFirstResponder { surface.keyboardArmedUntil = 0; surface.resignFirstResponder() }
        else {
            surface.keyboardArmedUntil = ProcessInfo.processInfo.systemUptime + 15
            notice = String(localized: "點一下終端機叫出鍵盤", bundle: AppLanguage.bundle)
        }
    }

    func mod(_ code: String) {
        guard code == "ctrl" || code == "alt" else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let old = code == "ctrl" ? modifiers.ctrl : modifiers.alt
        let next = old == 1 && now - (lastModTap[code] ?? 0) < 0.4 ? 2 : old > 0 ? 0 : 1
        if code == "ctrl" { modifiers.ctrl = next } else { modifiers.alt = next }
        lastModTap[code] = now
    }

    private func useModifiers() -> (ctrl: Bool, alt: Bool) {
        let value = (modifiers.ctrl > 0, modifiers.alt > 0)
        if modifiers.ctrl == 1 { modifiers.ctrl = 0 }
        if modifiers.alt == 1 { modifiers.alt = 0 }
        return value
    }

    private func control(_ text: String) -> String {
        guard let scalar = text.unicodeScalars.first else { return text }
        let code = scalar.value
        if text == " " || text == "@" { return "\u{0}" }
        if text == "?" { return "\u{7f}" }
        if (97...122).contains(code) { return String(UnicodeScalar(code - 96)!) }
        if (64...95).contains(code) { return String(UnicodeScalar(code - 64)!) }
        return text
    }

    func sendFromTerminal(_ data: Data) {
        if let text = String(data: data, encoding: .utf8) { type(text) }
        else { session?.send(data) }
    }

    func type(_ text: String) {
        guard text.unicodeScalars.count == 1, modifiers.ctrl > 0 || modifiers.alt > 0 else { send(text); return }
        let mods = useModifiers()
        send((mods.alt ? "\u{1b}" : "") + (mods.ctrl ? control(text) : text))
    }

    func key(_ code: String) {
        let mods = useModifiers()
        let number = 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0)
        let cursor = ["up": "A", "down": "B", "right": "C", "left": "D", "home": "H", "end": "F"]
        if let suffix = cursor[code] {
            let application = surface?.terminalInputStateSnapshot()?.applicationCursor ?? false
            send(number > 1 ? "\u{1b}[1;\(number)\(suffix)" : (application ? "\u{1b}O" : "\u{1b}[") + suffix)
        } else if code == "pgup" || code == "pgdn" {
            send("\u{1b}[\(code == "pgup" ? "5" : "6")\(number > 1 ? ";\(number)" : "")~")
        } else if code.hasPrefix("t:") {
            let text = String(code.dropFirst(2))
            send((mods.alt ? "\u{1b}" : "") + (mods.ctrl ? control(text) : text))
        } else if let text = ["esc": "\u{1b}", "tab": "\t", "stab": "\u{1b}[Z", "enter": "\r", "ctrlc": "\u{3}"][code] {
            send((mods.alt && code != "ctrlc" ? "\u{1b}" : "") + text)
        }
    }

    func herdr(_ code: String) { send("\u{2}" + code) }
    func closeTab() { send("\u{2}X") }
    private func send(_ text: String) { session?.send(Data(text.utf8)) }

    func paste(text: String) { paste(text, bracketed: surface?.terminalInputStateSnapshot()?.bracketedPasteMode ?? false) }
    private func paste(_ text: String, bracketed: Bool) {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\r").replacingOccurrences(of: "\n", with: "\r")
        let clean = bracketed ? normalized.replacingOccurrences(of: "\u{1b}", with: "") : normalized
        send(bracketed ? "\u{1b}[200~" + clean + "\u{1b}[201~" : clean)
    }

    func pasteImage(data: Data, type: String) {
        guard let api, state == .mosh else { return }
        let attempt = generation
        imageTask = Task { [weak self] in
            do {
                let path = try await api.pasteTerminalImage(data: data, type: type)
                guard let self, !Task.isCancelled, self.generation == attempt else { return }
                let quoted = path.contains(where: \.isWhitespace) ? "\"\(path)\"" : path
                self.paste(quoted + " ", bracketed: true)
                self.notice = String(localized: "已貼上圖片", bundle: AppLanguage.bundle)
            } catch {
                guard let self, !Task.isCancelled, self.generation == attempt else { return }
                self.notice = MoshFailure.image.localizedDescription
            }
        }
    }

    func copied(_ content: Data) {
        guard let text = String(data: content, encoding: .utf8) else { return }
        UIPasteboard.general.string = text
        notice = String(localized: "已複製 \(text.utf16.count) 字", bundle: AppLanguage.bundle)
        UIAccessibility.post(notification: .announcement, argument: notice)
    }

    func setTitle(_ title: String) { terminalTitle = title }
}
