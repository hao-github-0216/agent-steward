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

final class MoshNativeTerminalView: SwiftTerm.TerminalView, UIEditMenuInteractionDelegate {
    weak var controller: MoshTerminalController?
    private let eventDelegate: MoshTerminalDelegate
    private let keyboardTapDelegate = MoshKeyboardTapDelegate()
    private let selectionTapDelegate = MoshSelectionTapDelegate()
    private var selectionPress: UILongPressGestureRecognizer?
    private lazy var selectionMenu = UIEditMenuInteraction(delegate: self)
    private var selectionAnchor: SelectionCell?
    private var selectionMenuRect = CGRect.zero
    var keyboardArmedUntil: TimeInterval = 0
    #if DEBUG
    private(set) var lastSelectionCopy: String?
    #endif

    private struct SelectionCell {
        let position: Position
        let width: Int
    }

    var selectionCellSize: CGSize {
        let columns = terminalDimensions.cols
        return CGSize(width: columns > 0 ? contentSize.width / CGFloat(columns) : 0,
                      height: caretFrame.height)
    }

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

        for gesture in gestureRecognizers ?? [] where gesture is UILongPressGestureRecognizer {
            gesture.isEnabled = false
        }
        let press = UILongPressGestureRecognizer(target: self, action: #selector(selectByLongPress(_:)))
        press.minimumPressDuration = 0.5
        press.allowableMovement = 10
        press.numberOfTouchesRequired = 1
        selectionPress = press
        addGestureRecognizer(press)
        panGestureRecognizer.require(toFail: press)
        for gesture in gestureRecognizers ?? [] where gesture is UIPanGestureRecognizer {
            gesture.require(toFail: press)
        }
        selectionTapDelegate.view = self
        let clearTap = UITapGestureRecognizer(target: self, action: #selector(dismissMoshSelection))
        clearTap.delegate = selectionTapDelegate
        clearTap.cancelsTouchesInView = false
        addGestureRecognizer(clearTap)
        addInteraction(selectionMenu)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func addGestureRecognizer(_ gestureRecognizer: UIGestureRecognizer) {
        // 滑鼠追蹤模式切換時，新增的 pan 也要等長按失敗後才接手。
        if let selectionPress, gestureRecognizer is UIPanGestureRecognizer {
            gestureRecognizer.require(toFail: selectionPress)
        }
        super.addGestureRecognizer(gestureRecognizer)
    }

    private func selectionCell(at point: CGPoint) -> SelectionCell? {
        let cell = selectionCellSize
        let dimensions = terminalDimensions
        guard cell.width > 0, cell.height > 0, dimensions.cols > 0, contentSize.height > 0 else { return nil }
        // UIScrollView 的觸控座標已包含 contentOffset，這裡直接換成 buffer 列。
        let x = min(max(point.x, 0), max(0, contentSize.width - 1))
        let y = min(max(point.y, bounds.minY, 0), min(bounds.maxY, contentSize.height) - 1)
        let row = max(0, Int(y / cell.height))
        var column = min(dimensions.cols - 1, Int(x / cell.width))
        let snapshot = terminalStateSnapshot()
        let widths = snapshot.visibleRows.first { $0.row + snapshot.viewportRow == row }?.cellWidths
        if let widths {
            while column > 0, column < widths.count, widths[column] == 0 { column -= 1 }
        }
        let width = widths.flatMap { column < $0.count ? max(1, $0[column]) : nil } ?? 1
        return SelectionCell(position: Position(col: column, row: row), width: width)
    }

    private func updateSelection(at point: CGPoint) {
        guard let anchor = selectionAnchor, let current = selectionCell(at: point) else { return }
        let forward = Position.compare(anchor.position, current.position) != .after
        let first = forward ? anchor : current
        let last = forward ? current : anchor
        let end = Position(col: min(terminalDimensions.cols - 1, last.position.col + last.width), row: last.position.row)
        setSelectionRange(start: first.position, end: end)
        let cell = selectionCellSize
        let multiline = first.position.row != last.position.row
        selectionMenuRect = CGRect(
            x: multiline ? 0 : CGFloat(first.position.col) * cell.width,
            y: CGFloat(first.position.row) * cell.height,
            width: multiline ? contentSize.width : CGFloat(last.position.col + last.width - first.position.col) * cell.width,
            height: CGFloat(last.position.row - first.position.row + 1) * cell.height
        ).intersection(bounds)
    }

    @objc private func selectByLongPress(_ gesture: UILongPressGestureRecognizer) {
        let point = gesture.location(in: self)
        switch gesture.state {
        case .began:
            selectionMenu.dismissMenu()
            selectionAnchor = selectionCell(at: point)
            guard selectionAnchor != nil else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            updateSelection(at: point)
        case .changed:
            updateSelection(at: point)
        case .ended:
            guard selectionAnchor != nil else { return }
            updateSelection(at: point)
            selectionAnchor = nil
            guard let text = getSelection(), !text.isEmpty else { return }
            selectionMenu.presentEditMenu(with: UIEditMenuConfiguration(
                identifier: nil, sourcePoint: CGPoint(x: selectionMenuRect.midX, y: selectionMenuRect.midY)))
        case .cancelled:
            dismissMoshSelection()
        default:
            break
        }
    }

    @objc private func dismissMoshSelection() {
        selectionMenu.dismissMenu()
        selectionAnchor = nil
        selectNone()
    }

    override func copy(_ sender: Any?) {
        guard let text = getSelection(), !text.isEmpty else { return }
        controller?.copied(Data(text.utf8))
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "moshSelectionTesting") {
            lastSelectionCopy = UIPasteboard.general.string
        }
        #endif
        dismissMoshSelection()
    }

    func editMenuInteraction(_ interaction: UIEditMenuInteraction, targetRectFor configuration: UIEditMenuConfiguration) -> CGRect {
        selectionMenuRect
    }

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
private final class MoshSelectionTapDelegate: NSObject, UIGestureRecognizerDelegate {
    weak var view: MoshNativeTerminalView?
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        view?.selectionActive == true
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
        .overlay(alignment: .topLeading) {
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "moshSelectionTesting") {
                MoshSelectionTestProbe(controller: controller)
                    .frame(width: 1, height: 1)
                    .allowsHitTesting(false)
            }
            #endif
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

#if DEBUG
private struct MoshSelectionTestProbe: UIViewRepresentable {
    let controller: MoshTerminalController

    func makeUIView(context: Context) -> MoshSelectionAccessibilityView {
        let view = MoshSelectionAccessibilityView()
        view.controller = controller
        view.isAccessibilityElement = true
        view.accessibilityIdentifier = "mosh-selection-state"
        view.accessibilityLabel = "mosh-selection-state"
        return view
    }

    func updateUIView(_ view: MoshSelectionAccessibilityView, context: Context) {
        view.controller = controller
    }
}

private final class MoshSelectionAccessibilityView: UIView {
    weak var controller: MoshTerminalController?

    override var accessibilityValue: String? {
        get {
            guard let surface = controller?.surface else { return "{}" }
            let snapshot = surface.terminalStateSnapshot()
            let state: [String: Any] = [
                "connection": controller?.state.rawValue ?? "",
                "cellWidth": surface.selectionCellSize.width,
                "cellHeight": surface.selectionCellSize.height,
                "offsetY": surface.contentOffset.y,
                "selectionActive": surface.selectionActive,
                "selection": surface.getSelection() ?? "",
                "lastCopy": surface.lastSelectionCopy ?? "",
                "mouseTracking": surface.terminalInputStateSnapshot().map { $0.mouseMode != .off } ?? false,
                "rows": snapshot.visibleRows.map { ["row": $0.row + snapshot.viewportRow, "text": $0.text] }
            ]
            guard let data = try? JSONSerialization.data(withJSONObject: state) else { return "{}" }
            return String(data: data, encoding: .utf8)
        }
        set {}
    }
}
#endif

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
