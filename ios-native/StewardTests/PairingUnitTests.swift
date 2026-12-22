import XCTest
@testable import Steward

final class PairingUnitTests: XCTestCase {
    func testCodeNormalizationMatchesSharedInterface() {
        XCTAssertEqual(PairingCode.normalize(" k7qm-4xpa \n"), "K7QM4XPA")
        XCTAssertEqual(PairingCode.normalize("oI-l0\t i L\r\n"), "011011")
        XCTAssertEqual(PairingCode.normalize("\u{00a0}O1I-L\u{2003}234"), "0111234")
        XCTAssertEqual(PairingCode.normalize(""), "")
        XCTAssertEqual(PairingCode.normalize("UXYZ"), "UXYZ", "Invalid codes must not be silently changed into valid codes")
    }

    func testCodeDisplayAddsDashWithoutChangingNormalizedValue() {
        XCTAssertEqual(PairingCode.display("k7qm4xpa"), "K7QM-4XPA")
        XCTAssertEqual(PairingCode.display("oill1234"), "0111-1234")
        XCTAssertEqual(PairingCode.display("abcd"), "ABCD")
        XCTAssertEqual(PairingCode.display("abc"), "ABC")
        XCTAssertEqual(PairingCode.display(""), "")
        for length in 0...16 {
            let value = String("0123456789ABCDEF".prefix(length))
            XCTAssertEqual(PairingCode.normalize(PairingCode.display(value)), value)
            XCTAssertEqual(PairingCode.display(PairingCode.display(value)), PairingCode.display(value))
        }
    }

    func testLinkParsesRepeatedEncodedURLsInOrder() throws {
        let link = try XCTUnwrap(URL(string: "agentsteward://pair?c=k7qm-4xpa&u=https%3A%2F%2Fmac.tail0000.ts.net%3A8793%2F&u=http%3A%2F%2F192.168.1.20%3A8791%2F&u=http%3A%2F%2F192.168.1.21%3A8791%2F"))
        let parsed = try XCTUnwrap(PairingLink(url: link))
        XCTAssertEqual(parsed.code, "K7QM4XPA")
        XCTAssertEqual(parsed.urls.map(\.absoluteString), [
            "https://mac.tail0000.ts.net:8793/", "http://192.168.1.20:8791/", "http://192.168.1.21:8791/"
        ])
    }

    func testLinkDecodesCodeAndIPv6AddressOnce() throws {
        let url = try XCTUnwrap(URL(string: "agentsteward://pair?u=http%3A%2F%2F%5B%3A%3A1%5D%3A18892%2F&c=oI%20l0%2D1234"))
        let parsed = try XCTUnwrap(PairingLink(url: url))
        XCTAssertEqual(parsed.code, "01101234")
        XCTAssertEqual(parsed.urls.map(\.absoluteString), ["http://[::1]:18892/"])
    }

    func testLinkRejectsMissingFieldsOtherSchemesAndLookalikeHosts() throws {
        for value in [
            "agentsteward://pair?c=ABCDEFGH", "agentsteward://pair?u=https%3A%2F%2Fexample.invalid%2F",
            "agentsteward://pair?c=-%20&u=https%3A%2F%2Fexample.invalid%2F",
            "https://pair?c=ABCDEFGH&u=https%3A%2F%2Fexample.invalid%2F",
            "agentsteward://pair.evil?c=ABCDEFGH&u=https%3A%2F%2Fexample.invalid%2F",
            "agentsteward://pair/path?c=ABCDEFGH&u=https%3A%2F%2Fexample.invalid%2F",
            "agentsteward://pair?c=ABCDEFGH&u=file%3A%2F%2F%2Ftmp%2Ftest",
            "agentsteward://pair?c=ABCDEFGH&u=https%253A%252F%252Fexample.invalid%252F",
            "agentsteward://pair?c=ABCDEFGH&u=https%3A%2F%2Fuser%3Apassword%40example.invalid%2F"
        ] {
            XCTAssertNil(PairingLink(url: try XCTUnwrap(URL(string: value))), value)
        }
    }

    private func withStore(_ body: (ServerStore, UserDefaults) throws -> Void) rethrows {
        let suite = "PairingUnitTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        try body(ServerStore(defaults: defaults), defaults)
    }

