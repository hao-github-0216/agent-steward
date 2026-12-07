import XCTest
import WebKit
@testable import Steward

@MainActor
final class AppLockTests: XCTestCase {
    private func withLock(enabled: Bool? = nil, _ test: (AppLock, UserDefaults) -> Void) {
        let suite = "AppLockTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        if let enabled { defaults.set(enabled, forKey: "faceIDLock") }
        test(AppLock(defaults: defaults), defaults)
    }

    func testColdStartLocksByDefault() {
        withLock { lock, _ in
            XCTAssertTrue(lock.enabled)
            XCTAssertTrue(lock.shouldLock())
        }
    }

    func testThirtySecondsInBackgroundDoesNotLock() {
        withLock { lock, _ in
            let start = Date(timeIntervalSince1970: 1_000)
            lock.didUnlock()
            lock.didEnterBackground(now: start)
            XCTAssertFalse(lock.shouldLock(now: start.addingTimeInterval(30)))
        }
    }

    func testSixtyOneSecondsInBackgroundLocks() {
        withLock { lock, _ in
            let start = Date(timeIntervalSince1970: 1_000)
            lock.didUnlock()
            lock.didEnterBackground(now: start)
            XCTAssertFalse(lock.shouldLock(now: start.addingTimeInterval(60)))
            XCTAssertTrue(lock.shouldLock(now: start.addingTimeInterval(61)))
        }
    }

    func testDemoNeverLocks() {
        withLock { lock, _ in
            lock.isDemo = true
            XCTAssertFalse(lock.shouldLock())
            lock.didEnterBackground(now: .distantPast)
            XCTAssertFalse(lock.shouldLock())
        }
    }

    func testDisabledLockNeverLocks() {
        withLock(enabled: false) { lock, _ in
            XCTAssertFalse(lock.shouldLock())
            lock.didEnterBackground(now: .distantPast)
            XCTAssertFalse(lock.shouldLock())
        }
    }

    func testDisabledLaunchArgumentIsReadAsBoolean() {
        withLock { _, defaults in
            defaults.set("NO", forKey: "faceIDLock")
            XCTAssertFalse(AppLock(defaults: defaults).enabled)
        }
    }

    func testShortReturnClearsBackgroundTimer() {
        withLock { lock, _ in
            let start = Date(timeIntervalSince1970: 1_000)
            lock.didUnlock()
            lock.didEnterBackground(now: start)
            XCTAssertFalse(lock.didBecomeActive(now: start.addingTimeInterval(30)))
            XCTAssertFalse(lock.shouldLock(now: start.addingTimeInterval(120)))
            lock.reset()
            XCTAssertTrue(lock.shouldLock())
        }
    }

    func testLongReturnRemainsLockedUntilAuthenticationSucceeds() {
        withLock { lock, _ in
            let start = Date(timeIntervalSince1970: 1_000)
            lock.didUnlock()
            let revision = lock.backgroundRevision
            lock.didEnterBackground(now: start)
            XCTAssertGreaterThan(lock.backgroundRevision, revision)
            XCTAssertTrue(lock.didBecomeActive(now: start.addingTimeInterval(61)))
            XCTAssertTrue(lock.shouldLock(now: start.addingTimeInterval(62)))
            lock.didUnlock()
            XCTAssertFalse(lock.shouldLock(now: start.addingTimeInterval(63)))
        }
    }

    func testPreferencePersistsButDemoChangesStayInMemory() {
        withLock { lock, defaults in
            lock.enabled = false
            XCTAssertFalse(AppLock(defaults: defaults).enabled)
            lock.isDemo = true
            lock.enabled = true
            XCTAssertTrue(lock.enabled)
            XCTAssertFalse(AppLock(defaults: defaults).enabled)
            lock.isDemo = false
            XCTAssertFalse(lock.enabled)
        }
    }

    func testWebCookieSynchronizationReplacesSessionWithoutCopyingOtherCookies() async throws {
        let server = URL(string: "https://cookie-test-\(UUID().uuidString.lowercased()).invalid/")!
        func cookie(_ name: String, value: String) throws -> HTTPCookie {
            try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields: [
                "Set-Cookie": "\(name)=\(value); Path=/; Secure; HttpOnly; SameSite=Lax"
            ], for: server).first)
        }
        let first = try cookie("steward_session", value: "first-session")
        let other = try cookie("unrelated", value: "not-shared")
        HTTPCookieStorage.shared.setCookie(first)
        HTTPCookieStorage.shared.setCookie(other)
        defer {
            for stored in HTTPCookieStorage.shared.cookies(for: server) ?? [] {
                HTTPCookieStorage.shared.deleteCookie(stored)
            }
        }
        XCTAssertEqual(HTTPCookieStorage.shared.cookies(for: server)?.count, 2)
        let dataStore = WKWebsiteDataStore.nonPersistent()
        await WebSession.copyCookies(for: server, to: dataStore.httpCookieStore)
        let initial = await dataStore.httpCookieStore.allCookies()
        XCTAssertEqual(initial.count, 1)
        XCTAssertEqual(initial.first?.name, "steward_session")
        XCTAssertEqual(initial.first?.value, "first-session")
        XCTAssertEqual(initial.first?.isHTTPOnly, true)
        XCTAssertEqual(initial.first?.isSecure, true)
        HTTPCookieStorage.shared.setCookie(try cookie("steward_session", value: "new-session"))
        await WebSession.copyCookies(for: server, to: dataStore.httpCookieStore)
        let refreshed = await dataStore.httpCookieStore.allCookies()
        XCTAssertEqual(refreshed.count, 1)
        XCTAssertEqual(refreshed.first?.value, "new-session")
    }

    func testAuthStatusDecodesUnlockStateAndOlderServers() throws {
        let current = try JSONDecoder().decode(AuthStatus.self, from: Data(#"{"authed":true,"unlocked":false,"how":"password"}"#.utf8))
        XCTAssertTrue(current.authed)
        XCTAssertEqual(current.unlocked, false)
        let older = try JSONDecoder().decode(AuthStatus.self, from: Data(#"{"authed":true}"#.utf8))
        XCTAssertNil(older.unlocked)
    }

    func testActiveHeaderIsOmittedInBackground() throws {
        let previous = APIActivity.shared.isActive
        defer { APIActivity.shared.update(active: previous) }
        let api = API(base: URL(string: "https://fixture.agentsteward.invalid/")!)
        APIActivity.shared.update(active: true)
        XCTAssertEqual(try api.request("api/board").value(forHTTPHeaderField: "X-Steward-Active"), "1")
        APIActivity.shared.update(active: false)
        XCTAssertNil(try api.request("api/board").value(forHTTPHeaderField: "X-Steward-Active"))
        XCTAssertNil(try api.events().value(forHTTPHeaderField: "X-Steward-Active"))
    }
}
