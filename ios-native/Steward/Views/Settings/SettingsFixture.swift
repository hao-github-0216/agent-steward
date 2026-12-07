#if DEBUG
import Foundation
import SwiftUI

/// UI 測試只攔截保留的假主機，不建立伺服器或轉送請求。
enum SettingsFixture {
    static let base = URL(string: "https://fixture.agentsteward.invalid/")!
    static var enabled: Bool { UserDefaults.standard.bool(forKey: "settingsFixture") }
    static let didChange = Notification.Name("SettingsFixtureDidChange")
    private static let lock = NSLock()
    private static var receipt = String(localized: "尚無 PUT", bundle: AppLanguage.bundle)
    private static var retiredCalls = 0
    private static var returnedLockedBoard = false
    private static let sample = SettingsSample(
        desktop: !UserDefaults.standard.bool(forKey: "settingsFixtureNoDesktop"),
        failingWrites: UserDefaults.standard.bool(forKey: "settingsFixtureFailure"),
        updateScenario: UserDefaults.standard.string(forKey: "settingsFixtureUpdate")
            .flatMap(SettingsSample.UpdateScenario.init(rawValue:)) ?? .currentDesktop
    )

    static func configure(_ configuration: URLSessionConfiguration) {
        if enabled { configuration.protocolClasses = [SettingsFixtureProtocol.self] + (configuration.protocolClasses ?? []) }
    }
    static func install() { URLProtocol.registerClass(SettingsFixtureProtocol.self) }

    @MainActor static func prepare(model: AppModel) {
        guard !UserDefaults.standard.bool(forKey: "demo") else { return }
        if !UserDefaults.standard.bool(forKey: "lockFixture") { model.appLock.didUnlock() }
        for cookie in HTTPCookieStorage.shared.cookies(for: base) ?? [] where cookie.name == "steward_session" {
            HTTPCookieStorage.shared.deleteCookie(cookie)
        }
        do {
            if Biometrics.isFake {
                let key = DeviceKey(server: base)
                try key.delete()
                if !UserDefaults.standard.bool(forKey: "settingsFixtureNoDevice") {
                    try key.create()
                    let request = try API(base: base).request("api/auth/device/register", method: "POST", body: [
                        "publicKey": DeviceKey.base64URL(try key.publicKeyX963()), "name": "Fixture iPhone"
                    ])
                    let (code, response) = sample.response(for: request, body: request.httpBody)
                    guard code == 200, let id = response["id"] as? String else { throw URLError(.badServerResponse) }
                    key.registeredID = id
                }
            }
            if UserDefaults.standard.bool(forKey: "settingsFixtureLoggedOut") {
                let request = try API(base: base).request("api/auth/logout", method: "POST")
                _ = sample.response(for: request, body: nil)
            } else {
                saveSessionCookie()
            }
        } catch {
            assertionFailure("Fixture device setup failed: \(error.localizedDescription)")
        }
    }

    static func saveSessionCookie() {
        let headers = ["Set-Cookie": "steward_session=fixture-session; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=2592000"]
        for cookie in HTTPCookie.cookies(withResponseHeaderFields: headers, for: base) {
            HTTPCookieStorage.shared.setCookie(cookie)
        }
    }
    static var lastWrite: String { lock.lock(); defer { lock.unlock() }; return receipt }
    static var retiredUpdateCalls: Int { lock.lock(); defer { lock.unlock() }; return retiredCalls }

    @MainActor static var deviceState: String {
        let request = URLRequest(url: base.appendingPathComponent("api/auth/credentials"))
        let (_, response) = sample.response(for: request, body: nil)
        let state: [String: Any] = ["localKey": DeviceKey(server: base).exists, "devices": (response["devices"] as? [[String: Any]])?.count ?? 0]
        let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
        return data.map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    static func response(for request: URLRequest, body: Data?) -> (Int, [String: Any]) {
        let path = request.url?.path ?? ""
        if request.httpMethod == "GET", path == "/api/board", UserDefaults.standard.bool(forKey: "settingsFixtureLocked") {
            lock.lock()
            let shouldLock = !returnedLockedBoard
            returnedLockedBoard = true
            lock.unlock()
            if shouldLock { return (401, ["error": String(localized: "專案管家已鎖定", bundle: AppLanguage.bundle), "locked": true]) }
        }
        if request.httpMethod == "POST", path == "/api/auth/device/challenge",
           UserDefaults.standard.bool(forKey: "settingsFixtureMissingDevice") {
            return (404, ["error": "Device not found"])
        }
        let updatePath = "/api/settings/update"
        if (request.httpMethod == "POST" && path == updatePath) || path == updatePath + "/log" {
            lock.lock()
            retiredCalls += 1
            lock.unlock()
            DispatchQueue.main.async { NotificationCenter.default.post(name: didChange, object: nil) }
        }
        if request.httpMethod == "PUT" {
            let input = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            let record: [String: Any] = ["method": "PUT", "path": request.url?.path ?? "", "body": input]
            lock.lock()
            receipt = (try? String(data: JSONSerialization.data(withJSONObject: record, options: [.sortedKeys, .withoutEscapingSlashes]), encoding: .utf8)) ?? ""
            lock.unlock()
            DispatchQueue.main.async { NotificationCenter.default.post(name: didChange, object: nil) }
        }
        let response = sample.response(for: request, body: body)
        if path.hasPrefix("/api/auth/device/") || path.hasPrefix("/api/auth/credentials/") {
            DispatchQueue.main.async { NotificationCenter.default.post(name: didChange, object: nil) }
        }
        return response
    }
}

final class SettingsFixtureProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool {
        SettingsFixture.enabled && request.url?.host == SettingsFixture.base.host
    }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var data = request.httpBody
        if data == nil, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var body = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                body.append(buffer, count: count)
            }
            data = body
        }
        let (code, object) = SettingsFixture.response(for: request, body: data)
        if code == 200, request.httpMethod == "POST",
           ["/api/auth/login", "/api/auth/device/login"].contains(request.url?.path ?? "") {
            SettingsFixture.saveSessionCookie()
        }
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"]),
              let body = try? JSONSerialization.data(withJSONObject: object) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse)); return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

struct SettingsFixtureProbe: View {
    @State private var receipt = SettingsFixture.lastWrite
    @State private var retiredCalls = SettingsFixture.retiredUpdateCalls
    @State private var deviceState = SettingsFixture.deviceState
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(receipt).font(.caption2).lineLimit(2)
                .accessibilityIdentifier("fixture-last-put")
            Text(verbatim: String(retiredCalls)).font(.caption2)
                .accessibilityIdentifier("fixture-retired-update-calls")
            Text(verbatim: deviceState).font(.caption2)
                .accessibilityIdentifier("fixture-device-state")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(6).background(.thinMaterial)
        .onReceive(NotificationCenter.default.publisher(for: SettingsFixture.didChange)) { _ in
            receipt = SettingsFixture.lastWrite
            retiredCalls = SettingsFixture.retiredUpdateCalls
            deviceState = SettingsFixture.deviceState
        }
    }
}
#endif
