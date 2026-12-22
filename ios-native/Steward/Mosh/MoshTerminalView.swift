import SwiftUI
import SwiftTerm
import UIKit

struct MoshTerminalView: UIViewRepresentable {
    let controller: MoshTerminalController

    func makeUIView(context: Context) -> MoshNativeTerminalView {
        if let surface = controller.surface { return surface }
        let surface = MoshNativeTerminalView(controller: controller)
        controller.attach(surface)
        return surface
    }

    func updateUIView(_ view: MoshNativeTerminalView, context: Context) {
        let size = CGFloat(controller.fontSize)
        if view.font.pointSize != size { view.font = .monospacedSystemFont(ofSize: size, weight: .regular) }
    }

    static func dismantleUIView(_ view: MoshNativeTerminalView, coordinator: ()) {
        view.keyboardArmedUntil = 0
        view.resignFirstResponder()
    }
}

final class MoshNativeTerminalView: SwiftTerm.TerminalView {
    weak var controller: MoshTerminalController?
    private let eventDelegate: MoshTerminalDelegate
    private let keyboardTapDelegate = MoshKeyboardTapDelegate()
    var keyboardArmedUntil: TimeInterval = 0

    init(controller: MoshTerminalController) {
        self.controller = controller
        eventDelegate = MoshTerminalDelegate(controller: controller)
        super.init(frame: .zero, font: .monospacedSystemFont(ofSize: CGFloat(controller.fontSize), weight: .regular))
        terminalDelegate = eventDelegate
        nativeBackgroundColor = UIColor(red: 29 / 255, green: 32 / 255, blue: 33 / 255, alpha: 1)
        nativeForegroundColor = UIColor(red: 235 / 255, green: 219 / 255, blue: 178 / 255, alpha: 1)
        isOpaque = false
        caretColor = nativeForegroundColor
        keyboardAppearance = .dark
        inputAccessoryView = nil
        accessibilityIdentifier = "mosh-terminal"
        accessibilityLabel = String(localized: "mosh 終端機", bundle: AppLanguage.bundle)
        keyboardTapDelegate.view = self
        let keyboardTap = UITapGestureRecognizer(target: self, action: #selector(showArmedKeyboard))
        keyboardTap.delegate = keyboardTapDelegate
        keyboardTap.cancelsTouchesInView = false
        addGestureRecognizer(keyboardTap)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override var canBecomeFirstResponder: Bool {
        isFirstResponder || ProcessInfo.processInfo.systemUptime < keyboardArmedUntil
    }

    @objc private func showArmedKeyboard() {
        guard ProcessInfo.processInfo.systemUptime < keyboardArmedUntil else { return }
        becomeFirstResponder()
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        guard canBecomeFirstResponder else { return false }
        let changed = super.becomeFirstResponder()
        if changed {
            keyboardArmedUntil = 0
            controller?.isTyping = true
            controller?.notice = nil
        }
        return changed
    }

    @discardableResult
    override func resignFirstResponder() -> Bool {
        let changed = super.resignFirstResponder()
        if changed { controller?.isTyping = false }
        return changed
    }
}

@MainActor
private final class MoshKeyboardTapDelegate: NSObject, UIGestureRecognizerDelegate {
    weak var view: MoshNativeTerminalView?
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        ProcessInfo.processInfo.systemUptime < (view?.keyboardArmedUntil ?? 0)
    }
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }
}

@MainActor
private final class MoshTerminalDelegate: TerminalViewDelegate {
    weak var controller: MoshTerminalController?
    init(controller: MoshTerminalController) { self.controller = controller }
    func sizeChanged(source: SwiftTerm.TerminalView, newCols: Int, newRows: Int) { controller?.resize(cols: newCols, rows: newRows) }
    func send(source: SwiftTerm.TerminalView, data: ArraySlice<UInt8>) { controller?.sendFromTerminal(Data(data)) }
    func setTerminalTitle(source: SwiftTerm.TerminalView, title: String) { controller?.setTitle(title) }
    func hostCurrentDirectoryUpdate(source: SwiftTerm.TerminalView, directory: String?) {}
    func scrolled(source: SwiftTerm.TerminalView, position: Double) {}
    func rangeChanged(source: SwiftTerm.TerminalView, startY: Int, endY: Int) {}
    func clipboardCopy(source: SwiftTerm.TerminalView, content: Data) { controller?.copied(content) }
}

struct MoshTerminalPane: View {
    let controller: MoshTerminalController
    var body: some View {
        ZStack {
            SwiftUI.Color(red: 29 / 255, green: 32 / 255, blue: 33 / 255)
            if controller.state == .failed {
                ContentUnavailableView {
                    Label("mosh 已中斷", systemImage: "network.slash")
                } description: {
                    Text(controller.failure?.localizedDescription ?? "")
                } actions: {
                    Button("重試") { controller.retry() }
                        .accessibilityIdentifier("mosh-retry")
                }
                .foregroundStyle(.white)
            } else {
                MoshTerminalView(controller: controller)
                    .id(controller.displayID)
            }
        }
        .overlay(alignment: .bottom) {
            if let notice = controller.notice {
                Text(notice)
                    .font(.footnote)
                    .padding(10)
                    .foregroundStyle(.white)
                    .background(.black.opacity(0.85), in: Capsule())
                    .padding()
                    .onTapGesture { controller.notice = nil }
            }
        }
    }
}

struct MoshStatusCapsule: View {
    let controller: MoshTerminalController
    var body: some View {
        if let label = controller.statusLabel {
            Text(verbatim: label)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 9).padding(.vertical, 5)
                .foregroundStyle(.white)
                .background(.black.opacity(0.8), in: Capsule())
                .padding(8)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: label))
                .accessibilityIdentifier("mosh-status")
        }
    }
}
