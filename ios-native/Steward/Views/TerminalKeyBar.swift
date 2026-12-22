import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct TerminalKeyBar: View {
    @Environment(AppModel.self) private var model
    @State private var confirmClose = false

    var body: some View {
        HStack(spacing: 4) {
            TerminalKey(title: "⌨︎", label: String(localized: "叫出或收起鍵盤", bundle: AppLanguage.bundle), code: "kbd", modifier: model.terminalIsTyping ? 1 : 0) { // i18n-ok: 按鍵符號與代號
                model.terminalTarget.keyboard()
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    key("↑", "up", String(localized: "上", bundle: AppLanguage.bundle), repeatable: true) // i18n-ok: 按鍵符號與代號
                    key("↓", "down", String(localized: "下", bundle: AppLanguage.bundle), repeatable: true) // i18n-ok: 按鍵符號與代號
                    key("←", "left", String(localized: "左", bundle: AppLanguage.bundle), repeatable: true) // i18n-ok: 按鍵符號與代號
                    key("→", "right", String(localized: "右", bundle: AppLanguage.bundle), repeatable: true) // i18n-ok: 按鍵符號與代號
                    key("⏎", "enter", "Enter") // i18n-ok: 按鍵符號、名稱與代號
                    pasteButton
                    separator
                    key("Esc", "esc", "Esc") // i18n-ok: 按鍵名稱與代號
                    key("Tab", "tab", "Tab") // i18n-ok: 按鍵名稱與代號
                    TerminalKey(title: "Ctrl", label: String(localized: "Control(點一下只用在下一個鍵,點兩下鎖住)", bundle: AppLanguage.bundle), code: "ctrl", modifier: model.terminalModifiers.ctrl) { // i18n-ok: 按鍵名稱與代號
                        model.terminalTarget.mod("ctrl") // i18n-ok: 修飾鍵代號
                    }
                    TerminalKey(title: "Alt", label: String(localized: "Alt(點一下只用在下一個鍵,點兩下鎖住)", bundle: AppLanguage.bundle), code: "alt", modifier: model.terminalModifiers.alt) { // i18n-ok: 按鍵名稱與代號
                        model.terminalTarget.mod("alt") // i18n-ok: 修飾鍵代號
                    }
                    separator
                    herdrMenu
                    key("⇧Tab", "stab", "Shift Tab") // i18n-ok: 按鍵符號、名稱與代號
                    key("⌃C", "ctrlc", "Control C") // i18n-ok: 按鍵符號、名稱與代號
                    separator
                    key("~", "t:~", "~") // i18n-ok: 按鍵原文與代號
                    key("/", "t:/", "/") // i18n-ok: 按鍵原文與代號
                    key("|", "t:|", "|") // i18n-ok: 按鍵原文與代號
                    key("-", "t:-", "-") // i18n-ok: 按鍵原文與代號
                    key("_", "t:_", "_") // i18n-ok: 按鍵原文與代號
                    separator
                    key("Home", "home", "Home") // i18n-ok: 按鍵名稱與代號
                    key("End", "end", "End") // i18n-ok: 按鍵名稱與代號
                    key("PgUp", "pgup", "PgUp") // i18n-ok: 按鍵名稱與代號
                    key("PgDn", "pgdn", "PgDn") // i18n-ok: 按鍵名稱與代號
                }
                .padding(.trailing, 8)
            }
            .accessibilityIdentifier("termkey-scroll") // i18n-ok: 測試識別碼
        }
        .padding(.leading, 8)
        .frame(height: 48)
        .background(KeyColors.bar)
        .overlay(alignment: .top) { Color.white.opacity(0.08).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("終端機按鍵")
        .accessibilityIdentifier("term-keybar") // i18n-ok: 測試識別碼
        .confirmationDialog("關閉分頁", isPresented: $confirmClose, titleVisibility: .visible) {
            Button("關閉", role: .destructive) { feedback { model.terminalTarget.closeTab() } }
                .accessibilityIdentifier("termkey-confirm-close") // i18n-ok: 測試識別碼
            Button("取消", role: .cancel) { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
        } message: {
            Text("關掉 herdr 目前的分頁?裡面的 agent 和終端機會一起結束。")
        }
    }

    private func key(_ title: String, _ code: String, _ label: String, repeatable: Bool = false) -> some View {
        TerminalKey(title: title, label: label, code: code, repeatable: repeatable) { model.terminalTarget.key(code) }
    }

    private var separator: some View {
        Color.white.opacity(0.14).frame(width: 1, height: 22).accessibilityHidden(true)
    }

    private var pasteButton: some View {
        PasteButton(supportedContentTypes: [.plainText, .image]) { providers in
            Task { await paste(providers) }
        }
        .labelStyle(.titleOnly)
        .buttonBorderShape(.roundedRectangle(radius: 8))
        .tint(KeyColors.key)
        .foregroundStyle(KeyColors.text)
        .controlSize(.small)
        .frame(height: 34)
        .simultaneousGesture(TapGesture().onEnded { UIImpactFeedbackGenerator(style: .light).impactOccurred() })
        .accessibilityLabel("貼上剪貼簿")
        .accessibilityIdentifier("termkey-paste") // i18n-ok: 測試識別碼
    }

    private var herdrMenu: some View {
        Menu {
            Button("◀︎ 上一個分頁") { feedback { model.terminalTarget.herdr("p") } } // i18n-ok: herdr 按鍵代號
                .accessibilityIdentifier("termkey-herdr-p") // i18n-ok: 測試識別碼
            Button("下一個分頁 ▶︎") { feedback { model.terminalTarget.herdr("n") } } // i18n-ok: herdr 按鍵代號
                .accessibilityIdentifier("termkey-herdr-n") // i18n-ok: 測試識別碼
            Button("切換 space…") { feedback { model.terminalTarget.herdr("w") } } // i18n-ok: herdr 按鍵代號
                .accessibilityIdentifier("termkey-herdr-w") // i18n-ok: 測試識別碼
            Button("跳到…") { feedback { model.terminalTarget.herdr("g") } } // i18n-ok: herdr 按鍵代號
                .accessibilityIdentifier("termkey-herdr-g") // i18n-ok: 測試識別碼
            Button("放大/還原窗格") { feedback { model.terminalTarget.herdr("z") } } // i18n-ok: herdr 按鍵代號
                .accessibilityIdentifier("termkey-herdr-z") // i18n-ok: 測試識別碼
            Button("新分頁") { feedback { model.terminalTarget.herdr("c") } } // i18n-ok: herdr 按鍵代號
                .accessibilityIdentifier("termkey-herdr-c") // i18n-ok: 測試識別碼
            Button("關閉分頁", role: .destructive) { feedback { confirmClose = true } }
                .accessibilityIdentifier("termkey-herdr-close") // i18n-ok: 測試識別碼
            Divider()
            Button("字體縮小") { feedback { model.terminalTarget.font(-1) } }
                .accessibilityIdentifier("termkey-font-down") // i18n-ok: 測試識別碼
            Button("字體放大") { feedback { model.terminalTarget.font(1) } }
                .accessibilityIdentifier("termkey-font-up") // i18n-ok: 測試識別碼
        } label: {
            Text(verbatim: "herdr ▴") // i18n-ok: herdr 名稱與展開符號
        }
        .buttonStyle(TerminalKeyStyle())
        .simultaneousGesture(TapGesture().onEnded { UIImpactFeedbackGenerator(style: .light).impactOccurred() })
        .accessibilityLabel("herdr 快捷鍵")
        .accessibilityIdentifier("termkey-herdr") // i18n-ok: 測試識別碼
    }

    private func feedback(_ action: () -> Void) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        action()
    }

    @MainActor
    private func paste(_ providers: [NSItemProvider]) async {
        for provider in providers where provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
            if let data = try? await load(provider, type: UTType.plainText.identifier), let text = String(data: data, encoding: .utf8) {
                model.terminalTarget.paste(text: text)
                return
            }
        }
        for provider in providers {
            guard let type = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true }),
                  let data = try? await load(provider, type: type), let image = UIImage(data: data), let png = image.pngData() else { continue }
            model.terminalTarget.pasteImage(data: png, type: UTType.png.preferredMIMEType!)
        }
    }

    private func load(_ provider: NSItemProvider, type: String) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            provider.loadDataRepresentation(forTypeIdentifier: type) { data, error in
                if let data { continuation.resume(returning: data) }
                else { continuation.resume(throwing: error ?? CocoaError(.fileReadUnknown)) }
            }
        }
    }
}

