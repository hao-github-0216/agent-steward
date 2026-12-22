import XCTest
import Network
@testable import Steward

@MainActor
final class BoardLiteTests: XCTestCase {
    private let defaultsKeys = ["servers", "serverURL", "currentProject", "isDemo", "faceIDLock", "mode"]
    private var savedDefaults: [String: Any] = [:]

    override func setUp() {
        super.setUp()
        for key in defaultsKeys { savedDefaults[key] = UserDefaults.standard.object(forKey: key) }
        UserDefaults.standard.set(false, forKey: "isDemo")
        UserDefaults.standard.removeObject(forKey: "currentProject")
    }

    override func tearDown() {
        for key in defaultsKeys {
            if let value = savedDefaults[key] { UserDefaults.standard.set(value, forKey: key) }
            else { UserDefaults.standard.removeObject(forKey: key) }
        }
        savedDefaults = [:]
        super.tearDown()
    }

    private var fullCard: Card {
        Card(id: "c", projectId: "p", title: "Synthetic card", agent: "pi",
             instructions: "Complete instructions 😀 END", doneCriteria: "Complete criteria END",
             column: "done", note: "Complete note END", updatedAt: "2026-01-01T00:00:00Z")
    }

    private var liteCard: Card {
        var card = fullCard
        card.lite = true
        card.instructions = nil
        card.note = nil
        card.doneCriteria = nil
        return card
    }

    private var board: Board {
        Board(projects: [Project(id: "p", name: "Synthetic project", kind: "project", status: "active")],
              cards: [liteCard], spaceInfo: ["p": SpaceInfo(panes: 1)], lite: true)
    }

