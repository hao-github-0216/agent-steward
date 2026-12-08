import XCTest
import PencilKit
#if canImport(UIKit)
import UIKit
private typealias InkColor = UIColor
private typealias InkMask = UIBezierPath
#else
import AppKit
private typealias InkColor = NSColor
private typealias InkMask = NSBezierPath
#endif
@testable import Steward

@objc(StewardPDFInkArchiveFixture)
private final class InkArchiveFixture: NSObject, NSCoding {
    let drawingData: Data
    let size: CGSize
    let keyedSize: Bool

    init(drawing: PKDrawing, size: CGSize, keyedSize: Bool) {
        drawingData = drawing.dataRepresentation()
        self.size = size
        self.keyedSize = keyedSize
    }

    required init?(coder: NSCoder) { return nil }

    func encode(with coder: NSCoder) {
        coder.encode(drawingData, forKey: "drawing")
        if keyedSize {
            // Apple 實際的格式
            coder.encode(NSMutableDictionary(dictionary: ["Width": size.width, "Height": size.height]), forKey: "drawingSize")
        } else {
            coder.encode("{\(size.width), \(size.height)}", forKey: "drawingSize")
        }
        coder.encode("{{7, 8}, {100, 200}}", forKey: "rectangle")
    }
}

final class PDFInkVectorTests: XCTestCase {
    private let page = PDFInkVector.PageBox(x: 10, y: 20, width: 200, height: 300)

    private func point(_ x: CGFloat, _ y: CGFloat, width: CGFloat = 2, opacity: CGFloat = 1,
                       time: TimeInterval = 0) -> PKStrokePoint {
        PKStrokePoint(location: CGPoint(x: x, y: y), timeOffset: time,
                      size: CGSize(width: width, height: width), opacity: opacity,
                      force: 1, azimuth: 0, altitude: .pi / 2)
    }

    private func stroke(_ points: [PKStrokePoint], transform: CGAffineTransform = .identity,
                        mask: InkMask? = nil, color: InkColor = .red,
                        inkType: PKInk.InkType = .pen) -> PKStroke {
        PKStroke(ink: PKInk(inkType, color: color),
                 path: PKStrokePath(controlPoints: points, creationDate: Date(timeIntervalSince1970: 0)),
                 transform: transform, mask: mask)
    }

    private func archive(_ drawing: PKDrawing, keyedSize: Bool = true,
                         size: CGSize = CGSize(width: 100, height: 200)) -> Data {
        let archiver = NSKeyedArchiver(requiringSecureCoding: false)
        archiver.outputFormat = .binary
        archiver.setClassName("AKInkAnnotation2", for: InkArchiveFixture.self)
        archiver.encode(InkArchiveFixture(drawing: drawing, size: size, keyedSize: keyedSize),
                        forKey: NSKeyedArchiveRootObjectKey)
        archiver.finishEncoding()
        return archiver.encodedData
    }

    private func xmlPlist(_ data: Data) throws -> [String: Any] {
        let plist = try PropertyListSerialization.propertyList(from: data, format: nil)
        let xml = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        let text = try XCTUnwrap(String(data: xml, encoding: .utf8))
        let normalized = Data(text.replacingOccurrences(of: "<key>CF$UID</key>", with: "<key>fixtureUID</key>").utf8)
        func restoreUIDKeys(_ value: Any) -> Any {
            if let dict = value as? [String: Any] {
                if let index = dict["fixtureUID"] as? Int { return ["CF$UID": index] }
                return dict.mapValues(restoreUIDKeys)
            }
            if let array = value as? [Any] { return array.map(restoreUIDKeys) }
            return value
        }
        let parsed = try PropertyListSerialization.propertyList(from: normalized, format: nil)
        return try XCTUnwrap(restoreUIDKeys(parsed) as? [String: Any])
    }