private enum KeyColors {
    static let bar = Color(red: 40 / 255, green: 40 / 255, blue: 40 / 255)
    static let key = Color(red: 80 / 255, green: 73 / 255, blue: 69 / 255)
    static let text = Color(red: 251 / 255, green: 241 / 255, blue: 199 / 255)
    static let pressed = Color(red: 124 / 255, green: 111 / 255, blue: 100 / 255)
    static let active = Color(red: 215 / 255, green: 153 / 255, blue: 33 / 255)
    static let dark = Color(red: 29 / 255, green: 32 / 255, blue: 33 / 255)
}

private struct TerminalKeyStyle: ButtonStyle {
    var modifier = 0
    var pressing: ((Bool) -> Void)?

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 15, weight: .medium))
            .padding(.horizontal, 11)
            .frame(minWidth: 42, minHeight: 34)
            .foregroundStyle(modifier > 0 ? KeyColors.dark : KeyColors.text)
            .background(configuration.isPressed ? KeyColors.pressed : modifier > 0 ? KeyColors.active : KeyColors.key, in: RoundedRectangle(cornerRadius: 8))
            .overlay(alignment: .bottom) {
                if modifier == 2 { KeyColors.dark.frame(height: 2).padding(.horizontal, 8).padding(.bottom, 2) }
            }
            .padding(.vertical, 7)
            .contentShape(Rectangle())
            .onChange(of: configuration.isPressed) { _, value in pressing?(value) }
    }
}