    private func cache() throws -> BoardCache {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("BoardLiteTests-" + UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        return BoardCache(directory: root)
    }

    private func model(server: URL = URL(string: "http://127.0.0.1:19283/")!) throws -> AppModel {
        let model = AppModel(boardCache: try cache())
        model.setServer(server)
        model.appLock.enabled = false
        return model
    }

    func testFullCardSurvivesUnchangedLiteRefreshButNotChangedVersion() throws {
        let model = try model()
        model.cards = [fullCard]
        model.applyBoard(board)
        XCTAssertEqual(model.card("c"), fullCard)
        var changed = board
        changed.cards?[0].updatedAt = "2026-01-02T00:00:00Z"
        model.applyBoard(changed)
        XCTAssertEqual(model.card("c")?.lite, true)
        XCTAssertNil(model.card("c")?.instructions)
        model.applyBoard(Board(projects: [], cards: [], lite: true))
        XCTAssertTrue(model.cards.isEmpty)
    }

    func testSingleItemAPIsAndLiteQueryUseEscapedIdentifiers() async throws {
        let cardData = try JSONEncoder().encode(fullCard)
        let boardData = try JSONEncoder().encode(board)
        let projectData = try JSONEncoder().encode(board.projects[0])
        let server = try await LiteHTTPServer.start { request, reply in
            if request.target.hasPrefix("/api/board") { reply(200, boardData) }
            else if request.target.hasPrefix("/api/cards/") { reply(200, cardData) }
            else { reply(200, projectData) }
        }
        defer { server.stop() }
        let api = API(base: server.url)
        _ = try await api.board(lite: true, full: "project & 😀")
        _ = try await api.card(id: "card/?#")
        _ = try await api.project(id: "project/?#")
        _ = try await api.card(id: "card-with-dashes")
        _ = try await api.project(id: "project-with-dashes")
        let requests = server.requests
        let url = try XCTUnwrap(URL(string: server.url.absoluteString + String(requests[0].target.dropFirst())))
        let query = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
        XCTAssertEqual(query.first { $0.name == "lite" }?.value, "1")
        XCTAssertEqual(query.first { $0.name == "full" }?.value, "project & 😀")
        XCTAssertEqual(requests[1].target, "/api/cards/card%2F%3F%23")
        XCTAssertEqual(requests[2].target, "/api/projects/project%2F%3F%23")
        XCTAssertEqual(requests[3].target, "/api/cards/card-with-dashes")
        XCTAssertEqual(requests[4].target, "/api/projects/project-with-dashes")
    }

    func testEditingHydratesBeforePostingAndKeepsFullCardAfterRefresh() async throws {
        let cardData = try JSONEncoder().encode(fullCard)
        let boardData = try JSONEncoder().encode(board)
        let server = try await LiteHTTPServer.start { request, reply in
            if request.path == "/api/cards/c" { reply(200, cardData) }
            else if request.path == "/api/board" { reply(200, boardData) }
            else { reply(200, Data(#"{"counts":{}}"#.utf8)) }
        }
        defer { server.stop() }
        let model = try model(server: server.url)
        model.applyBoard(board)
        model.phase = .ready
        try await model.updateCardAgent("c", agent: "test-agent")
        let requests = server.requests
        XCTAssertEqual(requests.prefix(2).map { $0.method + " " + $0.path }, ["GET /api/cards/c", "POST /api/cards/c"])
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: requests[1].body) as? [String: String])
        XCTAssertEqual(body, ["agent": "test-agent"])
        XCTAssertEqual(model.card("c")?.instructions, fullCard.instructions)
        XCTAssertNil(model.card("c")?.lite)
        XCTAssertEqual(model.boardCache.load(server: server.url)?.board.cards?.first?.lite, true)
    }

    func testFailedHydrationDoesNotSubmitAnEditAndCanBeRetried() async throws {
        let server = try await LiteHTTPServer.start { _, reply in reply(503, Data(#"{"error":"synthetic unavailable"}"#.utf8)) }
        defer { server.stop() }
        let model = try model(server: server.url)
        model.applyBoard(board)
        model.phase = .ready
        do {
            try await model.updateCardAgent("c", agent: "test-agent")
            XCTFail("A lite card must not be edited after its full content failed to load")
        } catch {}
        XCTAssertEqual(server.requests.map(\.method), ["GET"])
        XCTAssertEqual(model.card("c")?.lite, true)
        await model.loadFullCard("c")
        XCTAssertTrue(model.cardLoadErrors.contains("c"))
        XCTAssertEqual(server.requests.count, 2)
    }

    func testSwitchingProjectLoadsFullStateAndFailureKeepsLiteState() async throws {
        let loaded = expectation(description: "single full project request")
        let failed = expectation(description: "failed project request")
        let full = Project(id: "p", name: "Synthetic project", kind: "project", status: "active",
                           state: ProjectState(goal: "full goal", decisions: ["full decision"]))
        let data = try JSONEncoder().encode(full)
        let server = try await LiteHTTPServer.start { request, reply in
            if request.path == "/api/projects/p" { reply(200, data); loaded.fulfill() }
            else { reply(503, Data("{}".utf8)); failed.fulfill() }
        }
        defer { server.stop() }
        let model = try model(server: server.url)
        var lite = full
        lite.stateLite = true
        lite.state?.decisions = nil
        model.allProjects = [lite, Project(id: "failed", name: "Synthetic failure", stateLite: true)]
        model.phase = .ready
        model.switchProject("p", fromWeb: true)
        await fulfillment(of: [loaded], timeout: 5)
        let completed = expectation(description: "full project applied")
        let observation = Task {
            while model.project("p")?.stateLite == true, !Task.isCancelled { await Task.yield() }
            completed.fulfill()
        }
        await fulfillment(of: [completed], timeout: 5)
        observation.cancel()
        XCTAssertEqual(model.project("p")?.state?.decisions, ["full decision"])
        model.switchProject("failed", fromWeb: true)
        await fulfillment(of: [failed], timeout: 5)
        XCTAssertEqual(model.project("failed")?.stateLite, true)
        XCTAssertNil(model.lastError)
    }

    func testCacheRoundTripProtectionDeletionAndServerIsolation() throws {
        let directory = try cache().directory
        var writeOptions: Data.WritingOptions?
        let cache = BoardCache(directory: directory) { data, url, options in
            writeOptions = options
            try data.write(to: url, options: options)
        }
        let first = URL(string: "http://127.0.0.1:19283/")!
        let second = URL(string: "http://127.0.0.1:19284/")!
        let savedAt = Date(timeIntervalSince1970: 1_000)
        try cache.save(board: board, currentProjectId: "p", server: first, savedAt: savedAt)
        let entry = try XCTUnwrap(cache.load(server: first))
        XCTAssertEqual(entry.board.cards, board.cards)
        XCTAssertEqual(entry.currentProjectId, "p")
        XCTAssertEqual(entry.savedAt, savedAt)
        XCTAssertNil(cache.load(server: second))
        XCTAssertNotEqual(cache.fileURL(for: first), cache.fileURL(for: second))
        XCTAssertEqual(cache.fileURL(for: first).lastPathComponent.count, 69)
        XCTAssertEqual(writeOptions, [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try cache.save(board: Board(projects: [], lite: true), currentProjectId: nil, server: second)
        try cache.remove(server: first)
        XCTAssertNil(cache.load(server: first))
        XCTAssertNotNil(cache.load(server: second))
        try cache.remove(server: first)
        try Data("not JSON".utf8).write(to: cache.fileURL(for: first))
        XCTAssertNil(cache.load(server: first))
    }

    func testCacheIsNotShownWhenAppLockNeedsUnlockingOrInDemo() throws {
        let model = try model()
        let server = try XCTUnwrap(model.server)
        try model.boardCache.save(board: board, currentProjectId: "p", server: server)
        model.appLock.enabled = true
        model.appLock.reset()
        model.restoreCachedBoard()
        XCTAssertFalse(model.showingCachedBoard)
        XCTAssertTrue(model.cards.isEmpty)
        model.appLock.didUnlock()
        model.restoreCachedBoard()
        XCTAssertTrue(model.showingCachedBoard)
        XCTAssertEqual(model.currentProjectId, "p")
        model.enterDemo()
        model.restoreCachedBoard()
        XCTAssertFalse(model.showingCachedBoard)
        model.leaveDemo()
    }

    func testCachedMemoryClearsForEveryNonReadyDestination() throws {
        let model = try model()
        let server = try XCTUnwrap(model.server)
        try model.boardCache.save(board: board, currentProjectId: "p", server: server)
        let phases: [AppModel.Phase] = [.needPassword("synthetic"), .locked, .offline("synthetic"), .setup]
        for phase in phases {
            model.phase = .checking
            model.restoreCachedBoard()
            XCTAssertTrue(model.showingCachedBoard)
            model.phase = phase
            XCTAssertFalse(model.showingCachedBoard)
            XCTAssertTrue(model.cards.isEmpty)
            XCTAssertTrue(model.allProjects.isEmpty)
            XCTAssertTrue(model.spaces.isEmpty)
            XCTAssertNil(model.currentProjectId)
        }
        model.phase = .checking
        model.restoreCachedBoard()
        model.phase = .ready
        XCTAssertFalse(model.showingCachedBoard)
        XCTAssertEqual(model.cards.count, 1)
    }

    func testNeedLoginAndRemovingOrForgettingServerDeleteItsCache() throws {
        let model = try model()
        let server = try XCTUnwrap(model.server)
        for action in ["needLogin", "remove", "forget"] {
            model.setServer(server)
            model.appLock.enabled = false
            try model.boardCache.save(board: board, currentProjectId: "p", server: server)
            model.restoreCachedBoard()
            switch action {
            case "needLogin": NotificationCenter.default.post(name: .stewardAPINeedLogin, object: server)
            case "remove": try model.removeServer(server)
            default: model.forgetServer()
            }
            XCTAssertNil(model.boardCache.load(server: server), action)
            XCTAssertFalse(model.showingCachedBoard, action)
            XCTAssertTrue(model.cards.isEmpty, action)
        }
    }

    func testConnectSendsIndependentRequestsBeforeAnyBoardResponse() async throws {
        let arrived = expectation(description: "board, worktree counts and current requested concurrently")
        let data = try JSONEncoder().encode(board)
        var pending: [(Int, Data) -> Void] = []
        let server = try await LiteHTTPServer.start { request, reply in
            switch request.path {
            case "/api/auth/status": reply(200, Data(#"{"authed":true,"unlocked":true}"#.utf8))
            case "/api/board", "/api/worktree-counts", "/api/current":
                let response = request.path == "/api/board" ? data : Data((request.path == "/api/current" ? #"{"project":"p"}"# : #"{"counts":{}}"#).utf8)
                pending.append { _, _ in reply(200, response) }
                if pending.count == 3 {
                    arrived.fulfill()
                    for finish in pending { finish(200, Data()) }
                }
            case "/api/agents": reply(200, Data(#"{"agents":[]}"#.utf8))
            default: reply(404, Data("{}".utf8))
            }
        }
        defer { server.stop() }
        let model = try model(server: server.url)
        let connection = Task { await model.connect() }
        await fulfillment(of: [arrived], timeout: 5)
        await connection.value
        model.stopEvents()
        XCTAssertEqual(model.phase, .ready)
        XCTAssertEqual(model.currentProjectId, "p")
        XCTAssertNotNil(model.boardCache.load(server: server.url))
    }

    func testLiteBoardDecodesOmittedDoneFieldsAndPartialProjectState() throws {
        let json = #"""
        {"lite":true,"projects":[{"id":"p","name":"Synthetic project","stateLite":true,"state":{"goal":"短目標 😀","nextSteps":["next"],"updatedAt":"2026-01-01"}}],
         "cards":[{"id":"c","projectId":"p","title":"Synthetic done","column":"done","lite":true}]}
        """#
        let board = try JSONDecoder().decode(Board.self, from: Data(json.utf8))
        XCTAssertEqual(board.lite, true)
        XCTAssertEqual(board.projects.first?.stateLite, true)
        XCTAssertNil(board.projects.first?.state?.recent)
        XCTAssertEqual(board.cards?.first?.lite, true)
        XCTAssertNil(board.cards?.first?.instructions)
        XCTAssertNil(board.cards?.first?.note)
        XCTAssertNil(board.cards?.first?.doneCriteria)
    }

    func testFullBoardFromOlderServersDecodesWithoutLiteFlags() throws {
        let json = #"""
        {"projects":[{"id":"p","name":"Synthetic project","state":{"goal":"goal","decisions":["decision"],"recent":[{"summary":"recent"}]}}],
         "cards":[{"id":"c","projectId":"p","title":"Synthetic card","column":"proposed","instructions":"full instructions","note":"full note","doneCriteria":"full criteria"}]}
        """#
        let board = try JSONDecoder().decode(Board.self, from: Data(json.utf8))
        XCTAssertNil(board.lite)
        XCTAssertNil(board.projects.first?.stateLite)
        XCTAssertEqual(board.projects.first?.state?.decisions, ["decision"])
        XCTAssertNil(board.cards?.first?.lite)
        XCTAssertEqual(board.cards?.first?.instructions, "full instructions")
        XCTAssertEqual(board.cards?.first?.note, "full note")
        XCTAssertEqual(board.cards?.first?.doneCriteria, "full criteria")
    }

    func testLiteBoardCanIncludeOneFullProject() throws {
        let json = #"""
        {"lite":true,"projects":[{"id":"p","name":"Synthetic project","state":{"progress":"full progress","decisions":["full decision"]}}],"cards":[]}
        """#
        let board = try JSONDecoder().decode(Board.self, from: Data(json.utf8))
        XCTAssertEqual(board.lite, true)
        XCTAssertNil(board.projects.first?.stateLite)
        XCTAssertEqual(board.projects.first?.state?.decisions, ["full decision"])
    }
}

private final class LiteHTTPServer: @unchecked Sendable {
    struct Request {
        var method: String
        var target: String
        var body: Data
        var path: String { String(target.split(separator: "?", maxSplits: 1)[0]) }
    }

    typealias Reply = (Int, Data) -> Void
    private let listener: NWListener
    private let queue = DispatchQueue(label: "BoardLiteTests.HTTP")
    private let handler: (Request, @escaping Reply) -> Void
    private var received: [Request] = []
    private var connections: [NWConnection] = []
    var requests: [Request] { queue.sync { received } }
    var url: URL { URL(string: "http://127.0.0.1:\(listener.port!.rawValue)/")! }

    private init(handler: @escaping (Request, @escaping Reply) -> Void) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        self.handler = handler
    }

    static func start(handler: @escaping (Request, @escaping Reply) -> Void) async throws -> LiteHTTPServer {
        let server = try LiteHTTPServer(handler: handler)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            var resumed = false
            server.listener.stateUpdateHandler = { state in
                guard !resumed else { return }
                if case .ready = state { resumed = true; continuation.resume() }
                else if case .failed(let error) = state { resumed = true; continuation.resume(throwing: error) }
            }
            server.listener.newConnectionHandler = { connection in
                server.connections.append(connection)
                connection.start(queue: server.queue)
                server.read(connection, buffered: Data())
            }
            server.listener.start(queue: server.queue)
        }
        return server
    }

    func stop() {
        queue.sync {
            listener.cancel()
            for connection in connections { connection.cancel() }
            connections = []
        }
    }

    private func read(_ connection: NWConnection, buffered: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, complete, error in
            guard let self else { return }
            var buffer = buffered
            if let data { buffer.append(data) }
            if let boundary = buffer.range(of: Data("\r\n\r\n".utf8)) {
                let header = String(decoding: buffer[..<boundary.lowerBound], as: UTF8.self)
                let lines = header.components(separatedBy: "\r\n")
                let first = lines[0].split(separator: " ")
                let length = lines.first { $0.lowercased().hasPrefix("content-length:") }
                    .flatMap { Int($0.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)) } ?? 0
                if first.count >= 2, buffer.count - boundary.upperBound >= length {
                    let request = Request(method: String(first[0]), target: String(first[1]),
                                          body: Data(buffer[boundary.upperBound...].prefix(length)))
                    received.append(request)
                    handler(request) { status, body in
                        var response = Data("HTTP/1.1 \(status) Test\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8)
                        response.append(body)
                        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
                    }
                    return
                }
            }
            if !complete, error == nil, buffer.count < 1_048_576 { self.read(connection, buffered: buffer) }
            else { connection.cancel() }
        }
    }
}
