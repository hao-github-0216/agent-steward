import XCTest
import UIKit
@testable import Steward

@MainActor
final class MoshTerminalControllerTests: XCTestCase {
    private var defaults: UserDefaults!
    private var suite: String!
    private var api: FakeMoshAPI!
    private var transport: FakeMoshSession!
    private var clock: MoshTestClock!
    private var controller: MoshTerminalController!

    override func setUp() {
        super.setUp()
        suite = "MoshP2Tests." + UUID().uuidString
        defaults = UserDefaults(suiteName: suite)!
        api = FakeMoshAPI()
        transport = FakeMoshSession()
        clock = MoshTestClock()
        controller = MoshTerminalController(defaults: defaults, makeSession: { [unowned self] _, _, _, output, state in
            self.transport.output = output
            self.transport.state = state
            return self.transport
        }, sleep: { [clock = clock!] in try await clock.sleep($0) })
    }

    override func tearDown() {
        controller.close()
        defaults.removePersistentDomain(forName: suite)
        controller = nil
        super.tearDown()
    }

    private func start() async {
        controller.start(api: api, project: "project-a")
        await controller.startTask?.value
    }

    func testAutomatic501FallsBackToWeb() async {
        api.error = .missing
        await start()
        XCTAssertEqual(controller.state, .fallbackWeb)
        XCTAssertEqual(controller.failure, .missing)
        XCTAssertEqual(api.creates, 1)
        XCTAssertTrue(api.closed.isEmpty)
    }

    func testOtherAPIFailuresAlsoFallBackWithoutShowingRawErrors() async {
        for error in [MoshFailure.unsupported, .noTailnet, .network] {
            controller.close()
            api.error = error
            await start()
            XCTAssertEqual(controller.state, .fallbackWeb)
            XCTAssertEqual(controller.failure, error)
        }
    }

    func testFiveSecondsWithoutConnectedClosesEvenWhenLocalOutputArrives() async {
        await start()
        XCTAssertEqual(controller.state, .connecting)
        transport.output(Data("\u{1b}[2JLocal mosh initialization".utf8))
        transport.state(.running, "started")
        XCTAssertEqual(controller.state, .connecting)
        await clock.waitUntilSleeping()
        XCTAssertEqual(clock.duration, .seconds(5))
        clock.fire()
        await eventually { self.controller.state == .fallbackWeb }
        await controller.cleanupTask?.value
        XCTAssertEqual(controller.failure, .timeout)
        XCTAssertEqual(transport.stops, 1)
        XCTAssertEqual(api.closed, [60123])
    }

    func testMoshOnlyTimeoutFailsWithoutFallback() async {
        controller.connectionMethod = .moshOnly
        await start()
        await clock.waitUntilSleeping()
        clock.fire()
        await eventually { self.controller.state == .failed }
        await controller.cleanupTask?.value
        XCTAssertEqual(controller.failure, .timeout)
        XCTAssertEqual(api.closed, [60123])
    }

    func testMoshOnlyAPIErrorFails() async {
        controller.connectionMethod = .moshOnly
        api.error = .missing
        await start()
        XCTAssertEqual(controller.state, .failed)
        XCTAssertEqual(controller.failure, .missing)
    }

    func testWebModeNeverCallsAPI() async {
        controller.connectionMethod = .web
        await start()
        XCTAssertEqual(api.creates, 0)
        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(defaults.string(forKey: "terminalConnectionMethod"), "web")
    }

    func testConnectedCancelsDeadlineAndForegroundKeepsRunningSession() async {
        await start()
        controller.becameActive()
        XCTAssertEqual(api.creates, 1)
        transport.state(.connected, "connected")
        XCTAssertEqual(controller.state, .mosh)
        clock.fire()
        await Task.yield()
        XCTAssertEqual(controller.state, .mosh)
        controller.becameActive()
        await Task.yield()
        XCTAssertEqual(api.creates, 1)
        XCTAssertEqual(transport.stops, 0)
    }

