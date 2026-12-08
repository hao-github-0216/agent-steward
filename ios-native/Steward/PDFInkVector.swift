import Foundation
import PencilKit
#if canImport(UIKit)
import UIKit
#else
import AppKit
#endif

enum PDFInkVector {
    struct PageBox: Codable {
        var x: Double
        var y: Double
        var width: Double
        var height: Double
    }

    struct Run: Codable {
        var rgb: [Double]
        var alpha: Double
        var width: Double
        var points: [Double]
        var clip: Int?
    }

    static func drawing(fromAK base64: String) -> (PKDrawing, CGSize)? {
        guard let data = Data(base64Encoded: base64),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil),
              // 轉成 XML 再把 UID 鍵改名，參照才會留成一般字典
              let xml = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0),
              let xmlString = String(data: xml, encoding: .utf8),
              let normalized = xmlString.replacingOccurrences(of: "<key>CF$UID</key>", with: "<key>$inkUID</key>").data(using: .utf8),
              let archive = (try? PropertyListSerialization.propertyList(from: normalized, format: nil)) as? [String: Any],
              let objects = archive["$objects"] as? [Any],
              let top = archive["$top"] as? [String: Any] else { return nil }

        func resolve(_ value: Any?) -> Any? {
            var current = value
            var visited = Set<Int>()
            while let reference = current as? [String: Any], let index = reference["$inkUID"] as? Int {
                guard objects.indices.contains(index), visited.insert(index).inserted else { return nil }
                current = objects[index]
            }
            return current
        }

        guard let root = resolve(top["root"]) as? [String: Any],
              let type = resolve(root["$class"]) as? [String: Any],
              type["$classname"] as? String == "AKInkAnnotation2" else { return nil }

        var drawingValue = resolve(root["drawing"])
        if let keyedData = drawingValue as? [String: Any] {
            drawingValue = resolve(keyedData["NS.data"])
        }
        // Apple 存成字典 {Width, Height};也接受 NSValue 與 "{w, h}" 字串
        var sizeValue = resolve(root["drawingSize"])
        var dimensions: (Double, Double)?
        if let keyedSize = sizeValue as? [String: Any] {
            if let keys = keyedSize["NS.keys"] as? [Any], let values = keyedSize["NS.objects"] as? [Any], keys.count == values.count {
                var pairs: [String: Double] = [:]
                for (key, value) in zip(keys, values) {
                    guard let key = resolve(key) as? String else { continue }
                    if let number = resolve(value) as? NSNumber { pairs[key] = number.doubleValue }
                }
                if let width = pairs["Width"], let height = pairs["Height"] { dimensions = (width, height) }
            } else {
                sizeValue = resolve(keyedSize["NS.sizeval"] ?? keyedSize["NS.string"])
            }
        }
        if dimensions == nil, let sizeString = sizeValue as? String {
            let trimmed = sizeString.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("{"), trimmed.hasSuffix("}") {
                let parts = trimmed.dropFirst().dropLast().split(separator: ",", omittingEmptySubsequences: false)
                if parts.count == 2, let width = Double(parts[0].trimmingCharacters(in: .whitespacesAndNewlines)),
                   let height = Double(parts[1].trimmingCharacters(in: .whitespacesAndNewlines)) { dimensions = (width, height) }
            }
        }
        guard let drawingData = drawingValue as? Data, let (width, height) = dimensions,
              width.isFinite, height.isFinite, width > 0, height > 0,
              let drawing = try? PKDrawing(data: drawingData) else { return nil }
        return (drawing, CGSize(width: width, height: height))
    }

    static let renderedWidthRatio = 0.6

    static func runs(drawing: PKDrawing, drawingSize: CGSize, pageBox: PageBox) -> (runs: [Run], clips: [[Double]]) {
        guard drawingSize.width.isFinite, drawingSize.height.isFinite,
              drawingSize.width > 0, drawingSize.height > 0,
              pageBox.x.isFinite, pageBox.y.isFinite,
              pageBox.width.isFinite, pageBox.height.isFinite,
              pageBox.width > 0, pageBox.height > 0 else { return ([], []) }
        let horizontalScale = pageBox.width / Double(drawingSize.width)
        let verticalScale = pageBox.height / Double(drawingSize.height)
        var runs: [Run] = []
        var clips: [[Double]] = []

        for stroke in drawing.strokes {
            func pdfPoint(_ point: CGPoint) -> CGPoint {
                let transformed = point.applying(stroke.transform)
                return CGPoint(
                    x: Double(transformed.x) * horizontalScale + pageBox.x,
                    y: pageBox.height - Double(transformed.y) * verticalScale + pageBox.y
                )
            }
            var clip: Int?
            if let mask = stroke.mask {
                let polygon = flattenedMask(mask.cgPath, map: pdfPoint)
                clip = clips.count
                clips.append(polygon)
            }
            let rgba = colorComponents(stroke.ink)
            let rgb = Array(rgba.prefix(3))
            var current: Run?
            var previous: [Double]?

            func append(_ point: PKStrokePoint) {
                let location = pdfPoint(point.location)
                let coordinates = [rounded(Double(location.x)), rounded(Double(location.y))]
                // PencilKit 畫出來的線寬約是點寬的 0.6 倍(對照 Apple 存的圖校準);寬度取到 0.1,換寬處才不會有明顯的節
                let width = (Double(point.size.width) * horizontalScale * renderedWidthRatio * 10).rounded() / 10
                let alpha = (Double(point.opacity) * rgba[3] * 20).rounded() / 20
                if current?.width == width, current?.alpha == alpha {
                    current?.points.append(contentsOf: coordinates)
                } else {
                    if let run = current { runs.append(run) }
                    // 新的一段從上一點開始畫，線才不會斷開
                    current = Run(rgb: rgb, alpha: alpha, width: width,
                                  points: (previous ?? []) + coordinates, clip: clip)
                }
                previous = coordinates
            }

            for point in stroke.path.interpolatedPoints(by: .distance(0.75)) {
                append(point)
            }
            if current == nil, let point = stroke.path.first { append(point) }
            if let run = current { runs.append(run) }
        }
        return (runs, clips)
    }

    private static func rounded(_ value: Double) -> Double {
        (value * 100).rounded() / 100
    }

    private static func colorComponents(_ ink: PKInk) -> [Double] {
        #if canImport(UIKit)
        let color = ink.color.resolvedColor(with: UITraitCollection(userInterfaceStyle: .light))
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let converted = color.cgColor.converted(to: space, intent: .defaultIntent, options: nil)
        let components = converted?.components ?? [0, 0, 0, 1]
        return components.map(Double.init)
        #else
        var components: [Double] = [0, 0, 0, 1]
        NSAppearance(named: .aqua)!.performAsCurrentDrawingAppearance {
            if let color = ink.color.usingColorSpace(.sRGB) {
                components = [Double(color.redComponent), Double(color.greenComponent),
                              Double(color.blueComponent), Double(color.alphaComponent)]
            }
        }
        return components
        #endif
    }

    private static func flattenedMask(_ path: CGPath, map: (CGPoint) -> CGPoint) -> [Double] {
        var subpaths: [[CGPoint]] = []
        var points: [CGPoint] = []
        var current = CGPoint.zero
        var start = CGPoint.zero

        func finish() {
            guard !points.isEmpty else { return }
            if points.last != points.first { points.append(points[0]) }
            subpaths.append(points)
            points = []
        }
        func midpoint(_ a: CGPoint, _ b: CGPoint) -> CGPoint {
            CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
        }
        func distanceToSegment(_ point: CGPoint, _ a: CGPoint, _ b: CGPoint) -> CGFloat {
            let dx = b.x - a.x
            let dy = b.y - a.y
            let lengthSquared = dx * dx + dy * dy
            guard lengthSquared > 0 else { return hypot(point.x - a.x, point.y - a.y) }
            let t = max(0, min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared))
            return hypot(point.x - a.x - t * dx, point.y - a.y - t * dy)
        }
        func flatten(_ a: CGPoint, _ b: CGPoint, _ c: CGPoint, _ d: CGPoint, depth: Int = 0) {
            if depth >= 12 || max(distanceToSegment(b, a, d), distanceToSegment(c, a, d)) <= 0.25 {
                points.append(d)
                return
            }
            let ab = midpoint(a, b)
            let bc = midpoint(b, c)
            let cd = midpoint(c, d)
            let abc = midpoint(ab, bc)
            let bcd = midpoint(bc, cd)
            let middle = midpoint(abc, bcd)
            flatten(a, ab, abc, middle, depth: depth + 1)
            flatten(middle, bcd, cd, d, depth: depth + 1)
        }

        path.applyWithBlock { pointer in
            let element = pointer.pointee
            switch element.type {
            case .moveToPoint:
                finish()
                current = map(element.points[0])
                start = current
                points = [current]
            case .addLineToPoint:
                if points.isEmpty { points.append(current) }
                current = map(element.points[0])
                points.append(current)
            case .addQuadCurveToPoint:
                if points.isEmpty { points.append(current) }
                let control = map(element.points[0])
                let end = map(element.points[1])
                let c1 = CGPoint(x: current.x + (control.x - current.x) * 2 / 3,
                                 y: current.y + (control.y - current.y) * 2 / 3)
                let c2 = CGPoint(x: end.x + (control.x - end.x) * 2 / 3,
                                 y: end.y + (control.y - end.y) * 2 / 3)
                flatten(current, c1, c2, end)
                current = end
            case .addCurveToPoint:
                if points.isEmpty { points.append(current) }
                let end = map(element.points[2])
                flatten(current, map(element.points[0]), map(element.points[1]), end)
                current = end
            case .closeSubpath:
                finish()
                current = start
            @unknown default:
                break
            }
        }
        finish()
        guard let first = subpaths.first?.first else { return [] }
        var polygon = subpaths[0]
        // 多個子路徑用來回的橋接邊連成一個多邊形;非零環繞規則下橋接邊互相抵消
        for subpath in subpaths.dropFirst() {
            polygon.append(contentsOf: subpath)
            polygon.append(first)
        }
        return polygon.flatMap { [rounded(Double($0.x)), rounded(Double($0.y))] }
    }
}
