import Foundation
import LocalAuthentication
import Observation

@MainActor
protocol BiometricGate {
    var unlockTitle: String { get }
    func authenticate() async throws -> LAContext
}

@MainActor
struct SystemBiometricGate: BiometricGate {
    var unlockTitle: String {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        switch context.biometryType {
        case .faceID: return String(localized: "用 Face ID 解鎖", bundle: AppLanguage.bundle)
        case .touchID: return String(localized: "用 Touch ID 解鎖", bundle: AppLanguage.bundle)
        case .opticID: return String(localized: "用 Optic ID 解鎖", bundle: AppLanguage.bundle)
        default: return String(localized: "用裝置密碼解鎖", bundle: AppLanguage.bundle)
        }
    }

    func authenticate() async throws -> LAContext {
        let context = LAContext()
        let success = try await context.evaluatePolicy(.deviceOwnerAuthentication,
                                                       localizedReason: String(localized: "解鎖專案管家", bundle: AppLanguage.bundle))
        guard success else { throw LAError(.authenticationFailed) }
        return context
    }
}

enum Biometrics {
    static var isFake: Bool {
        #if DEBUG && targetEnvironment(simulator)
        return ["success", "cancel"].contains(UserDefaults.standard.string(forKey: "fakeBiometrics") ?? "")
        #else
        return false
        #endif
    }

    @MainActor static func makeGate() -> any BiometricGate {
        #if DEBUG && targetEnvironment(simulator)
        if isFake { return FakeBiometricGate() }
        #endif
        return SystemBiometricGate()
    }
}

#if DEBUG && targetEnvironment(simulator)
@MainActor
private struct FakeBiometricGate: BiometricGate {
    var unlockTitle: String { String(localized: "用 Face ID 解鎖", bundle: AppLanguage.bundle) }

    func authenticate() async throws -> LAContext {
        let delay = max(0.05, UserDefaults.standard.double(forKey: "fakeBiometricsDelay"))
        try await Task.sleep(for: .seconds(delay))
        if UserDefaults.standard.string(forKey: "fakeBiometrics") == "cancel" { throw LAError(.userCancel) }
        return LAContext()
    }
}
#endif

@MainActor
@Observable
final class AppLock {
    private let defaults: UserDefaults
    let gate: any BiometricGate
    private var storedEnabled: Bool {
        didSet { defaults.set(storedEnabled, forKey: "faceIDLock") }
    }
    private var demoEnabled = true
    var isDemo = false
    private var unlockedOnce = false
    private var backgroundAt: Date?
    private(set) var backgroundRevision = 0

    var enabled: Bool {
        get { isDemo ? demoEnabled : storedEnabled }
        set {
            if isDemo { demoEnabled = newValue }
            else { storedEnabled = newValue }
        }
    }

    init(defaults: UserDefaults = .standard, gate: (any BiometricGate)? = nil) {
        self.defaults = defaults
        storedEnabled = defaults.object(forKey: "faceIDLock") == nil ? true : defaults.bool(forKey: "faceIDLock")
        self.gate = gate ?? Biometrics.makeGate()
    }

    func shouldLock(now: Date = .now) -> Bool {
        guard enabled, !isDemo else { return false }
        if !unlockedOnce { return true }
        var lockAfterSeconds: TimeInterval = 60
        #if DEBUG
        let override = defaults.double(forKey: "lockAfterSeconds")
        if override > 0 { lockAfterSeconds = override }
        #endif
        return backgroundAt.map { now.timeIntervalSince($0) > lockAfterSeconds } ?? false
    }

    func didEnterBackground(now: Date = .now) {
        backgroundRevision += 1
        backgroundAt = now
    }

    @discardableResult
    func didBecomeActive(now: Date = .now) -> Bool {
        let needsLock = shouldLock(now: now)
        if needsLock { unlockedOnce = false }
        backgroundAt = nil
        return needsLock
    }

    func didUnlock() {
        unlockedOnce = true
        backgroundAt = nil
    }

    func reset() {
        unlockedOnce = false
        backgroundAt = nil
    }
}
