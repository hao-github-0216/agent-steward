import Foundation
import CryptoKit

struct BoardCache {
    struct Entry: Codable {
        var board: Board
        var currentProjectId: String?
        var savedAt: Date
    }

    let directory: URL
    private let write: (Data, URL, Data.WritingOptions) throws -> Void

    init(directory: URL? = nil, write: @escaping (Data, URL, Data.WritingOptions) throws -> Void = { data, url, options in
        try data.write(to: url, options: options)
    }) {
        self.write = write
        self.directory = directory ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("board-cache", isDirectory: true)
    }

    func fileURL(for server: URL) -> URL {
        let normalized = API.normalize(server.absoluteString) ?? server
        let digest = SHA256.hash(data: Data(normalized.absoluteString.utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(name + ".json")
    }

    func save(board: Board, currentProjectId: String?, server: URL, savedAt: Date = .now) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let entry = Entry(board: board, currentProjectId: currentProjectId, savedAt: savedAt)
        let data = try JSONEncoder().encode(entry)
        try write(data, fileURL(for: server), [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func load(server: URL) -> Entry? {
        guard let data = try? Data(contentsOf: fileURL(for: server)) else { return nil }
        return try? JSONDecoder().decode(Entry.self, from: data)
    }

    func remove(server: URL) throws {
        let file = fileURL(for: server)
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        try FileManager.default.removeItem(at: file)
    }
}
