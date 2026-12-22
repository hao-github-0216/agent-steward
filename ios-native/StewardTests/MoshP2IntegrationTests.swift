import XCTest
import SwiftUI
import UIKit
@testable import Steward

@MainActor
final class MoshP2IntegrationTests: XCTestCase {
    private func api() async throws -> API {
        let environment = ProcessInfo.processInfo.environment
        let raw = try XCTUnwrap(environment["MOSH_P2_URL"], "Run scripts/run-mosh-p2-test.sh")
        let url = try XCTUnwrap(URL(string: raw))
        XCTAssertEqual(url.host, "127.0.0.1", "Integration tests must never contact a production server")
        XCTAssertEqual(url.port, 18891)
        guard url.host == "127.0.0.1", url.port == 18891 else { throw MoshFailure.invalidResponse }
        let password = try XCTUnwrap(environment["MOSH_P2_PASSWORD"])
        let api = API(base: url)
        try await api.login(password: password)
        return api
    }

    func testRoundTripAndNativeTerminalScreenshot() async throws {
        let api = try await api()
        let status = try await api.moshStatus()
        XCTAssertTrue(status.available)
        XCTAssertEqual(status.host, "127.0.0.1")
        let suite = "MoshP2Integration." + UUID().uuidString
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
        try await until("mosh must receive a remote state", timeout: 10) { controller.state == .mosh }
        XCTAssertEqual(controller.state, .mosh)
        controller.type("echo P2_$((40+2))\r")
        try await until("The native terminal must display the remote command result", timeout: 10) {
            controller.surface?.visibleRowsText(0..<controller.surface!.terminalDimensions.rows).joined(separator: "\n").contains("P2_42") == true
        }
        controller.type("printf '\\033]2;P2-host: p2-space\\007'\r")
        try await until("OSC 2 title must reach the controller", timeout: 10) { controller.terminalTitle == "P2-host: p2-space" }
        controller.type("printf '\\033]52;c;UDJfQ09QWQ==\\007'\r")
        try await until("OSC 52 must copy through the native delegate", timeout: 10) { UIPasteboard.general.string == "P2_COPY" }
        XCTAssertEqual(controller.statusLabel, "mosh")
        let surface = try XCTUnwrap(controller.surface)
        XCTAssertGreaterThan(surface.bounds.width, 0)
        XCTAssertGreaterThan(surface.bounds.height, 0)
        XCTAssertEqual(Int(surface.font.pointSize), 15)
        controller.font(1)
        try await until("The native terminal font must follow the shortcut setting", timeout: 2) { Int(surface.font.pointSize) == 16 }
        XCTAssertEqual(defaults.integer(forKey: "steward.font"), 16)
        controller.font(-1)
        try await until("The font must return to the shared default", timeout: 2) { Int(surface.font.pointSize) == 15 }
        controller.keyboard()
        XCTAssertFalse(surface.isFirstResponder, "The keyboard button must only arm the next terminal tap")
        XCTAssertTrue(surface.becomeFirstResponder())
        XCTAssertTrue(controller.isTyping)
        controller.keyboard()
        XCTAssertFalse(surface.isFirstResponder)
        XCTAssertFalse(controller.isTyping)
        let uploadImage = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        controller.pasteImage(data: try XCTUnwrap(uploadImage.pngData()), type: "image/png")
        await controller.imageTask?.value
        XCTAssertEqual(controller.notice, String(localized: "已貼上圖片", bundle: AppLanguage.bundle))
        controller.type("\u{3}")
        let background = surface.nativeBackgroundColor
        XCTAssertEqual(background, UIColor(red: 29 / 255, green: 32 / 255, blue: 33 / 255, alpha: 1))

        let document = try XCTUnwrap(FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first)
        let acknowledgement = document.appendingPathComponent("mosh-p2-captured")
        try? FileManager.default.removeItem(at: acknowledgement)
        host.view.layoutIfNeeded()
        NSLog("P2_CAPTURE_READY")
        try await until("The runner must capture the visible native terminal", timeout: 15) {
            FileManager.default.fileExists(atPath: acknowledgement.path)
        }
        let image = try XCTUnwrap(UIImage(contentsOfFile: document.appendingPathComponent("mosh-p2.png").path))
        let cgImage = try XCTUnwrap(image.cgImage)
        let center = try XCTUnwrap(cgImage.cropping(to: CGRect(x: cgImage.width / 2, y: cgImage.height / 2, width: 1, height: 1)))
        var pixel = [UInt8](repeating: 0, count: 4)
        let bitmap = try XCTUnwrap(CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        bitmap.draw(center, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        XCTAssertEqual(Array(pixel.prefix(3)), [29, 32, 33], "The rendered background must match the web terminal theme")
        let attachment = XCTAttachment(image: image)
        attachment.name = "mosh-p2-native-terminal"
        attachment.lifetime = .keepAlways
        add(attachment)
        controller.close()
        await controller.cleanupTask?.value
        XCTAssertEqual(controller.state, .idle)
    }

    func testMissingServerFallsBackAndMoshOnlyFails() async throws {
        let api = try await api()
        let status = try await api.moshStatus()
        XCTAssertFalse(status.available)
        XCTAssertEqual(status.platform, "missing")
        let suite = "MoshP2Missing." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let controller = MoshTerminalController(defaults: defaults)
        controller.start(api: api)
        await controller.startTask?.value
        XCTAssertEqual(controller.state, .fallbackWeb)
        XCTAssertEqual(controller.failure, .missing)
        controller.connectionMethod = .moshOnly
        controller.start(api: api)
        await controller.startTask?.value
        XCTAssertEqual(controller.state, .failed)
        XCTAssertEqual(controller.failure, .missing)
        XCTAssertNotNil(controller.statusLabel)
        controller.close()
    }

    private func until(_ message: String, timeout: TimeInterval, condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(timeout))
        while ContinuousClock.now < deadline {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail(message)
        throw MoshFailure.timeout
    }
}