    private func encoded(_ plist: [String: Any]) throws -> String {
        try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).base64EncodedString()
    }

    func testDrawingParsesBinaryUIDAndKeyedSize() throws {
        let original = PKDrawing(strokes: [stroke([point(1, 2), point(3, 4, time: 1)])])
        let data = archive(original)
        let raw = try XCTUnwrap(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
        let top = try XCTUnwrap(raw["$top"] as? [String: Any])
        XCTAssertFalse(top["root"] is [String: Any], "The fixture must contain a real binary UID.")
        let result = try XCTUnwrap(PDFInkVector.drawing(fromAK: data.base64EncodedString()))
        XCTAssertEqual(result.1, CGSize(width: 100, height: 200))
        XCTAssertEqual(result.0.strokes.count, 1)
        XCTAssertEqual(result.0.strokes[0].path[0].location, original.strokes[0].path[0].location)
        XCTAssertEqual(result.0.strokes[0].path[1].location, original.strokes[0].path[1].location)
    }

    func testDrawingParsesXMLUIDWithReorderedObjectsAndStringSize() throws {
        let original = PKDrawing(strokes: [stroke([point(5, 6)])])
        var plist = try xmlPlist(archive(original, keyedSize: false))
        let objects = try XCTUnwrap(plist["$objects"] as? [Any])
        func remap(_ value: Any) -> Any {
            if let dict = value as? [String: Any] {
                if let index = dict["CF$UID"] as? Int { return ["CF$UID": objects.count - 1 - index] }
                return dict.mapValues(remap)
            }
            if let array = value as? [Any] { return array.map(remap) }
            return value
        }
        plist["$objects"] = objects.reversed().map(remap)
        plist["$top"] = remap(try XCTUnwrap(plist["$top"]))
        let result = try XCTUnwrap(PDFInkVector.drawing(fromAK: encoded(plist)))
        XCTAssertEqual(result.1, CGSize(width: 100, height: 200))
        XCTAssertEqual(result.0.strokes.first?.path.first?.location, CGPoint(x: 5, y: 6))
    }

    func testDrawingParsesKeyedStringSizeAndData() throws {
        var plist = try xmlPlist(archive(PKDrawing(), keyedSize: false))
        var objects = try XCTUnwrap(plist["$objects"] as? [Any])
        let top = try XCTUnwrap(plist["$top"] as? [String: Any])
        let rootUID = try XCTUnwrap(top["root"] as? [String: Int])
        let index = try XCTUnwrap(rootUID["CF$UID"])
        var root = try XCTUnwrap(objects[index] as? [String: Any])
        root["drawingSize"] = ["NS.string": root["drawingSize"]!]
        root["drawing"] = ["NS.data": root["drawing"]!]
        objects[index] = root
        plist["$objects"] = objects
        XCTAssertNotNil(PDFInkVector.drawing(fromAK: try encoded(plist)))
    }

    func testDrawingRejectsMalformedArchiveClassSizeAndReferences() throws {
        XCTAssertNil(PDFInkVector.drawing(fromAK: "not base64"))
        XCTAssertNil(PDFInkVector.drawing(fromAK: Data("not a plist".utf8).base64EncodedString()))
        XCTAssertNil(PDFInkVector.drawing(fromAK: archive(PKDrawing(), size: .zero).base64EncodedString()))
        let valid = try xmlPlist(archive(PKDrawing()))
        var badReference = valid
        badReference["$top"] = ["root": ["CF$UID": 999_999]]
        XCTAssertNil(PDFInkVector.drawing(fromAK: try encoded(badReference)))
        var cycle = valid
        cycle["$objects"] = [["CF$UID": 0]]
        cycle["$top"] = ["root": ["CF$UID": 0]]
        XCTAssertNil(PDFInkVector.drawing(fromAK: try encoded(cycle)))
        var badClass = valid
        var objects = try XCTUnwrap(valid["$objects"] as? [Any])
        for index in objects.indices {
            if var object = objects[index] as? [String: Any], object["$classname"] as? String == "AKInkAnnotation2" {
                object["$classname"] = "OtherAnnotation"
                objects[index] = object
            }
        }
        badClass["$objects"] = objects
        XCTAssertNil(PDFInkVector.drawing(fromAK: try encoded(badClass)))
    }

    func testRunsFlipYAndScaleDifferentDrawingSizes() throws {
        let drawing = PKDrawing(strokes: [stroke([point(25, 50)])])
        let first = PDFInkVector.runs(drawing: drawing, drawingSize: CGSize(width: 100, height: 200), pageBox: page)
        let second = PDFInkVector.runs(drawing: drawing, drawingSize: CGSize(width: 200, height: 100), pageBox: page)
        XCTAssertEqual(try XCTUnwrap(first.runs.first).points, [60, 245])
        XCTAssertEqual(try XCTUnwrap(second.runs.first).points, [35, 170])
        XCTAssertEqual(try XCTUnwrap(first.runs.first?.width), 2.4, accuracy: 0.000001)
        XCTAssertEqual(try XCTUnwrap(second.runs.first?.width), 1.2, accuracy: 0.000001)
        XCTAssertTrue(first.clips.isEmpty)
        XCTAssertTrue(second.clips.isEmpty)
    }

    func testRunsApplyStrokeTransformBeforePageMapping() throws {
        let transform = CGAffineTransform(a: 0, b: 2, c: -3, d: 0, tx: 7, ty: 11)
        let drawing = PKDrawing(strokes: [stroke([point(2, 3)], transform: transform)])
        let result = PDFInkVector.runs(drawing: drawing, drawingSize: CGSize(width: 100, height: 200), pageBox: page)
        XCTAssertEqual(try XCTUnwrap(result.runs.first).points, [6, 297.5])
        XCTAssertEqual(try XCTUnwrap(result.runs.first?.width), 2.4, accuracy: 0.000001)
    }

    func testRunsQuantizeWidthAlphaAndKeepSinglePointForInkTypes() throws {
        let color = InkColor(red: 0.2, green: 0.4, blue: 0.6, alpha: 0.5)
        for inkType in [PKInk.InkType.pen, .pencil, .marker] {
            let drawing = PKDrawing(strokes: [stroke([point(1.234, 2.345, width: 1.14, opacity: 0.66)],
                                                     color: color, inkType: inkType)])
            let result = PDFInkVector.runs(drawing: drawing, drawingSize: CGSize(width: 100, height: 200), pageBox: page)
            let run = try XCTUnwrap(result.runs.first)
            XCTAssertEqual(result.runs.count, 1)
            XCTAssertEqual(run.points, [12.47, 316.48])
            XCTAssertEqual(run.width, 1.4, accuracy: 0.000001)
            XCTAssertEqual(run.alpha, 0.35)
            for (actual, expected) in zip(run.rgb, [0.2, 0.4, 0.6]) {
                XCTAssertEqual(actual, expected, accuracy: 0.001)
            }
            XCTAssertNil(run.clip)
        }
    }

    func testRunsKeepLightFixtureColorUnderDarkAppearance() throws {
        #if canImport(UIKit)
        let color = UIColor { traits in traits.userInterfaceStyle == .dark ? .blue : .red }
        #else
        let color = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? .blue : .red
        }
        #endif
        var drawing = PKDrawing()
        let makeDrawing = {
            drawing = PKDrawing(strokes: [self.stroke([self.point(1, 2)], color: color)])
        }
        #if canImport(UIKit)
        UITraitCollection(userInterfaceStyle: .light).performAsCurrent(makeDrawing)
        #else
        NSAppearance(named: .aqua)!.performAsCurrentDrawingAppearance(makeDrawing)
        #endif
        var runs: [PDFInkVector.Run] = []
        let convert = {
            runs = PDFInkVector.runs(drawing: drawing, drawingSize: CGSize(width: 100, height: 200), pageBox: self.page).runs
        }
        #if canImport(UIKit)
        UITraitCollection(userInterfaceStyle: .dark).performAsCurrent(convert)
        #else
        NSAppearance(named: .darkAqua)!.performAsCurrentDrawingAppearance(convert)
        #endif
        let run = try XCTUnwrap(runs.first)
        XCTAssertEqual(run.rgb[0], 1, accuracy: 0.001)
        XCTAssertEqual(run.rgb[1], 0, accuracy: 0.001)
        XCTAssertEqual(run.rgb[2], 0, accuracy: 0.001)
    }

    func testRunsMergeEqualValuesAndShareBoundaryWhenValuesChange() throws {
        let constant = stroke([point(0, 0), point(6, 0, time: 1)])
        let changing = stroke([point(10, 0, width: 1, opacity: 0.2),
                               point(13, 0, width: 5, opacity: 0.8, time: 1),
                               point(16, 0, width: 1, opacity: 0.2, time: 2)])
        let constantResult = PDFInkVector.runs(drawing: PKDrawing(strokes: [constant]),
                                               drawingSize: CGSize(width: 100, height: 200), pageBox: page)
        XCTAssertEqual(constantResult.runs.count, 1)
        XCTAssertGreaterThan(try XCTUnwrap(constantResult.runs.first).points.count, 4)
        let result = PDFInkVector.runs(drawing: PKDrawing(strokes: [changing]),
                                       drawingSize: CGSize(width: 100, height: 200), pageBox: page)
        XCTAssertGreaterThan(result.runs.count, 1)
        let samples = Array(changing.path.interpolatedPoints(by: .distance(0.75)))
        XCTAssertEqual(result.runs.reduce(0) { $0 + $1.points.count / 2 } - (result.runs.count - 1), samples.count)
        for (previous, next) in zip(result.runs, result.runs.dropFirst()) {
            XCTAssertEqual(Array(previous.points.suffix(2)), Array(next.points.prefix(2)))
            XCTAssertTrue(previous.width != next.width || previous.alpha != next.alpha)
        }
        for run in result.runs {
            XCTAssertEqual(run.width * 10, (run.width * 10).rounded(), accuracy: 0.000001)
            XCTAssertEqual(run.alpha * 20, (run.alpha * 20).rounded(), accuracy: 0.000001)
        }
    }

    func testMaskUsesStrokeTransformAndPageCoordinates() throws {
        let mask = InkMask(rect: CGRect(x: 0, y: 0, width: 10, height: 20))
        let drawing = PKDrawing(strokes: [stroke([point(2, 3)], transform: CGAffineTransform(translationX: 5, y: 7), mask: mask)])
        let result = PDFInkVector.runs(drawing: drawing, drawingSize: CGSize(width: 100, height: 200), pageBox: page)
        XCTAssertEqual(result.clips.count, 1)
        XCTAssertEqual(result.runs.first?.clip, 0)
        let polygon = try XCTUnwrap(result.clips.first)
        let xs = stride(from: 0, to: polygon.count, by: 2).map { polygon[$0] }
        let ys = stride(from: 1, to: polygon.count, by: 2).map { polygon[$0] }
        XCTAssertEqual(xs.min(), 20)
        XCTAssertEqual(xs.max(), 40)
        XCTAssertEqual(ys.min(), 279.5)
        XCTAssertEqual(ys.max(), 309.5)
        XCTAssertEqual(Array(polygon.prefix(2)), Array(polygon.suffix(2)))
    }

    func testMaskIndicesStayWithTheirStrokeAndDoNotAffectUnmaskedStroke() throws {
        let firstMask = InkMask(rect: CGRect(x: 0, y: 0, width: 10, height: 10))
        let secondMask = InkMask(rect: CGRect(x: 20, y: 20, width: 10, height: 10))
        let drawing = PKDrawing(strokes: [stroke([point(1, 1)], mask: firstMask),
                                          stroke([point(21, 21)], mask: secondMask),
                                          stroke([point(41, 41)])])
        let result = PDFInkVector.runs(drawing: drawing, drawingSize: CGSize(width: 100, height: 200), pageBox: page)
        XCTAssertEqual(result.clips.count, 2)
        XCTAssertEqual(result.runs.map(\.clip), [0, 1, nil])
    }

    func testMaskFlattensCurvesAndPreservesCompoundWindingWithoutDuplicatingRuns() throws {
        let mask = InkMask()
        func contour(_ vertices: [CGPoint]) {
            mask.move(to: vertices[0])
            for vertex in vertices.dropFirst() {
                #if canImport(UIKit)
                mask.addLine(to: vertex)
                #else
                mask.line(to: vertex)
                #endif
            }
            mask.close()
        }
        contour([CGPoint(x: 0, y: 0), CGPoint(x: 20, y: 0), CGPoint(x: 20, y: 20), CGPoint(x: 0, y: 20)])
        contour([CGPoint(x: 5, y: 5), CGPoint(x: 5, y: 15), CGPoint(x: 15, y: 15), CGPoint(x: 15, y: 5)])
        contour([CGPoint(x: 30, y: 0), CGPoint(x: 40, y: 0), CGPoint(x: 40, y: 10), CGPoint(x: 30, y: 10)])
        let drawing = PKDrawing(strokes: [stroke([point(2, 2)], mask: mask)])
        let box = PDFInkVector.PageBox(x: 0, y: 0, width: 100, height: 100)
        let result = PDFInkVector.runs(drawing: drawing, drawingSize: CGSize(width: 100, height: 100), pageBox: box)
        XCTAssertEqual(result.runs.count, 1)
        XCTAssertEqual(result.clips.count, 1)
        let polygon = try XCTUnwrap(result.clips.first)
        XCTAssertNotEqual(winding(polygon, at: CGPoint(x: 2, y: 98)), 0)
        XCTAssertEqual(winding(polygon, at: CGPoint(x: 10, y: 90)), 0, "The opposite contour remains a hole.")
        XCTAssertNotEqual(winding(polygon, at: CGPoint(x: 35, y: 95)), 0)
        XCTAssertEqual(winding(polygon, at: CGPoint(x: 25, y: 95)), 0, "Bridge edges must not fill the gap.")

        let curved = InkMask()
        curved.move(to: .zero)
        #if canImport(UIKit)
        curved.addCurve(to: CGPoint(x: 20, y: 0), controlPoint1: CGPoint(x: 0, y: 20), controlPoint2: CGPoint(x: 20, y: 20))
        curved.addQuadCurve(to: .zero, controlPoint: CGPoint(x: 10, y: -10))
        #else
        curved.curve(to: CGPoint(x: 20, y: 0), controlPoint1: CGPoint(x: 0, y: 20), controlPoint2: CGPoint(x: 20, y: 20))
        curved.curve(to: .zero, controlPoint1: CGPoint(x: 40.0 / 3, y: -20.0 / 3), controlPoint2: CGPoint(x: 20.0 / 3, y: -20.0 / 3))
        #endif
        curved.close()
        let curveResult = PDFInkVector.runs(drawing: PKDrawing(strokes: [stroke([point(1, 1)], mask: curved)]),
                                            drawingSize: CGSize(width: 100, height: 100), pageBox: box)
        let flattened = try XCTUnwrap(curveResult.clips.first)
        XCTAssertGreaterThan(flattened.count, 12)
        XCTAssertNotEqual(winding(flattened, at: CGPoint(x: 10, y: 95)), 0)
        XCTAssertEqual(winding(flattened, at: CGPoint(x: 10, y: 75)), 0)
    }

    func testRunsRejectInvalidSizeAndCodableRoundTrips() throws {
        let drawing = PKDrawing(strokes: [stroke([point(1, 2)])])
        XCTAssertTrue(PDFInkVector.runs(drawing: drawing, drawingSize: .zero, pageBox: page).runs.isEmpty)
        let pageData = try JSONEncoder().encode(page)
        let decodedPage = try JSONDecoder().decode(PDFInkVector.PageBox.self, from: pageData)
        XCTAssertEqual(decodedPage.x, page.x)
        XCTAssertEqual(decodedPage.width, page.width)
        let run = PDFInkVector.Run(rgb: [1, 0, 0], alpha: 0.5, width: 2, points: [1, 2], clip: 3)
        let decoded = try JSONDecoder().decode(PDFInkVector.Run.self, from: JSONEncoder().encode(run))
        XCTAssertEqual(decoded.rgb, run.rgb)
        XCTAssertEqual(decoded.points, run.points)
        XCTAssertEqual(decoded.clip, 3)
    }

    private func winding(_ polygon: [Double], at point: CGPoint) -> Int {
        let vertices = stride(from: 0, to: polygon.count, by: 2).map {
            CGPoint(x: polygon[$0], y: polygon[$0 + 1])
        }
        var count = 0
        for (a, b) in zip(vertices, vertices.dropFirst()) {
            let cross = (b.x - a.x) * (point.y - a.y) - (point.x - a.x) * (b.y - a.y)
            if a.y <= point.y, b.y > point.y, cross > 0 { count += 1 }
            if a.y > point.y, b.y <= point.y, cross < 0 { count -= 1 }
        }
        return count
    }
}
