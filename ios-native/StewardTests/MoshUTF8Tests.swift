import SwiftTerm
import SwiftUI
import UIKit
import XCTest
@testable import Steward

@MainActor
final class MoshUTF8Tests: XCTestCase {
    private let command = "stty -echo; PS1=''; printf '\\033[2J\\033[H'; printf '\\344\\270\\255\\346\\226\\207\\342\\224\\200\\342\\224\\202OK_UTF8\\n'; printf '\\357\\274\\214\\360\\237\\230\\200OK_WIDE\\n'; printf 'READY_%s\\n' 'UTF8'\r"

    private let changeBox = "printf '\\033[1;5H\\342\\224\\202\\033[4;1HCHANGED_%s\\n' 'UTF8'\r"
    private let restoreBox = "printf '\\033[1;5H\\342\\224\\200\\033[5;1HFINAL_%s\\n' 'UTF8'\r"

    func testRoundTripUTF8ScreenAndColumns() async throws {
        try await roundTrip(forceCLocale: false)
    }

    func testRoundTripUTF8ScreenAndColumnsInCLocale() async throws {
        try await roundTrip(forceCLocale: true)
    }

    private func roundTrip(forceCLocale: Bool) async throws {
        let name = "STEWARD_MOSH_TEST_C_LOCALE"
        let previous = getenv(name).map { String(cString: $0) }
        if forceCLocale {
            XCTAssertEqual(setenv(name, "1", 1), 0)
        } else {
            XCTAssertEqual(unsetenv(name), 0)
        }
        defer {
            if let previous { setenv(name, previous, 1) } else { unsetenv(name) }
        }
        if ProcessInfo.processInfo.environment["MOSH_P2_URL"] != nil {
            try await nativeScreen(forceCLocale: forceCLocale)
        } else {
            try await headlessScreen(forceCLocale: forceCLocale)
        }
    }

    private func headlessScreen(forceCLocale: Bool) async throws {
        let environment = ProcessInfo.processInfo.environment
        let prefix = forceCLocale ? "MOSH_UTF8_C" : "MOSH_UTF8"
        let port = try XCTUnwrap(environment[prefix + "_PORT"], "Run scripts/run-mosh-p0-test.sh")
        let key = try XCTUnwrap(environment[prefix + "_KEY"])
        let delegate = UTF8TerminalDelegate()
        let terminal = Terminal(delegate: delegate, options: TerminalOptions(cols: 80, rows: 24))
        var connected = false
        let session = try MoshSession(host: "127.0.0.1", port: port, key: key,
            onOutput: { bytes in terminal.feed(buffer: Array(bytes)[...]) },
            onState: { state, message in
                if state == .connected { connected = true }
                if state == .failed { XCTFail(message) }
            })
        defer { session.stop() }
        try await until("The UTF-8 session must connect") { connected }
        XCTAssertTrue(session.send(command))
        try await until("The remote printf must finish") { self.screen(terminal).contains("READY_UTF8") }
        assertScreen(terminal.contentSnapshot(region: .viewport))
        XCTAssertTrue(session.send(changeBox))
        try await until("The remote box edit must finish") { self.screen(terminal).contains("CHANGED_UTF8") }
        XCTAssertTrue(session.send(restoreBox))
        try await until("The remote box restoration must finish") { self.screen(terminal).contains("FINAL_UTF8") }
        assertScreen(terminal.contentSnapshot(region: .viewport))
    }

