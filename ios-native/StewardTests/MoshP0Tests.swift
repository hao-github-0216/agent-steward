import Foundation
import XCTest
@testable import Steward

final class MoshP0Tests: XCTestCase {
    @MainActor
    func testRoundTripResizeAndStop() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let port = environment["MOSH_PORT"], !port.isEmpty else {
            throw XCTSkip("Run with sh scripts/run-mosh-p0-test.sh to provide a mosh-server.")
        }
        let key = try XCTUnwrap(environment["MOSH_KEY"], "MOSH_KEY is required with MOSH_PORT")
        let connected = expectation(description: "Receive the first remote state")
        var connectedCount = 0
        let roundTrip = expectation(description: "Receive P0_42 from the remote shell")
        let resized = expectation(description: "Receive a reply after resizing to 101 by 37")
        let afterStop = expectation(description: "No output or state callback after stop")
        afterStop.isInverted = true
        var received = Data()
        var foundRoundTrip = false
        var foundResize = false
        var stopped = false
        var callbackCount = 0

        let session = try MoshSession(
            host: "127.0.0.1",
            port: port,
            key: key,
            onOutput: { bytes in
                XCTAssertTrue(Thread.isMainThread)
                callbackCount += 1
                if stopped {
                    afterStop.fulfill()
                    return
                }
                received.append(bytes)
                let screen = Self.withoutEscapes(String(decoding: received, as: UTF8.self))
                if !foundRoundTrip && screen.contains("P0_42") {
                    foundRoundTrip = true
                    roundTrip.fulfill()
                }
                if !foundResize && screen.contains("37 101") && screen.contains("R0_23") {
                    foundResize = true
                    resized.fulfill()
                }
            },
            onState: { state, message in
                XCTAssertTrue(Thread.isMainThread)
                callbackCount += 1
                if stopped {
                    afterStop.fulfill()
                } else if state == .connected {
                    connectedCount += 1
                    connected.fulfill()
                } else if state == .failed {
                    XCTFail(message)
                }
            }
        )
        defer { session.stop() }

        await fulfillment(of: [connected], timeout: 10)
        XCTAssertEqual(connectedCount, 1)
        XCTAssertTrue(session.send("echo P0_$((40+2))\r"))
        await fulfillment(of: [roundTrip], timeout: 10)
        XCTAssertTrue(foundRoundTrip)

        XCTAssertTrue(session.resize(cols: 101, rows: 37))
        XCTAssertTrue(session.send("stty size; echo R0_$((20+3))\r"))
        await fulfillment(of: [resized], timeout: 10)
        XCTAssertTrue(foundResize)
        XCTAssertEqual(connectedCount, 1)

        session.stop()
        stopped = true
        let countAtStop = callbackCount
        XCTAssertFalse(session.send("echo should_not_run\r"))
        XCTAssertFalse(session.resize(cols: 80, rows: 24))
        session.stop()
        await fulfillment(of: [afterStop], timeout: 0.3)
        XCTAssertEqual(callbackCount, countAtStop)
    }

    private static func withoutEscapes(_ text: String) -> String {
        let patterns = [
            #"\x1B\][\s\S]*?(?:\x07|\x1B\\)"#,
            #"\x1B\[[0-?]*[ -/]*[@-~]"#,
            #"\x1B[()][0-2A-Z]"#,
            #"\x1B[=>]"#
        ]
        return patterns.reduce(text) { value, pattern in
            value.replacingOccurrences(of: pattern, with: "", options: .regularExpression)
        }
    }
}