    func testForegroundReopensOnlyStoppedOrFailedSessions() async {
        await start()
        transport.state(.connected, "connected")
        transport.state(.stopped, "stopped")
        XCTAssertEqual(controller.state, .fallbackWeb)
        controller.becameActive()
        await controller.startTask?.value
        XCTAssertEqual(api.creates, 2)
        XCTAssertEqual(controller.state, .connecting)
    }

    func testSwitchToWebStopsAndClosesSession() async {
        await start()
        transport.state(.connected, "connected")
        controller.connectionMethod = .web
        await controller.cleanupTask?.value
        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(transport.stops, 1)
        XCTAssertEqual(api.closed, [60123])
    }

    func testClosingForLogoutDoesNotResumeTheOldServer() async {
        await start()
        transport.state(.connected, "connected")
        controller.close()
        await controller.cleanupTask?.value
        controller.becameActive()
        await Task.yield()
        XCTAssertEqual(api.creates, 1)
        XCTAssertEqual(api.closed, [60123])
        XCTAssertEqual(controller.state, .idle)
    }

    func testLateAPIResponseIsClosedAfterTimeout() async {
        api.waitForResponse = true
        controller.start(api: api)
        await eventually { self.api.creates == 1 }
        await clock.waitUntilSleeping()
        clock.fire()
        await eventually { self.controller.state == .fallbackWeb }
        api.finishResponse()
        await controller.startTask?.value
        XCTAssertEqual(api.closed, [60123])
        XCTAssertEqual(controller.state, .fallbackWeb)
        XCTAssertNil(transport.output)
    }

    func testProjectFocusAndResizeReachCurrentSession() async {
        await start()
        await controller.focusTask?.value
        XCTAssertEqual(api.focused, ["project-a"])
        controller.focus(project: "project-b")
        await controller.focusTask?.value
        XCTAssertEqual(api.focused, ["project-a", "project-b"])
        controller.resize(cols: 101, rows: 37)
        XCTAssertEqual(transport.sizes.last?.0, 101)
        XCTAssertEqual(transport.sizes.last?.1, 37)
    }

    func testKeyBytesMatchWebTerminalAndModifiers() async {
        await start()
        let cases = [
            ("up", "\u{1b}[A"), ("down", "\u{1b}[B"), ("right", "\u{1b}[C"), ("left", "\u{1b}[D"),
            ("home", "\u{1b}[H"), ("end", "\u{1b}[F"), ("pgup", "\u{1b}[5~"), ("pgdn", "\u{1b}[6~"),
            ("esc", "\u{1b}"), ("tab", "\t"), ("stab", "\u{1b}[Z"), ("enter", "\r"), ("ctrlc", "\u{3}"), ("t:/", "/")
        ]
        for (code, expected) in cases {
            controller.key(code)
            XCTAssertEqual(transport.sent.last, Data(expected.utf8), code)
        }
        controller.mod("ctrl")
        controller.key("up")
        XCTAssertEqual(transport.sent.last, Data("\u{1b}[1;5A".utf8))
        XCTAssertEqual(controller.modifiers.ctrl, 0)
        controller.mod("alt")
        controller.key("pgdn")
        XCTAssertEqual(transport.sent.last, Data("\u{1b}[6;3~".utf8))
        controller.mod("ctrl")
        controller.type("c")
        XCTAssertEqual(transport.sent.last, Data([3]))
        controller.mod("alt")
        controller.mod("alt")
        XCTAssertEqual(controller.modifiers.alt, 2)
        controller.type("a")
        XCTAssertEqual(transport.sent.last, Data("\u{1b}a".utf8))
        XCTAssertEqual(controller.modifiers.alt, 2)
        controller.herdr("n")
        XCTAssertEqual(transport.sent.last, Data([2, 110]))
        controller.closeTab()
        XCTAssertEqual(transport.sent.last, Data([2, 88]))
    }

    func testFontClipboardAndBracketedImagePaste() async {
        await start()
        transport.state(.connected, "connected")
        XCTAssertEqual(controller.fontSize, 15)
        controller.font(1)
        XCTAssertEqual(controller.fontSize, 16)
        XCTAssertEqual(defaults.integer(forKey: "steward.font"), 16)
        controller.copied(Data("你好".utf8))
        XCTAssertEqual(UIPasteboard.general.string, "你好")
        XCTAssertTrue(controller.notice?.contains("2") == true)
        controller.pasteImage(data: Data([1, 2]), type: "image/png")
        await controller.imageTask?.value
        XCTAssertEqual(api.images, 1)
        XCTAssertEqual(transport.sent.last, Data("\u{1b}[200~\"/tmp/test image.png\" \u{1b}[201~".utf8))
    }

