import XCTest
import UIKit
@testable import Steward

@MainActor
final class TerminalInputTests: XCTestCase {
    private var view: TerminalTextView!
    private var coordinator: TerminalInput.Coordinator!
    private var texts: [String] = []
    private var keys: [String] = []

    override func setUp() {
        super.setUp()
        texts = []
        keys = []
        view = TerminalTextView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        coordinator = TerminalInput.Coordinator(onText: { self.texts.append($0) }, onKey: { self.keys.append($0) })
        coordinator.connect(view)
    }

    override func tearDown() {
        view = nil
        coordinator = nil
        super.tearDown()
    }

    func testInsertedTextIsSentAndCleared() {
        view.insertText("hello")
        XCTAssertEqual(texts, ["hello"])
        XCTAssertEqual(view.text, "")
        XCTAssertTrue(keys.isEmpty)
    }

    func testMarkedTextIsSentOnlyAfterTheCandidateIsUnmarked() {
        view.setMarkedText("ㄋㄧ", selectedRange: NSRange(location: 2, length: 0))
        XCTAssertNotNil(view.markedTextRange)
        coordinator.textViewDidChange(view)
        XCTAssertTrue(texts.isEmpty)

        view.setMarkedText("你", selectedRange: NSRange(location: 1, length: 0))
        coordinator.textViewDidChange(view)
        XCTAssertTrue(texts.isEmpty)
        view.unmarkText()
        XCTAssertEqual(texts, ["你"])
        XCTAssertEqual(view.text, "")
    }

    func testInsertingTheChosenCandidateCommitsOnlyThatCandidate() {
        view.setMarkedText("ㄋㄧ", selectedRange: NSRange(location: 2, length: 0))
        XCTAssertTrue(texts.isEmpty)
        view.insertText("你")
        XCTAssertEqual(texts, ["你"])
        XCTAssertEqual(view.text, "")
    }

    func testEmptyBackspaceSendsDelete() {
        view.deleteBackward()
        XCTAssertEqual(texts, ["\u{7f}"])
        XCTAssertTrue(keys.isEmpty)
    }

    func testBackspaceEditsMarkedTextWithoutSendingDelete() {
        let reference = UITextView(frame: view.frame)
        let selection = NSRange(location: 2, length: 0)
        reference.setMarkedText("ㄋㄧ", selectedRange: selection)
        view.setMarkedText("ㄋㄧ", selectedRange: selection)
        XCTAssertNotNil(view.markedTextRange)
        reference.deleteBackward()
        view.deleteBackward()
        XCTAssertTrue(texts.isEmpty)
        XCTAssertTrue(keys.isEmpty)
        XCTAssertEqual(view.text, reference.text)
        XCTAssertEqual(view.markedTextRange == nil, reference.markedTextRange == nil)
    }

    func testReturnSendsEnterWithoutInsertingANewline() {
        view.insertText("\n")
        XCTAssertEqual(keys, ["enter"])
        XCTAssertTrue(texts.isEmpty)
        XCTAssertEqual(view.text, "")
    }

    func testDelegateReturnSendsEnterAndRejectsTheNewline() {
        XCTAssertFalse(coordinator.textView(view, shouldChangeTextIn: NSRange(location: 0, length: 0), replacementText: "\n"))
        XCTAssertEqual(keys, ["enter"])
        XCTAssertTrue(texts.isEmpty)
        XCTAssertEqual(view.text, "")
    }

    func testHardwareCommandsSendTerminalKeys() throws {
        let expected = [
            UIKeyCommand.inputUpArrow: "up", UIKeyCommand.inputDownArrow: "down",
            UIKeyCommand.inputLeftArrow: "left", UIKeyCommand.inputRightArrow: "right",
            UIKeyCommand.inputEscape: "esc", "\t": "tab"
        ]
        let commands = try XCTUnwrap(view.keyCommands)
        XCTAssertEqual(Set(commands.compactMap(\.input)), Set(expected.keys))
        for command in commands {
            XCTAssertEqual(command.modifierFlags, [])
            XCTAssertTrue(command.wantsPriorityOverSystemBehavior)
            let key = try XCTUnwrap(expected[try XCTUnwrap(command.input)])
            view.perform(command.action, with: command)
            XCTAssertEqual(keys.last, key)
        }
        XCTAssertEqual(keys.count, 6)
        XCTAssertTrue(texts.isEmpty)
    }

    func testEditingCallbacksTrackFirstResponderChanges() {
        var editing: [Bool] = []
        coordinator.onEditingChange = { editing.append($0) }
        coordinator.textViewDidBeginEditing(view)
        coordinator.textViewDidEndEditing(view)
        XCTAssertEqual(editing, [true, false])
    }
}
