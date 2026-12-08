#if DEBUG
import CryptoKit
import Foundation
import PDFKit
import PencilKit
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
    private static let pdfProjectID = "pdf-lock-fixture"
    static var inkEnabled: Bool { enabled && UserDefaults.standard.bool(forKey: "pdfInkFixture") }
    private static var inkGets = 0
    private static var inkPosts = 0
    private static var inkReplaced = 0
    private static var rawAfterInk = false
    private static var pdfData: Data = {
        if inkEnabled { return PDFInkFixture.make() }
        let size = CGSize(width: 612, height: 792)
        return UIGraphicsPDFRenderer(bounds: CGRect(origin: .zero, size: size)).pdfData { context in
            for page in 1...5 {
                context.beginPage()
                UIColor.white.setFill()
                context.fill(CGRect(origin: .zero, size: size))
                ("Reading PDF page \(page)" as NSString).draw(at: CGPoint(x: 36, y: 36),
                    withAttributes: [.font: UIFont.systemFont(ofSize: 24), .foregroundColor: UIColor.black])
                for line in 1...24 {
                    ("Page \(page), reading row \(line)" as NSString).draw(at: CGPoint(x: 36, y: 90 + line * 24),
                        withAttributes: [.font: UIFont.systemFont(ofSize: 16), .foregroundColor: UIColor.black])
                }
            }
        }
    }()
    private static var pdfHash: String { SHA256.hash(data: pdfData).map { String(format: "%02x", $0) }.joined() }
    private static let readingText = (1...500).map {
        String(format: "Reading line %03d", $0) + " — " + String(repeating: "read horizontally ", count: 8)
    }.joined(separator: "\n")
    private static let readingMarkdown = "Reading first paragraph.\n\n" + (1...60).map { section in
        let title = section == 30 ? "Reading middle heading" : "Reading section \(section)"
        let paragraphs = (1...3).map { "Paragraph \(section).\($0). " + String(repeating: "A long document remembers where you were reading. ", count: 3) }
        return "## \(title)\n\n" + paragraphs.joined(separator: "\n\n")
    }.joined(separator: "\n\n")

    // 只有明確開啟 PDF 測試專案時，才在看板和目前專案加入它。
    private static var pdfProjectEnabled: Bool {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-openURL"), index + 1 < arguments.count,
              let url = URL(string: arguments[index + 1]) else { return false }
        return url.scheme == "agentsteward" && url.host == "project" && url.pathComponents.dropFirst().first == pdfProjectID
    }

    private static func pdfQuery(_ request: URLRequest, _ name: String) -> String? {
        request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?
            .queryItems?.first { $0.name == name }?.value
    }

    static func rawPDF(for request: URLRequest) -> Data? {
        guard request.httpMethod == "GET", request.url?.path == "/api/code/\(pdfProjectID)/raw",
              pdfQuery(request, "path") == "notes.pdf" else { return nil }
        lock.lock()
        defer { lock.unlock() }
        if inkEnabled, inkGets > 0 {
            rawAfterInk = true
            DispatchQueue.main.async { NotificationCenter.default.post(name: didChange, object: nil) }
        }
        return pdfData
    }

    static func inkMarkupData() -> Data { PDFInkFixture.make() }

    static var inkState: String {
        guard inkEnabled else { return "" }
        lock.lock()
        defer { lock.unlock() }
        let saved = (try? Data(contentsOf: PDFInkFixture.savedURL)) ?? pdfData
        let snapshot = PDFInkFixture.snapshot(saved)
        let state: [String: Any] = [
            "valid": snapshot != nil, "image": snapshot?.image ?? false, "stroke": snapshot?.stroke ?? false,
            "akPreserved": snapshot?.ak == PDFInkFixture.ak, "rectPreserved": snapshot?.rect == PDFInkFixture.rect,
            "markerOnAnnotation": snapshot?.markerOnAnnotation ?? false,
            "marker": snapshot?.marker == snapshot?.akHash && snapshot != nil,
            "pending": snapshot.map { $0.marker == $0.akHash ? 0 : 1 } ?? -1,
            "get": inkGets, "post": inkPosts, "replaced": inkReplaced, "rawAfterInk": rawAfterInk
        ]
        return (try? String(data: JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), encoding: .utf8)) ?? ""
    }

    private static func pdfResponse(for request: URLRequest, body: Data?) -> (Int, [String: Any])? {
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        if pdfProjectEnabled {
            switch (method, path) {
            case ("GET", "/api/board"):
                return (200, ["projects": [["id": pdfProjectID, "name": pdfProjectID, "root": "/fixture/\(pdfProjectID)", "kind": "project", "status": "active"]], "cards": [], "spaceInfo": [:]])
            case ("GET", "/api/current"): return (200, ["project": pdfProjectID, "source": "fixture"])
            case ("PUT", "/api/current"): return (200, ["ok": true])
            default: break
            }
        }
        guard path.hasPrefix("/api/code/\(pdfProjectID)/") else { return nil }
        lock.lock()
        defer { lock.unlock() }
        let operation = String(path.dropFirst("/api/code/\(pdfProjectID)/".count))
        switch (method, operation) {
        case ("GET", "tree"):
            let entries: [[String: Any]] = (pdfQuery(request, "dir") ?? "").isEmpty
                ? [["name": "notes.pdf", "rel": "notes.pdf", "type": "file", "size": pdfData.count],
                   ["name": "reading.txt", "rel": "reading.txt", "type": "file", "size": readingText.utf8.count],
                   ["name": "reading.md", "rel": "reading.md", "type": "file", "size": readingMarkdown.utf8.count]] : []
            return (200, ["entries": entries])
        case ("GET", "file") where pdfQuery(request, "path") == "notes.pdf":
            return (200, ["path": "notes.pdf", "name": "notes.pdf", "kind": "pdf", "size": pdfData.count, "hash": pdfHash, "readonly": false, "fromTex": false])
        case ("GET", "file") where ["reading.txt", "reading.md"].contains(pdfQuery(request, "path") ?? ""):
            let name = pdfQuery(request, "path") ?? "reading.txt"
            let content = name == "reading.txt" ? readingText : readingMarkdown
            return (200, ["path": name, "name": name, "kind": "text", "content": content,
                          "size": content.utf8.count, "hash": "reading-\(name)-1", "readonly": true])
        case ("POST", "stamps"):
            let input = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let paths = input?["paths"] as? [String] ?? []
            var stamps: [String: Any] = [:]
            for path in paths {
                if path == "notes.pdf" { stamps[path] = ["hash": pdfHash] }
                else if ["reading.txt", "reading.md"].contains(path) { stamps[path] = ["hash": "reading-\(path)-1"] }
                else { stamps[path] = ["gone": true] }
            }
            return (200, stamps)
        case ("PUT", "pdf") where pdfQuery(request, "path") == "notes.pdf":
            if UserDefaults.standard.bool(forKey: "settingsFixtureFailure") { return (500, ["error": "fixture-write-failed"]) }
            guard let body, PDFDocument(data: body) != nil else { return (400, ["error": "invalid-pdf"]) }
            pdfData = body
            if inkEnabled { try? pdfData.write(to: PDFInkFixture.savedURL, options: .atomic) }
            return (200, ["hash": pdfHash])
        case ("GET", "pdf-ink") where pdfQuery(request, "path") == "notes.pdf":
            inkGets += 1
            if UserDefaults.standard.string(forKey: "pdfInkFixtureFailure") == "get" { return (500, ["error": "fixture-ink-list-failed"]) }
            guard inkEnabled, let snapshot = PDFInkFixture.snapshot(pdfData), snapshot.marker != snapshot.akHash else {
                return (200, ["hash": pdfHash, "items": [], "legacyText": 0])
            }
            return (200, ["hash": pdfHash, "legacyText": 0, "items": [["ref": "4 0", "page": 1,
                "pageBox": ["x": 0, "y": 0, "width": 320, "height": 240],
                "rect": snapshot.rect, "ak": snapshot.ak, "akHash": snapshot.akHash]]])
        case ("POST", "pdf-ink") where pdfQuery(request, "path") == "notes.pdf":
            inkPosts += 1
            if UserDefaults.standard.string(forKey: "pdfInkFixtureFailure") == "post" { return (500, ["error": "fixture-ink-write-failed"]) }
            guard pdfQuery(request, "baseHash") == pdfHash else { return (409, ["error": "fixture-conflict", "disk": ["hash": pdfHash]]) }
            struct Payload: Decodable { var items: [PDFInkVectorItem] }
            guard let body, let payload = try? JSONDecoder().decode(Payload.self, from: body) else { return (400, ["error": "fixture-invalid-items"]) }
            guard inkEnabled, let snapshot = PDFInkFixture.snapshot(pdfData), snapshot.marker != snapshot.akHash,
                  let item = payload.items.first(where: { $0.ref == "4 0" && $0.akHash == snapshot.akHash && !$0.runs.isEmpty }) else {
                return (200, ["hash": pdfHash, "replaced": 0, "text": 0])
            }
            pdfData = PDFInkFixture.make(vector: item)
            do { try pdfData.write(to: PDFInkFixture.savedURL, options: .atomic) }
            catch { return (500, ["error": "fixture-file-write-failed"]) }
            inkReplaced += 1
            return (200, ["hash": pdfHash, "replaced": 1, "text": 0])
        default: return nil
        }
    }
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
        if inkEnabled { try? FileManager.default.removeItem(at: PDFInkFixture.savedURL) }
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
        if let response = pdfResponse(for: request, body: body) { return response }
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
        let code: Int
        let body: Data
        let contentType: String
        if let pdf = SettingsFixture.rawPDF(for: request) {
            code = 200
            body = pdf
            contentType = "application/pdf"
        } else {
            let (status, object) = SettingsFixture.response(for: request, body: data)
            code = status
            guard let json = try? JSONSerialization.data(withJSONObject: object) else {
                client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse)); return
            }
            body = json
            contentType = "application/json"
        }
        if code == 200, request.httpMethod == "POST",
           ["/api/auth/login", "/api/auth/device/login"].contains(request.url?.path ?? "") {
            SettingsFixture.saveSessionCookie()
        }
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": contentType]) else {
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
    @State private var inkState = SettingsFixture.inkState
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(receipt).font(.caption2).lineLimit(2)
                .accessibilityIdentifier("fixture-last-put")
            Text(verbatim: String(retiredCalls)).font(.caption2)
                .accessibilityIdentifier("fixture-retired-update-calls")
            Text(verbatim: deviceState).font(.caption2)
                .accessibilityIdentifier("fixture-device-state")
            if SettingsFixture.inkEnabled {
                Text(verbatim: inkState).font(.caption2)
                    .accessibilityIdentifier("fixture-pdf-ink")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(6).background(.thinMaterial)
        .onReceive(NotificationCenter.default.publisher(for: SettingsFixture.didChange)) { _ in
            receipt = SettingsFixture.lastWrite
            retiredCalls = SettingsFixture.retiredUpdateCalls
            deviceState = SettingsFixture.deviceState
            inkState = SettingsFixture.inkState
        }
    }
}