    func testMigratesLegacyServerURLAndPersistsJSONArray() throws {
        try withStore { _, defaults in
            defaults.set("http://legacy.invalid:18892/path", forKey: "serverURL")
            let store = ServerStore(defaults: defaults)
            XCTAssertEqual(store.current?.absoluteString, "http://legacy.invalid:18892/")
            XCTAssertEqual(store.servers.count, 1)
            XCTAssertEqual(store.servers.first?.name, "legacy.invalid")
            let array = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(defaults.data(forKey: "servers"))) as? [[String: Any]])
            XCTAssertEqual(Set(try XCTUnwrap(array.first).keys), Set(["url", "name", "lastUsed"]))
            XCTAssertEqual(ServerStore(defaults: defaults).servers.count, 1, "Migration must not duplicate the legacy server")
        }
    }

    func testEmptyInstallHasNoCurrentServerOrEntries() {
        withStore { store, defaults in
            XCTAssertNil(store.current)
            XCTAssertTrue(store.servers.isEmpty)
            XCTAssertNil(defaults.string(forKey: "serverURL"))
        }
    }

    func testAddingSwitchingAndRenamingPreserveOtherServers() throws {
        try withStore { store, defaults in
            let first = try XCTUnwrap(API.normalize("https://first.invalid:18892/"))
            let second = try XCTUnwrap(API.normalize("http://second.invalid:18893/"))
            store.use(first, now: Date(timeIntervalSince1970: 100))
            store.rename(first, to: "  Office Mac \n")
            store.use(second, now: Date(timeIntervalSince1970: 200))
            XCTAssertEqual(store.current, second)
            XCTAssertEqual(store.servers.map(\.url), [second, first])
            store.use(first, now: Date(timeIntervalSince1970: 300))
            XCTAssertEqual(store.current, first)
            XCTAssertEqual(store.servers.map(\.url), [first, second])
            XCTAssertEqual(store.servers.first?.name, "Office Mac")
            XCTAssertEqual(store.servers.first?.lastUsed, Date(timeIntervalSince1970: 300))
            XCTAssertEqual(defaults.string(forKey: "serverURL"), first.absoluteString)
            let restored = ServerStore(defaults: defaults)
            XCTAssertEqual(restored.current, first)
            XCTAssertEqual(restored.servers, store.servers)
            store.rename(first, to: " \n")
            XCTAssertEqual(store.servers.first?.name, "Office Mac")
        }
    }

    func testRemovingNonCurrentServerDoesNotChangeCurrent() throws {
        try withStore { store, defaults in
            let first = try XCTUnwrap(API.normalize("https://first.invalid/"))
            let second = try XCTUnwrap(API.normalize("https://second.invalid/"))
            store.use(first)
            store.use(second)
            store.remove(first)
            XCTAssertEqual(store.current, second)
            XCTAssertEqual(store.servers.map(\.url), [second])
            XCTAssertEqual(defaults.string(forKey: "serverURL"), second.absoluteString)
        }
    }

    func testRemovingCurrentServerOnlyForgetsThatServer() throws {
        try withStore { store, defaults in
            let first = try XCTUnwrap(API.normalize("https://first.invalid/"))
            let second = try XCTUnwrap(API.normalize("https://second.invalid/"))
            store.use(first)
            store.use(second)
            store.remove(second)
            XCTAssertNil(store.current)
            XCTAssertNil(defaults.string(forKey: "serverURL"))
            XCTAssertEqual(store.servers.map(\.url), [first])
            XCTAssertEqual(ServerStore(defaults: defaults).servers.map(\.url), [first])
        }
    }

    func testLegacyLaunchArgumentKeyStillSelectsAndRemembersServer() throws {
        try withStore { store, defaults in
            let first = try XCTUnwrap(API.normalize("https://first.invalid/"))
            let second = try XCTUnwrap(API.normalize("http://127.0.0.1:18893/"))
            store.use(first)
            defaults.set(second.absoluteString, forKey: "serverURL")
            let launched = ServerStore(defaults: defaults)
            XCTAssertEqual(launched.current, second)
            XCTAssertEqual(Set(launched.servers.map(\.url)), Set([first, second]))
        }
    }

    func testTailscaleHostnamesRequireDotSuffix() throws {
        for host in ["mac.tail0000.ts.net", "MAC.TAIL0000.TS.NET", "mac.tail0000.ts.net."] {
            XCTAssertTrue(TailscaleAddress.matches(try XCTUnwrap(URL(string: "https://\(host):8793/"))), host)
        }
        for host in ["ts.net", "nots.net", "mac.ts.net.evil.invalid", "mac-ts.net", "localhost", "192.168.1.20"] {
            XCTAssertFalse(TailscaleAddress.matches(try XCTUnwrap(URL(string: "http://\(host)/"))), host)
        }
    }

    func testTailscaleIPv4UsesExactlyTheSharedAddressRange() throws {
        for secondOctet in 0...255 {
            let url = try XCTUnwrap(URL(string: "http://100.\(secondOctet).0.1:18892/"))
            XCTAssertEqual(TailscaleAddress.matches(url), (64...127).contains(secondOctet), url.absoluteString)
        }
        for host in ["100.64.0.0", "100.127.255.255"] {
            XCTAssertTrue(TailscaleAddress.matches(try XCTUnwrap(URL(string: "http://\(host)/"))))
        }
        for host in ["99.127.0.1", "101.64.0.1", "100.64.256.1", "100.64.1", "100.64.1.1.evil.invalid", "[::1]"] {
            XCTAssertFalse(TailscaleAddress.matches(try XCTUnwrap(URL(string: "http://\(host)/"))), host)
        }
    }

    func testTailscaleGuidanceOnlyForReachabilityErrors() throws {
        let tailnet = try XCTUnwrap(URL(string: "https://nope.tail0000.ts.net/"))
        let local = try XCTUnwrap(URL(string: "http://127.0.0.1:18892/"))
        for code: URLError.Code in [.timedOut, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .notConnectedToInternet] {
            XCTAssertTrue(TailscaleAddress.needsGuidance(url: tailnet, error: APIError.transport(URLError(code))))
            XCTAssertFalse(TailscaleAddress.needsGuidance(url: local, error: APIError.transport(URLError(code))))
        }
        XCTAssertFalse(TailscaleAddress.needsGuidance(url: tailnet, error: APIError.needLogin("Expired pairing code")))
        XCTAssertFalse(TailscaleAddress.needsGuidance(url: tailnet, error: APIError.server(429, "Too many attempts")))
        XCTAssertFalse(TailscaleAddress.needsGuidance(url: tailnet, error: APIError.transport(URLError(.serverCertificateUntrusted))))
    }
}
