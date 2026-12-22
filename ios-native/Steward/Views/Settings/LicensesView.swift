import SwiftUI

struct LicensesView: View {
    var body: some View {
        List {
            Section {
                Text("專案管家是自由軟體，依 GNU 通用公眾授權條款第 3 版或之後的版本授權。")
                Link("原始碼（GitHub）", destination: URL(string: "https://github.com/hao-github-0216/agent-steward")!)
                    .accessibilityIdentifier("licenses-source")
                Text("本軟體不提供任何擔保。詳情請參閱授權全文。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Section("App 內含的元件") {
                ForEach(LicenseComponent.all) { component in
                    NavigationLink {
                        LicenseTextView(component: component)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(component.title)
                            Text(component.license)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("license-\(component.id)")
                }
            }
        }
        .navigationTitle("授權")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct LicenseComponent: Identifiable {
    let id: String
    let title: String
    let license: String
    let documents: [LicenseDocument]

    static let all: [LicenseComponent] = [
        LicenseComponent(
            id: "steward",
            title: String(localized: "專案管家", bundle: AppLanguage.bundle),
            license: "GPL-3.0-or-later",
            documents: [.gpl]
        ),
        LicenseComponent(
            id: "mosh",
            title: String(localized: "mosh 1.4.0", bundle: AppLanguage.bundle),
            license: String(localized: "GPL-3.0-or-later（含 COPYING.iOS 聲明）", bundle: AppLanguage.bundle),
            documents: [
                LicenseDocument(
                    file: "mosh-COPYING.iOS",
                    title: String(localized: "COPYING.iOS（App Store 聲明）", bundle: AppLanguage.bundle)
                ),
                .gpl
            ]
        ),
        LicenseComponent(
            id: "protobuf",
            title: String(localized: "protobuf 21.12", bundle: AppLanguage.bundle),
            license: "BSD-3-Clause",
            documents: [LicenseDocument(file: "protobuf-BSD-3-Clause", title: "BSD-3-Clause")]
        ),
        LicenseComponent(
            id: "swiftterm",
            title: String(localized: "SwiftTerm 1.99.6", bundle: AppLanguage.bundle),
            license: "MIT",
            documents: [LicenseDocument(file: "SwiftTerm-LICENSE", title: "MIT")]
        ),
        LicenseComponent(
            id: "swiftmath",
            title: String(localized: "SwiftMath 1.7.3", bundle: AppLanguage.bundle),
            license: "MIT",
            documents: [LicenseDocument(file: "SwiftMath-LICENSE", title: "MIT")]
        )
    ]
}

private struct LicenseDocument: Identifiable {
    let file: String
    let title: String
    var id: String { file }

    static let gpl = LicenseDocument(file: "GPL-3.0", title: "GNU General Public License v3")

    var text: String? {
        guard let url = Bundle.main.url(forResource: file, withExtension: "txt", subdirectory: "Licenses") else {
            return nil
        }
        return try? String(contentsOf: url, encoding: .utf8)
    }
}

private struct LicenseTextView: View {
    let component: LicenseComponent

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                ForEach(component.documents) { document in
                    VStack(alignment: .leading, spacing: 12) {
                        Text(document.title)
                            .font(.headline)
                            .accessibilityIdentifier("license-heading-\(document.id)")
                        if let text = document.text {
                            Text(verbatim: text)
                                .font(.system(.footnote, design: .monospaced))
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("license-text-\(document.id)")
                        } else {
                            Text("無法讀取授權檔案。")
                                .foregroundStyle(.red)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
        }
        .navigationTitle(component.title)
        .navigationBarTitleDisplayMode(.inline)
    }
}