@objc(StewardPDFInkUIArchive)
private final class PDFInkUIArchive: NSObject, NSCoding {
    let drawing: PKDrawing
    init(_ drawing: PKDrawing) { self.drawing = drawing }
    required init?(coder: NSCoder) { return nil }
    func encode(with coder: NSCoder) {
        coder.encode(drawing.dataRepresentation(), forKey: "drawing")
        coder.encode(NSMutableDictionary(dictionary: ["Width": 320, "Height": 240]), forKey: "drawingSize")
        coder.encode("{{40, 60}, {240, 120}}", forKey: "rectangle")
    }
}

private enum PDFInkFixture {
    static let rect: [Double] = [40, 60, 280, 180]
    static let savedURL = FileManager.default.temporaryDirectory.appendingPathComponent("pdf-ink-fixture-saved.pdf")
    private static let drawing: PKDrawing = {
        let points = [CGPoint(x: 50, y: 150), CGPoint(x: 100, y: 80), CGPoint(x: 160, y: 145), CGPoint(x: 270, y: 90)]
            .enumerated().map { index, point in
                PKStrokePoint(location: point, timeOffset: Double(index) * 0.1,
                              size: CGSize(width: 4, height: 4), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
            }
        return PKDrawing(strokes: [PKStroke(ink: PKInk(.pen, color: .black),
            path: PKStrokePath(controlPoints: points, creationDate: Date(timeIntervalSince1970: 0)))])
    }()
    static let ak: String = {
        let archive = NSKeyedArchiver(requiringSecureCoding: false)
        archive.setClassName("AKInkAnnotation2", for: PDFInkUIArchive.self)
        archive.encode(PDFInkUIArchive(drawing), forKey: NSKeyedArchiveRootObjectKey)
        archive.finishEncoding()
        return archive.encodedData.base64EncodedString()
    }()
    private static let raster: Data = {
        let image = drawing.image(from: CGRect(x: 40, y: 60, width: 240, height: 120), scale: 0.1)
        var rgba = [UInt8](repeating: 255, count: 24 * 12 * 4)
        rgba.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(data: bytes.baseAddress, width: 24, height: 12, bitsPerComponent: 8,
                bytesPerRow: 24 * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
                let image = image.cgImage else { return }
            context.setFillColor(UIColor.white.cgColor)
            context.fill(CGRect(x: 0, y: 0, width: 24, height: 12))
            context.draw(image, in: CGRect(x: 0, y: 0, width: 24, height: 12))
        }
        return Data(stride(from: 0, to: rgba.count, by: 4).flatMap { Array(rgba[$0..<$0 + 3]) })
    }()

    static func make(vector: PDFInkVectorItem? = nil) -> Data {
        func stream(_ dictionary: String, _ bytes: Data) -> Data {
            Data("<< \(dictionary) /Length \(bytes.count) >>\nstream\n".utf8) + bytes + Data("\nendstream".utf8)
        }
        func path(_ points: [Double]) -> String {
            guard points.count >= 2 else { return "" }
            var lines = ["\(points[0]) \(points[1]) m"]
            for index in stride(from: 2, to: points.count, by: 2) { lines.append("\(points[index]) \(points[index + 1]) l") }
            if points.count == 2 { lines.append("\(points[0]) \(points[1]) l") }
            return lines.joined(separator: "\n")
        }
        var content = "q 240 0 0 120 40 60 cm /Im0 Do Q\n"
        var resources = "/XObject << /Im0 6 0 R >>"
        if let vector {
            var lines = ["1 J 1 j"]
            var states: [String] = []
            for (index, run) in vector.runs.enumerated() {
                lines.append("q")
                if let clip = run.clip, let polygons = vector.clip, polygons.indices.contains(clip) {
                    lines += [path(polygons[clip]), "h W n"]
                }
                if run.alpha < 1 {
                    states.append("/GS\(index) << /Type /ExtGState /CA \(run.alpha) >>")
                    lines.append("/GS\(index) gs")
                }
                lines += [run.rgb.map(String.init(describing:)).joined(separator: " ") + " RG",
                          "\(run.width) w", path(run.points), "S", "Q"]
            }
            content = lines.joined(separator: "\n") + "\n"
            resources = "/ExtGState << \(states.joined(separator: " ")) >>"
        }
        // 跟管家一樣把記號放在外觀裡;標註本身多了欄位,Apple 標示就不能再編輯手寫
        let marker = vector.map { " /StewardVector (\($0.akHash))" } ?? ""
        let objects: [Data] = [
            Data("<< /Type /Catalog /Pages 2 0 R >>".utf8),
            Data("<< /Type /Pages /Kids [3 0 R] /Count 1 >>".utf8),
            Data("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 240] /Resources << >> /Annots [4 0 R] /Contents 7 0 R >>".utf8),
            Data("<< /Type /Annot /Subtype /Stamp /Rect [40 60 280 180] /F 4 /T (Synthetic fixture) /M (D:20260101000000Z) /AP << /N 5 0 R >> /AAPL:AKExtras << /AAPL:AKAnnotationV2 (\(ak)) >> >>".utf8),
            stream("/Type /XObject /Subtype /Form /BBox [40 60 280 180] /Matrix [1 0 0 1 0 0] /Resources << \(resources) >>\(marker)", Data(content.utf8)),
            stream("/Type /XObject /Subtype /Image /Width 24 /Height 12 /BitsPerComponent 8 /ColorSpace /DeviceRGB", raster),
            stream("", Data())
        ]
        var data = Data("%PDF-1.7\n".utf8)
        var offsets = [0]
        for (index, object) in objects.enumerated() {
            offsets.append(data.count)
            data += Data("\(index + 1) 0 obj\n".utf8) + object + Data("\nendobj\n".utf8)
        }
        let xref = data.count
        data += Data("xref\n0 \(objects.count + 1)\n0000000000 65535 f \n".utf8)
        for offset in offsets.dropFirst() { data += Data(String(format: "%010ld 00000 n \n", offset).utf8) }
        data += Data("trailer\n<< /Size \(objects.count + 1) /Root 1 0 R >>\nstartxref\n\(xref)\n%%EOF\n".utf8)
        return data
    }

    struct Snapshot {
        var ak: String
        var rect: [Double]
        var marker: String?
        /// 標註本身有沒有 StewardVector(有的話 Apple 標示會把手寫當成圖片)
        var markerOnAnnotation: Bool
        var image: Bool
        var stroke: Bool
        var akHash: String { SHA256.hash(data: Data(ak.utf8)).map { String(format: "%02x", $0) }.joined().prefix(16).description }
    }

    static func snapshot(_ data: Data) -> Snapshot? {
        guard let provider = CGDataProvider(data: data as CFData), let document = CGPDFDocument(provider),
              let page = document.page(at: 1), let pageDictionary = page.dictionary else { return nil }
        func string(_ dictionary: CGPDFDictionaryRef, _ key: String) -> String? {
            var value: CGPDFStringRef?
            guard CGPDFDictionaryGetString(dictionary, key, &value), let value else { return nil }
            return CGPDFStringCopyTextString(value) as String?
        }
        var annotations: CGPDFArrayRef?
        var annotation: CGPDFDictionaryRef?
        var extras: CGPDFDictionaryRef?
        var bounds: CGPDFArrayRef?
        var appearance: CGPDFDictionaryRef?
        var form: CGPDFStreamRef?
        guard CGPDFDictionaryGetArray(pageDictionary, "Annots", &annotations), let annotations,
              CGPDFArrayGetDictionary(annotations, 0, &annotation), let annotation,
              CGPDFDictionaryGetDictionary(annotation, "AAPL:AKExtras", &extras), let extras,
              let ak = string(extras, "AAPL:AKAnnotationV2"),
              CGPDFDictionaryGetArray(annotation, "Rect", &bounds), let bounds,
              CGPDFDictionaryGetDictionary(annotation, "AP", &appearance), let appearance,
              CGPDFDictionaryGetStream(appearance, "N", &form), let form else { return nil }
        var rect: [Double] = []
        for index in 0..<4 {
            var value: CGPDFReal = 0
            guard CGPDFArrayGetNumber(bounds, index, &value) else { return nil }
            rect.append(Double(value))
        }
        var resources: CGPDFDictionaryRef?
        var xobjects: CGPDFDictionaryRef?
        var image: CGPDFStreamRef?
        let hasImage = CGPDFStreamGetDictionary(form).map { CGPDFDictionaryGetDictionary($0, "Resources", &resources) } == true
            && resources.map { CGPDFDictionaryGetDictionary($0, "XObject", &xobjects) } == true
            && xobjects.map { CGPDFDictionaryGetStream($0, "Im0", &image) } == true
        var format = CGPDFDataFormat.raw
        let content = CGPDFStreamCopyData(form, &format).map { String(decoding: $0 as Data, as: UTF8.self) } ?? ""
        let formMarker = CGPDFStreamGetDictionary(form).flatMap { string($0, "StewardVector") }
        return Snapshot(ak: ak, rect: rect, marker: formMarker, markerOnAnnotation: string(annotation, "StewardVector") != nil, image: hasImage,
                        stroke: content.split(whereSeparator: { $0.isWhitespace }).contains("S"))
    }
}
#endif
