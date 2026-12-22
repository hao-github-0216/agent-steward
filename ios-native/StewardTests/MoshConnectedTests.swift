import Darwin
import XCTest
@testable import Steward

final class MoshConnectedTests: XCTestCase {
    @MainActor
    func testClosedUDPPortNeverReportsConnected() async throws {
        let descriptor = socket(AF_INET, SOCK_DGRAM, 0)
        XCTAssertGreaterThanOrEqual(descriptor, 0)
        guard descriptor >= 0 else { return }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let named = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(descriptor, $0, &length)
            }
        }
        close(descriptor)
        XCTAssertEqual(bound, 0)
        XCTAssertEqual(named, 0)
        let port = UInt16(bigEndian: address.sin_port)
        XCTAssertGreaterThan(port, 0)

        let connected = expectation(description: "A closed UDP port cannot provide a remote state")
        connected.isInverted = true
        var receivedLocalOutput = false
        let session = try MoshSession(
            host: "127.0.0.1", port: String(port), key: "AAAAAAAAAAAAAAAAAAAAAA",
            onOutput: { _ in receivedLocalOutput = true },
            onState: { state, _ in if state == .connected { connected.fulfill() } }
        )
        defer { session.stop() }
        await fulfillment(of: [connected], timeout: 5)
        XCTAssertTrue(receivedLocalOutput, "Local initialization output is not proof of a connection")
    }
}