private struct TerminalKey: View {
    @Environment(\.scenePhase) private var scenePhase
    let title: String
    let label: String
    let code: String
    var modifier = 0
    var repeatable = false
    let action: () -> Void
    @State private var repeatTask: Task<Void, Never>?
    @State private var repeated = false

    var body: some View {
        Button {
            if !repeated { activate() }
        } label: {
            if code == "kbd" { Image(systemName: "keyboard") } else { Text(verbatim: title) } // i18n-ok: 按鍵代號
        }
        .buttonStyle(TerminalKeyStyle(modifier: modifier, pressing: pressed))
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityIdentifier("termkey-\(code)") // i18n-ok: 按鍵測試識別碼
        .accessibilityValue(accessibilityValue)
        .accessibilityAction { activate() }
        .onDisappear { repeatTask?.cancel() }
        .onChange(of: scenePhase) { _, phase in if phase != .active { repeatTask?.cancel() } }
    }

    private var accessibilityValue: String {
        if code == "kbd" { return modifier > 0 ? String(localized: "輸入中", bundle: AppLanguage.bundle) : "" } // i18n-ok: 按鍵代號
        return modifier == 2 ? String(localized: "鎖住", bundle: AppLanguage.bundle) : modifier == 1 ? String(localized: "用一次", bundle: AppLanguage.bundle) : ""
    }

    private func activate() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        action()
    }

    private func pressed(_ down: Bool) {
        repeatTask?.cancel()
        guard down else { return }
        repeated = false
        guard repeatable else { return }
        repeatTask = Task { @MainActor in
            do {
                try await Task.sleep(for: .milliseconds(380))
                repeated = true
                activate()
                let feedback = UISelectionFeedbackGenerator()
                while !Task.isCancelled {
                    try await Task.sleep(for: .milliseconds(70))
                    feedback.selectionChanged()
                    action()
                }
            } catch {}
        }
    }
}
