import Foundation
import Observation

struct RememberedServer: Codable, Equatable, Identifiable {
    let url: URL
    var name: String
    var lastUsed: Date
    var id: URL { url }
}

@Observable
final class ServerStore {
    private let defaults: UserDefaults
    private(set) var servers: [RememberedServer]
    private(set) var current: URL?

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        servers = defaults.data(forKey: "servers").flatMap { try? decoder.decode([RememberedServer].self, from: $0) } ?? []
        current = defaults.string(forKey: "serverURL").flatMap(API.normalize)
        if let current, !servers.contains(where: { $0.url == current }), current.host != DemoData.baseURL.host {
            servers.append(RememberedServer(url: current, name: current.host ?? current.absoluteString, lastUsed: .now))
            persist()
        }
    }

    func use(_ url: URL, now: Date = .now) {
        guard let url = API.normalize(url.absoluteString) else { return }
        if let index = servers.firstIndex(where: { $0.url == url }) {
            servers[index].lastUsed = now
        } else {
            servers.append(RememberedServer(url: url, name: url.host ?? url.absoluteString, lastUsed: now))
        }
        servers.sort { $0.lastUsed > $1.lastUsed }
        current = url
        defaults.set(url.absoluteString, forKey: "serverURL")
        persist()
    }

    func rename(_ url: URL, to name: String) {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let index = servers.firstIndex(where: { $0.url == url }) else { return }
        servers[index].name = name
        persist()
    }

    func remove(_ url: URL) {
        servers.removeAll { $0.url == url }
        if current == url {
            current = nil
            defaults.removeObject(forKey: "serverURL")
        }
        persist()
    }

    private func persist() {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        if let data = try? encoder.encode(servers) { defaults.set(data, forKey: "servers") }
    }
}
