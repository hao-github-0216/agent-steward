import PDFKit
import UIKit
import XCTest
@testable import Steward

final class PDFDisplayTests: XCTestCase {
    /// 一頁 MediaBox 原點不在 (0,0) 的 PDF:左下角有一塊藍色頁面內容
    private func makePDF(origin: CGPoint = CGPoint(x: 50, y: 50), size: CGSize = CGSize(width: 300, height: 200)) -> Data {
        let data = NSMutableData()
        var box = CGRect(origin: origin, size: size)
        let context = CGContext(consumer: CGDataConsumer(data: data as CFMutableData)!, mediaBox: &box, nil)!
        context.beginPDFPage(nil)
        context.setFillColor(UIColor.blue.cgColor)
        context.fill(CGRect(x: origin.x + 10, y: origin.y + 10, width: 40, height: 40))
        context.endPDFPage()
        context.closePDF()
        return data as Data
    }

    private func square(_ rect: CGRect) -> PDFAnnotation {
        let annotation = PDFAnnotation(bounds: rect, forType: .square, withProperties: nil)
        annotation.color = .red
        let border = PDFBorder()
        border.lineWidth = 4
        annotation.border = border
        return annotation
    }

    private func link(_ rect: CGRect) -> PDFAnnotation {
        let annotation = PDFAnnotation(bounds: rect, forType: .link, withProperties: nil)
        annotation.url = URL(string: "https://example.com")
        return annotation
    }

    /// 頁面畫成點陣圖，方便比較轉換前後看起來是否一樣
    private func pixels(_ page: PDFPage, scale: CGFloat = 2) -> [UInt8] {
        let box = page.bounds(for: .cropBox)
        let size = page.rotation % 180 == 0 ? box.size : CGSize(width: box.height, height: box.width)
        let image = page.thumbnail(of: CGSize(width: size.width * scale, height: size.height * scale), for: .cropBox)
        let cg = image.cgImage!
        let context = CGContext(data: nil, width: cg.width, height: cg.height, bitsPerComponent: 8, bytesPerRow: cg.width * 4,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
        return Array(UnsafeBufferPointer(start: context.data!.assumingMemoryBound(to: UInt8.self), count: cg.width * cg.height * 4))
    }

    private func assertLooksSame(_ a: [UInt8], _ b: [UInt8], file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(a.count, b.count, file: file, line: line)
        guard a.count == b.count else { return }
        let different = stride(from: 0, to: a.count, by: 4).filter { i in (0..<3).contains { abs(Int(a[i + $0]) - Int(b[i + $0])) > 40 } }.count
        XCTAssertLessThan(Double(different) / Double(a.count / 4), 0.01, "轉換前後有 \(different) 個像素不同", file: file, line: line)
    }

    func testAnnotationsBecomePageContentAndLookTheSame() throws {
        let original = try XCTUnwrap(PDFDocument(data: makePDF()))
        let page = try XCTUnwrap(original.page(at: 0))
        page.addAnnotation(square(CGRect(x: 150, y: 100, width: 80, height: 60)))
        let before = pixels(page)
        let data = try XCTUnwrap(original.dataRepresentation())

        let shown = try XCTUnwrap(PDFDocument.forDisplay(data))
        let flat = try XCTUnwrap(shown.page(at: 0))
        XCTAssertTrue(flat.annotations.isEmpty, "標註要變成頁面內容")
        assertLooksSame(before, pixels(flat))
    }

    func testLinksCropBoxAndRotationAreKept() throws {
        let original = try XCTUnwrap(PDFDocument(data: makePDF()))
        let page = try XCTUnwrap(original.page(at: 0))
        page.setBounds(CGRect(x: 60, y: 60, width: 260, height: 170), for: .cropBox)
        page.rotation = 90
        page.addAnnotation(square(CGRect(x: 150, y: 100, width: 80, height: 60)))
        page.addAnnotation(link(CGRect(x: 70, y: 70, width: 30, height: 20)))
        let before = pixels(page)
        let data = try XCTUnwrap(original.dataRepresentation())

        let flat = try XCTUnwrap(PDFDocument.forDisplay(data)?.page(at: 0))
        XCTAssertEqual(flat.rotation, 90)
        XCTAssertEqual(flat.bounds(for: .cropBox).size, CGSize(width: 260, height: 170))
        XCTAssertEqual(flat.annotations.map(\.type), ["Link"])
        let kept = try XCTUnwrap(flat.annotations.first)
        XCTAssertEqual(kept.url, URL(string: "https://example.com"))
        // 新頁面從原點開始，連結跟著往左下平移 (50,50)
        XCTAssertEqual(kept.bounds, CGRect(x: 20, y: 20, width: 30, height: 20))
        assertLooksSame(before, pixels(flat))
    }

    func testPagesWithoutAnnotationsOrWithFormFieldsStayUntouched() throws {
        let original = try XCTUnwrap(PDFDocument(data: makePDF()))
        let first = try XCTUnwrap(original.page(at: 0))
        let second = try XCTUnwrap(PDFDocument(data: makePDF())?.page(at: 0))
        original.insert(second, at: 1)
        let third = try XCTUnwrap(PDFDocument(data: makePDF())?.page(at: 0))
        original.insert(third, at: 2)
        first.addAnnotation(link(CGRect(x: 70, y: 70, width: 30, height: 20)))
        let field = PDFAnnotation(bounds: CGRect(x: 100, y: 100, width: 120, height: 24), forType: .widget, withProperties: nil)
        field.widgetFieldType = .text
        field.fieldName = "name"
        third.addAnnotation(field)
        third.addAnnotation(square(CGRect(x: 150, y: 140, width: 40, height: 30)))
        let data = try XCTUnwrap(original.dataRepresentation())

        let shown = try XCTUnwrap(PDFDocument.forDisplay(data))
        XCTAssertEqual(shown.pageCount, 3)
        XCTAssertEqual(shown.page(at: 0)?.annotations.map(\.type), ["Link"])
        XCTAssertEqual(shown.page(at: 1)?.annotations.count, 0)
        // 有表單欄位的頁面不重畫：欄位能繼續填，方框也還是標註(重畫過的話會變成頁面內容)
        let form = try XCTUnwrap(shown.page(at: 2))
        XCTAssertTrue(form.annotations.contains { $0.type == "Widget" })
        XCTAssertTrue(form.annotations.contains { $0.type == "Square" })
    }

    func testInvalidDataReturnsNil() {
        XCTAssertNil(PDFDocument.forDisplay(Data("not a pdf".utf8)))
    }
}
