import SwiftUI
import UIKit

struct TerminalInput: UIViewRepresentable {
    @Binding var isTyping: Bool
    var onText: (String) -> Void
    var onKey: (String) -> Void

    init(isTyping: Binding<Bool>, target: any TerminalTarget) {
        _isTyping = isTyping
        onText = target.type
        onKey = target.key
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onText: onText, onKey: onKey, onEditingChange: { isTyping = $0 })
    }

    func makeUIView(context: Context) -> TerminalTextView {
        let view = TerminalTextView(frame: .zero)
        context.coordinator.connect(view)
        return view
    }

    func updateUIView(_ view: TerminalTextView, context: Context) {
        context.coordinator.onText = onText
        context.coordinator.onKey = onKey
        context.coordinator.onEditingChange = { isTyping = $0 }
        if isTyping && !view.isFirstResponder {
            view.becomeFirstResponder()
        } else if !isTyping && view.isFirstResponder {
            view.resignFirstResponder()
        }
    }

    static func dismantleUIView(_ view: TerminalTextView, coordinator: Coordinator) {
        view.resignFirstResponder()
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var onText: (String) -> Void
        var onKey: (String) -> Void
        var onEditingChange: (Bool) -> Void

        init(onText: @escaping (String) -> Void, onKey: @escaping (String) -> Void, onEditingChange: @escaping (Bool) -> Void = { _ in }) {
            self.onText = onText
            self.onKey = onKey
            self.onEditingChange = onEditingChange
        }

        func connect(_ view: TerminalTextView) {
            view.delegate = self
            view.onText = { [weak self] in self?.onText($0) }
            view.onKey = { [weak self] in self?.onKey($0) }
        }

        func textViewDidChange(_ textView: UITextView) {
            guard textView.markedTextRange == nil, let text = textView.text, !text.isEmpty else { return }
            onText(text)
            textView.text = ""
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard text == "\n" else { return true }
            onKey("enter") // i18n-ok: 終端機按鍵代號
            return false
        }

        func textViewDidBeginEditing(_ textView: UITextView) { onEditingChange(true) }
        func textViewDidEndEditing(_ textView: UITextView) { onEditingChange(false) }
    }
}

final class TerminalTextView: UITextView {
    var onText: (String) -> Void = { _ in }
    var onKey: (String) -> Void = { _ in }

    override init(frame: CGRect, textContainer: NSTextContainer? = nil) {
        super.init(frame: frame, textContainer: textContainer)
        configure()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        configure()
    }

    private func configure() {
        autocorrectionType = .no
        autocapitalizationType = .none
        spellCheckingType = .no
        smartQuotesType = .no
        smartDashesType = .no
        smartInsertDeleteType = .no
        inlinePredictionType = .no
        textContentType = nil
        keyboardAppearance = .dark
        backgroundColor = .clear
        textColor = .clear
        tintColor = .clear
        alpha = 0.02
        isAccessibilityElement = false
        isScrollEnabled = false
        textContainerInset = .zero
        textContainer.lineFragmentPadding = 0
    }

    override func insertText(_ text: String) {
        if text == "\n" {
            onKey("enter") // i18n-ok: 終端機按鍵代號
            return
        }
        super.insertText(text)
    }

    override func deleteBackward() {
        if markedTextRange == nil && text.isEmpty {
            onText("\u{7f}")
            return
        }
        super.deleteBackward()
    }

    override func unmarkText() {
        super.unmarkText()
        delegate?.textViewDidChange?(self)
    }

    override var keyCommands: [UIKeyCommand]? {
        Self.terminalKeys.keys.map { input in
            let command = UIKeyCommand(input: input, modifierFlags: [], action: #selector(terminalKey(_:)))
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    private static let terminalKeys = [
        UIKeyCommand.inputUpArrow: "up", UIKeyCommand.inputDownArrow: "down", // i18n-ok: 終端機按鍵代號
        UIKeyCommand.inputLeftArrow: "left", UIKeyCommand.inputRightArrow: "right", // i18n-ok: 終端機按鍵代號
        UIKeyCommand.inputEscape: "esc", "\t": "tab" // i18n-ok: 終端機按鍵代號
    ]

    @objc private func terminalKey(_ command: UIKeyCommand) {
        guard let input = command.input, let key = Self.terminalKeys[input] else { return }
        onKey(key)
    }
}
