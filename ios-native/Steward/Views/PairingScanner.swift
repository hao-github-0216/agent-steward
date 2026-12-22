import SwiftUI
import VisionKit

struct PairingScanner: UIViewControllerRepresentable {
    let onPair: (URL) -> Void
    let onFailure: (String) -> Void

    static var available: Bool {
        DataScannerViewController.isSupported && DataScannerViewController.isAvailable
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                                qualityLevel: .balanced, recognizesMultipleItems: false,
                                                isHighFrameRateTrackingEnabled: false, isPinchToZoomEnabled: true,
                                                isGuidanceEnabled: true, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        do { try scanner.startScanning() }
        catch { context.coordinator.fail() }
        return scanner
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) {
        controller.stopScanning()
    }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let parent: PairingScanner
        private var finished = false

        init(parent: PairingScanner) { self.parent = parent }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            for item in addedItems { accept(item, scanner: dataScanner) }
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didTapOn item: RecognizedItem) {
            accept(item, scanner: dataScanner)
        }

        func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            fail()
        }

        private func accept(_ item: RecognizedItem, scanner: DataScannerViewController) {
            guard !finished, case .barcode(let barcode) = item,
                  let value = barcode.payloadStringValue,
                  let url = URL(string: value), url.scheme?.lowercased() == "agentsteward",
                  url.host?.lowercased() == "pair" else { return }
            finished = true
            scanner.stopScanning()
            parent.onPair(url)
        }

        func fail() {
            guard !finished else { return }
            finished = true
            let message = String(localized: "無法開啟相機，請允許相機權限或手動輸入配對碼", bundle: AppLanguage.bundle)
            DispatchQueue.main.async { self.parent.onFailure(message) }
        }
    }
}
