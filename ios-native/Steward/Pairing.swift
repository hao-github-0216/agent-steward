import Foundation

struct PairingLink: Equatable {
    let urls: [URL]
    let code: String

    init?(url: URL) {
        guard url.scheme?.lowercased() == "agentsteward", url.host?.lowercased() == "pair",
              url.user == nil, url.password == nil, url.port == nil,
              url.path.isEmpty || url.path == "/",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let rawCode = items.first(where: { $0.name == "c" })?.value else { return nil }
        let code = PairingCode.normalize(rawCode)
        let addresses = items.filter { $0.name == "u" }.compactMap { item -> URL? in
            guard let value = item.value, let components = URLComponents(string: value),
                  ["http", "https"].contains(components.scheme?.lowercased() ?? ""),
                  components.user == nil, components.password == nil else { return nil }
            return API.normalize(value)
        }
        guard !code.isEmpty, !addresses.isEmpty else { return nil }
        self.urls = addresses
        self.code = code
    }

    init(urls: [URL], code: String) {
        self.urls = urls
        self.code = PairingCode.normalize(code)
    }
}

enum PairingCode {
    static func normalize(_ value: String) -> String {
        String(value.uppercased().filter { !$0.isWhitespace && $0 != "-" })
            .replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "I", with: "1")
            .replacingOccurrences(of: "L", with: "1")
    }

    static func display(_ value: String) -> String {
        let code = normalize(value)
        guard code.count > 4 else { return code }
        return String(code.prefix(4)) + "-" + String(code.dropFirst(4))
    }
}

enum TailscaleAddress {
    static func matches(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        let name = host.hasSuffix(".") ? String(host.dropLast()) : host
        if name.hasSuffix(".ts.net") { return true }
        let parts = name.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4, parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy { $0.isASCII && $0.isNumber } }) else { return false }
        let octets = parts.compactMap { Int($0) }
        return octets.count == 4 && octets.allSatisfy { (0...255).contains($0) }
            && octets[0] == 100 && (64...127).contains(octets[1])
    }

    static func needsGuidance(url: URL, error: Error) -> Bool {
        guard matches(url) else { return false }
        let code: URLError.Code
        if case APIError.transport(let failure) = error { code = failure.code }
        else if let failure = error as? URLError { code = failure.code }
        else { return false }
        return [.timedOut, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost,
                .notConnectedToInternet, .networkConnectionLost].contains(code)
    }
}
