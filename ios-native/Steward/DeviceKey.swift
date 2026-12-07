import Foundation
import LocalAuthentication
import Security

/// 每個管家各自保留一把 P-256 私鑰，伺服器只取得公鑰。
final class DeviceKey {
    private let tag: Data
    private let defaults: UserDefaults
    private let idKey: String
    private var createdKey: SecKey?

    #if DEBUG && targetEnvironment(simulator)
    var useUnprotectedKeyForTesting = Biometrics.isFake
    #endif

    init(server: URL, defaults: UserDefaults = .standard) {
        let host = server.host?.lowercased() ?? ""
        let port = server.port ?? (server.scheme == "http" ? 80 : 443)
        tag = Data("agent-steward.device-key.\(host):\(port)".utf8)
        idKey = "agent-steward.device-id.\(server.absoluteString)"
        self.defaults = defaults
    }

    var registeredID: String? {
        get { defaults.string(forKey: idKey) }
        set { defaults.set(newValue, forKey: idKey) }
    }

    private var query: [String: Any] {
        [kSecClass as String: kSecClassKey,
         kSecAttrApplicationTag as String: tag,
         kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
         kSecAttrKeyClass as String: kSecAttrKeyClassPrivate]
    }

    var exists: Bool {
        var query = query
        query[kSecReturnAttributes as String] = true
        let context = LAContext()
        context.interactionNotAllowed = true
        query[kSecUseAuthenticationContext as String] = context
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        return status == errSecSuccess || status == errSecInteractionNotAllowed
    }

    func create() throws {
        guard !exists else { return }
        var privateAttributes: [String: Any] = [
            kSecAttrIsPermanent as String: true,
            kSecAttrApplicationTag as String: tag
        ]
        var requirePresence = true
        #if DEBUG && targetEnvironment(simulator)
        requirePresence = !useUnprotectedKeyForTesting
        #endif
        if requirePresence {
            var error: Unmanaged<CFError>?
            guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                              [.privateKeyUsage, .userPresence], &error) else {
                throw error?.takeRetainedValue() as Error? ?? KeyError.unavailable
            }
            privateAttributes[kSecAttrAccessControl as String] = access
        } else {
            privateAttributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }
        var attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecPrivateKeyAttrs as String: privateAttributes
        ]
        #if !targetEnvironment(simulator)
        attributes[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave
        #endif
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
            throw error?.takeRetainedValue() as Error? ?? KeyError.unavailable
        }
        createdKey = key
    }

    private func load(context: LAContext? = nil) throws -> SecKey {
        var query = query
        query[kSecReturnRef as String] = true
        let context = context ?? LAContext()
        context.localizedReason = String(localized: "解鎖專案管家", bundle: AppLanguage.bundle)
        query[kSecUseAuthenticationContext as String] = context
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let result else { throw KeyError.keychain(status) }
        return result as! SecKey
    }

    func publicKeyX963() throws -> Data {
        let key = try createdKey ?? load()
        guard let publicKey = SecKeyCopyPublicKey(key) else { throw KeyError.unavailable }
        var error: Unmanaged<CFError>?
        guard let data = SecKeyCopyExternalRepresentation(publicKey, &error) as Data? else {
            throw error?.takeRetainedValue() as Error? ?? KeyError.unavailable
        }
        return data
    }

    static func loginMessage(challenge: String, id: String) -> Data {
        Data("steward-device-login\n\(challenge)\n\(id)".utf8)
    }

    func sign(challenge: String, id: String, context: LAContext) throws -> Data {
        let key = try load(context: context)
        var error: Unmanaged<CFError>?
        guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256,
                                                   Self.loginMessage(challenge: challenge, id: id) as CFData, &error) as Data? else {
            throw error?.takeRetainedValue() as Error? ?? KeyError.unavailable
        }
        return signature
    }

    func delete() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeyError.keychain(status) }
        createdKey = nil
        registeredID = nil
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    enum KeyError: LocalizedError {
        case unavailable
        case keychain(OSStatus)

        var errorDescription: String? {
            String(localized: "無法使用裝置金鑰，請輸入管家密碼", bundle: AppLanguage.bundle)
        }
    }
}