    private func nativeScreen(forceCLocale: Bool) async throws {
        let environment = ProcessInfo.processInfo.environment
        let url = try XCTUnwrap(URL(string: try XCTUnwrap(environment["MOSH_P2_URL"])))
        XCTAssertEqual(url.host, "127.0.0.1")
        XCTAssertEqual(url.port, 18891)
        guard url.host == "127.0.0.1", url.port == 18891 else { throw MoshFailure.invalidResponse }
        let api = API(base: url)
        try await api.login(password: try XCTUnwrap(environment["MOSH_P2_PASSWORD"]))
        let suite = "MoshUTF8." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let controller = MoshTerminalController(defaults: defaults)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView:
            MoshTerminalPane(controller: controller)
                .overlay(alignment: .topTrailing) { MoshStatusCapsule(controller: controller) }
        )
        window.rootViewController = host
        window.windowLevel = .alert + 1
        window.makeKeyAndVisible()
        defer {
            controller.close()
            window.isHidden = true
            previous?.makeKey()
            defaults.removePersistentDomain(forName: suite)
        }
        controller.start(api: api)
        await controller.startTask?.value
        try await until("The native UTF-8 session must connect") { controller.state == .mosh }
        let surface = try XCTUnwrap(controller.surface)
        controller.type(command)
        try await until("The native remote printf must finish") {
            surface.visibleRowsText(0..<surface.terminalDimensions.rows).joined(separator: "\n").contains("READY_UTF8")
        }
        assertScreen(try XCTUnwrap(surface.terminalContentSnapshot(region: .viewport)))
        controller.type(changeBox)
        try await until("The native box edit must finish") {
            surface.visibleRowsText(0..<surface.terminalDimensions.rows).joined(separator: "\n").contains("CHANGED_UTF8")
        }
        controller.type(restoreBox)
        try await until("The native box restoration must finish") {
            surface.visibleRowsText(0..<surface.terminalDimensions.rows).joined(separator: "\n").contains("FINAL_UTF8")
        }
        assertScreen(try XCTUnwrap(surface.terminalContentSnapshot(region: .viewport)))
        XCTAssertEqual(controller.statusLabel, "mosh")

        let document = try XCTUnwrap(FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first)
        let acknowledgement = document.appendingPathComponent("mosh-p2-captured")
        try? FileManager.default.removeItem(at: acknowledgement)
        host.view.layoutIfNeeded()
        NSLog("UTF8_CAPTURE_MODE: %@", forceCLocale ? "C" : "default")
        NSLog("P2_CAPTURE_READY")
        try await until("The runner must capture the native UTF-8 terminal", timeout: 15) {
            FileManager.default.fileExists(atPath: acknowledgement.path)
        }
        let image = try XCTUnwrap(UIImage(contentsOfFile: document.appendingPathComponent("mosh-p2.png").path))
        let imageName = forceCLocale ? "mosh-utf8-c" : "mosh-utf8"
        try XCTUnwrap(image.pngData()).write(to: document.appendingPathComponent(imageName + ".png"))
        let attachment = XCTAttachment(image: image)
        attachment.name = imageName + "-native-terminal"
        attachment.lifetime = .keepAlways
        add(attachment)
        controller.close()
        await controller.cleanupTask?.value
        XCTAssertEqual(controller.state, .idle)
    }

    private func screen(_ terminal: Terminal) -> String {
        (0..<terminal.rows).compactMap { terminal.getLine(row: $0)?.translateToString(trimRight: true, skipNullCellsFollowingWide: true) }
            .joined(separator: "\n")
    }

    private func assertScreen(_ snapshot: TerminalContentSnapshot, file: StaticString = #filePath, line: UInt = #line) {
        let rows = snapshot.rows
        let text = rows.map(\.text).joined(separator: "\n")
        NSLog("UTF8_SCREEN: %@", text)
        XCTAssertTrue(rows.contains { $0.text == "中文─│OK_UTF8" }, text, file: file, line: line)
        if let row = rows.first(where: { $0.text.contains("OK_UTF8") }) {
            func columns(_ range: Range<Int>) -> String {
                row.cells[range].filter { !$0.isBlank }.map(\.text).joined()
            }
            // 中文 occupies four cells; the two box characters occupy one cell each.
            XCTAssertEqual(row.cells[0].width, 2, file: file, line: line)
            XCTAssertEqual(row.cells[2].width, 2, file: file, line: line)
            XCTAssertEqual(columns(0..<4), "中文", file: file, line: line)
            XCTAssertEqual(columns(4..<6), "─│", file: file, line: line)
            XCTAssertEqual(columns(6..<13), "OK_UTF8", "Columns are zero-based", file: file, line: line)
        } else {
            XCTFail("Missing OK_UTF8 row: \(text)", file: file, line: line)
        }
        XCTAssertTrue(rows.contains { $0.text == "，😀OK_WIDE" }, text, file: file, line: line)
        for invalid in ["\u{FFFD}", "Ã", "â", "æ", "ä", "ð", "ï"] {
            XCTAssertFalse(text.contains(invalid), "Unexpected \(invalid) in screen: \(text)", file: file, line: line)
        }
    }

    private func until(_ message: String, timeout: TimeInterval = 10, condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(timeout))
        while ContinuousClock.now < deadline {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail(message)
        throw MoshFailure.timeout
    }
}

private final class UTF8TerminalDelegate: TerminalDelegate {
    func send(source: Terminal, data: ArraySlice<UInt8>) {}
}
