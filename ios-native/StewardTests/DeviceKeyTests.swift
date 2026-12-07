#if targetEnvironment(simulator)
import XCTest
import CryptoKit
import LocalAuthentication
@testable import Steward

final class DeviceKeyTests: XCTestCase {
    private func withKey(_ test: (DeviceKey, UserDefaults, URL) throws -> Void) throws {
        let suite = "DeviceKeyTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let server = URL(string: "https://device-test-\(UUID().uuidString.lowercased()).invalid/")!
        let key = DeviceKey(server: server, defaults: defaults)
        key.useUnprotectedKeyForTesting = true
        defer {
            try? key.delete()
            defaults.removePersistentDomain(forName: suite)
        }
        try test(key, defaults, server)
    }

    func testCreateAndExportUncompressedP256Key() throws {
        try withKey { key, _, _ in
            XCTAssertFalse(key.exists)
            try key.create()
            XCTAssertTrue(key.exists)
            let data = try key.publicKeyX963()
            XCTAssertEqual(data.count, 65)
            XCTAssertEqual(data.first, 0x04)
            try key.create()
            XCTAssertEqual(try key.publicKeyX963(), data)
        }
    }

    func testDERMessageSignatureVerifiesWithCryptoKit() throws {
        try withKey { key, _, _ in
            try key.create()
            let challenge = "mF_9CtdcF8D-oMJgQbPKprw_bVcM0aKBZyzzx_pNJMU"
            let id = "fixture-device-id"
            let der = try key.sign(challenge: challenge, id: id, context: LAContext())
            let publicKey = try P256.Signing.PublicKey(x963Representation: key.publicKeyX963())
            let signature = try P256.Signing.ECDSASignature(derRepresentation: der)
            let expected = Data("steward-device-login\n\(challenge)\n\(id)".utf8)
            XCTAssertTrue(publicKey.isValidSignature(signature, for: expected))
            XCTAssertFalse(publicKey.isValidSignature(signature, for: Data("steward-device-login\n\(challenge)\nother-device".utf8)))
            XCTAssertFalse(publicKey.isValidSignature(signature, for: expected + Data("\n".utf8)))
        }
    }

    func testWireMessageHasExactPrefixAndNoTrailingNewline() {
        XCTAssertEqual(DeviceKey.loginMessage(challenge: "abc_-123", id: "device-456"),
                       Data("steward-device-login\nabc_-123\ndevice-456".utf8))
        XCTAssertEqual(DeviceKey.base64URL(Data([0xfb, 0xff])), "-_8")
    }

    func testRegistrationPersistsAndDeleteRemovesKeyAndID() throws {
        try withKey { key, defaults, server in
            try key.create()
            key.registeredID = "registered-device"
            let reopened = DeviceKey(server: server, defaults: defaults)
            XCTAssertEqual(reopened.registeredID, "registered-device")
            XCTAssertTrue(reopened.exists)
            XCTAssertEqual(try reopened.publicKeyX963(), try key.publicKeyX963())
            try reopened.delete()
            XCTAssertFalse(key.exists)
            XCTAssertNil(key.registeredID)
            try reopened.delete()
        }
    }

    func testDifferentServerPortsHaveDifferentKeys() throws {
        try withKey { key, defaults, server in
            var components = URLComponents(url: server, resolvingAgainstBaseURL: false)!
            components.port = 8443
            let other = DeviceKey(server: components.url!, defaults: defaults)
            other.useUnprotectedKeyForTesting = true
            defer { try? other.delete() }
            try key.create()
            try other.create()
            key.registeredID = "first"
            other.registeredID = "second"
            XCTAssertNotEqual(try key.publicKeyX963(), try other.publicKeyX963())
            try key.delete()
            XCTAssertTrue(other.exists)
            XCTAssertEqual(other.registeredID, "second")
        }
    }

    func testFixtureAcceptsDeviceProofAfterLogoutAndRejectsReplayOrDeletedDevice() throws {
        try withKey { key, _, server in
            try key.create()
            let sample = SettingsSample()
            let api = API(base: server)
            func send(_ path: String, method: String = "POST", body: [String: Any]? = nil) throws -> (Int, [String: Any]) {
                let request = try api.request(path, method: method, body: body)
                return sample.response(for: request, body: request.httpBody)
            }
            let (registered, result) = try send("api/auth/device/register", body: ["publicKey": DeviceKey.base64URL(try key.publicKeyX963()), "name": "Test iPhone"])
            XCTAssertEqual(registered, 200)
            let id = try XCTUnwrap(result["id"] as? String)
            _ = try send("api/auth/logout")
            XCTAssertEqual(try send("api/auth/unlock", body: ["password": "test"] ).0, 401)
            let (challenged, data) = try send("api/auth/device/challenge", body: ["id": id])
            XCTAssertEqual(challenged, 200)
            let challenge = try XCTUnwrap(data["challenge"] as? String)
            let signature = try key.sign(challenge: challenge, id: id, context: LAContext())
            let proof = ["id": id, "challenge": challenge, "signature": DeviceKey.base64URL(signature)]
            XCTAssertEqual(try send("api/auth/device/login", body: proof).0, 200)
            let (_, status) = try send("api/auth/status", method: "GET")
            XCTAssertEqual(status["authed"] as? Bool, true)
            XCTAssertEqual(status["unlocked"] as? Bool, true)
            XCTAssertEqual(try send("api/auth/device/login", body: proof).0, 401)
            let (_, credentials) = try send("api/auth/credentials", method: "GET")
            let devices = try XCTUnwrap(credentials["devices"] as? [[String: Any]])
            XCTAssertEqual(devices.count, 1)
            XCTAssertNil(devices.first?["publicKey"])
            XCTAssertEqual(try send("api/auth/credentials/\(id)", method: "DELETE").0, 200)
            XCTAssertEqual(try send("api/auth/device/challenge", body: ["id": id]).0, 404)
        }
    }
}
#endif