    func testApplicationCursorPasteAndKeyboardArmingUseSwiftTermState() async {
        await start()
        let surface = MoshNativeTerminalView(controller: controller)
        controller.attach(surface)
        surface.feed(text: "\u{1b}[?1h\u{1b}[?2004h")
        await eventually { surface.terminalInputStateSnapshot()?.applicationCursor == true }
        controller.key("up")
        XCTAssertEqual(transport.sent.last, Data("\u{1b}OA".utf8))
        controller.paste(text: "line1\nline2")
        XCTAssertEqual(transport.sent.last, Data("\u{1b}[200~line1\rline2\u{1b}[201~".utf8))
        XCTAssertFalse(surface.canBecomeFirstResponder)
        controller.keyboard()
        XCTAssertTrue(surface.canBecomeFirstResponder)
        XCTAssertFalse(surface.isFirstResponder)
        XCTAssertFalse(controller.isTyping)
    }

    func testKeyNeverAppearsInDescriptionsDefaultsOrErrors() async {
        await start()
        let secret = FakeMoshAPI.secret
        let connection = api.connection
        var dumpText = ""
        dump(connection, to: &dumpText)
        dump(controller, to: &dumpText)
        transport.state(.failed, "failure containing " + secret)
        for text in [String(describing: connection), String(reflecting: connection), String(describing: controller),
                     String(reflecting: controller), dumpText, controller.failure?.localizedDescription ?? "",
                     controller.statusLabel ?? "", controller.notice ?? "", String(describing: defaults.dictionaryRepresentation())] {
            XCTAssertFalse(text.contains(secret), "A public string must not reveal the session key")
        }
    }

    private func eventually(_ check: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<200 {
            if check() { return }
            await Task.yield()
        }
        XCTFail("Expected asynchronous state was not reached", file: file, line: line)
    }
}

@MainActor
private final class FakeMoshSession: MoshSessionTransport {
    var output: ((Data) -> Void)!
    var state: ((MoshSession.State, String) -> Void)!
    var sent: [Data] = []
    var sizes: [(Int, Int)] = []
    var stops = 0
    func send(_ bytes: Data) -> Bool { sent.append(bytes); return true }
    func resize(cols: Int, rows: Int) -> Bool { sizes.append((cols, rows)); return true }
    func stop() { stops += 1 }
}

@MainActor
private final class FakeMoshAPI: MoshAPIClient {
    static let secret = "P2SECRETTESTONLYCANARYA"
    let connection = MoshConnection(host: "127.0.0.1", port: 60123, key: secret)
    var creates = 0
    var error: MoshFailure?
    var closed: [Int] = []
    var focused: [String] = []
    var images = 0
    var waitForResponse = false
    private var response: CheckedContinuation<Void, Never>?
    func createMoshSession() async throws -> MoshConnection {
        creates += 1
        if waitForResponse { await withCheckedContinuation { response = $0 } }
        if let error { throw error }
        return connection
    }
    func finishResponse() { response?.resume(); response = nil }
    func closeMoshSession(port: Int) async throws { closed.append(port) }
    func focusMoshTerminal(project: String) async throws { focused.append(project) }
    func pasteTerminalImage(data: Data, type: String) async throws -> String { images += 1; return "/tmp/test image.png" }
}

@MainActor
private final class MoshTestClock {
    private var continuation: AsyncStream<Void>.Continuation!
    private lazy var stream = AsyncStream<Void> { continuation = $0 }
    private(set) var duration: Duration?
    func sleep(_ duration: Duration) async throws {
        self.duration = duration
        var iterator = stream.makeAsyncIterator()
        guard await iterator.next() != nil else { throw CancellationError() }
    }
    func fire() { continuation?.yield() }
    func waitUntilSleeping() async {
        while duration == nil { await Task.yield() }
    }
}
