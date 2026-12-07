import XCTest
@testable import Steward

final class ChatRecoveryTests: XCTestCase {
    private let deadline = Date(timeIntervalSince1970: 1_000)
    private var beforeDeadline: Date { deadline.addingTimeInterval(-1) }

    private func entry(_ id: String, _ role: String) -> ChatEntry {
        ChatEntry(id: id, role: role, text: id)
    }

    func testNewQuestionFollowedByNewBotIsAnswered() {
        let wait = ReplyWait(known: [], expectsQuestion: true, deadline: deadline)
        let items = [entry("question", "me"), entry("answer", "bot")]
        XCTAssertEqual(wait.check(items, now: beforeDeadline), .answered)
        XCTAssertEqual(wait.answer(in: items)?.id, "answer")
    }

    func testMissingQuestionIsMissing() {
        let wait = ReplyWait(known: ["old-question", "old-answer"], expectsQuestion: true, deadline: deadline)
        XCTAssertEqual(wait.check([entry("old-question", "me"), entry("old-answer", "bot")], now: beforeDeadline), .missing)
        XCTAssertEqual(wait.check([entry("unrelated-answer", "bot")], now: beforeDeadline), .missing)
    }

    func testRecordedQuestionWithoutAnswerIsWaiting() {
        let wait = ReplyWait(known: [], expectsQuestion: true, deadline: deadline)
        XCTAssertEqual(wait.check([entry("question", "me")], now: beforeDeadline), .waiting)
    }

    func testKnownBotDoesNotCountAsAnswer() {
        let wait = ReplyWait(known: ["old-answer"], expectsQuestion: true, deadline: deadline)
        let items = [entry("question", "me"), entry("old-answer", "bot")]
        XCTAssertEqual(wait.check(items, now: beforeDeadline), .waiting)
        XCTAssertNil(wait.answer(in: items))
    }

    func testBotBeforeNewQuestionDoesNotCountAsAnswer() {
        let wait = ReplyWait(known: [], expectsQuestion: true, deadline: deadline)
        XCTAssertEqual(wait.check([entry("answer", "bot"), entry("question", "me")], now: beforeDeadline), .waiting)
    }

    func testRetryAcceptsNewBotWithoutNewQuestion() {
        let wait = ReplyWait(known: ["old-answer"], expectsQuestion: false, deadline: deadline)
        XCTAssertEqual(wait.check([entry("old-answer", "bot")], now: beforeDeadline), .waiting)
        let items = [entry("old-answer", "bot"), entry("new-answer", "bot")]
        XCTAssertEqual(wait.check(items, now: beforeDeadline), .answered)
        XCTAssertEqual(wait.answer(in: items)?.id, "new-answer")
    }

    func testDeadlineIsInclusiveAndTakesPriorityOverMissing() {
        let wait = ReplyWait(known: [], expectsQuestion: true, deadline: deadline)
        XCTAssertEqual(wait.check([], now: deadline), .timedOut)
        XCTAssertEqual(wait.check([entry("question", "me")], now: deadline), .timedOut)
        XCTAssertEqual(wait.check([], now: deadline.addingTimeInterval(1)), .timedOut)
    }

    func testAnswerTakesPriorityOverTimeout() {
        let wait = ReplyWait(known: [], expectsQuestion: true, deadline: deadline)
        let items = [entry("question", "me"), entry("answer", "bot")]
        XCTAssertEqual(wait.check(items, now: deadline), .answered)
        XCTAssertEqual(wait.check(items, now: deadline.addingTimeInterval(1)), .answered)
    }

    func testErrorBotStillCompletesWait() {
        let wait = ReplyWait(known: [], expectsQuestion: true, deadline: deadline)
        var bot = entry("answer", "bot")
        bot.error = true
        let items = [entry("question", "me"), bot]
        XCTAssertEqual(wait.check(items, now: beforeDeadline), .answered)
        XCTAssertEqual(wait.answer(in: items)?.error, true)
    }
}
