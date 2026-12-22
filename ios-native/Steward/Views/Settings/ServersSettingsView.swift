import SwiftUI

struct ServersSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var renaming: RememberedServer?
    @State private var name = ""
    @State private var error: String?

    var body: some View {
        List {
            Section {
                ForEach(model.servers) { server in
                    Button {
                        guard model.server != server.url else { return }
                        model.setServer(server.url)
                        Task { await model.connect() }
                    } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(server.name).foregroundStyle(.primary)
                                Spacer()
                                if model.server == server.url {
                                    Label("使用中", systemImage: "checkmark.circle.fill")
                                        .font(.caption).foregroundStyle(Theme.accent)
                                }
                            }
                            Text(server.url.absoluteString).font(.caption).foregroundStyle(.secondary)
                            if server.url.scheme?.lowercased() == "http" {
                                Label("區網連線（未加密）", systemImage: "lock.open")
                                    .font(.caption).foregroundStyle(.orange)
                                    .accessibilityIdentifier("server-unencrypted-\(server.url.absoluteString)")
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    .accessibilityIdentifier("server-row-\(server.url.absoluteString)")
                    .swipeActions(edge: .trailing) {
                        Button("移除", role: .destructive) { remove(server.url) }
                    }
                    .swipeActions(edge: .leading) {
                        Button("重新命名") { name = server.name; renaming = server }
                            .tint(Theme.accent)
                    }
                    .contextMenu {
                        Button("重新命名") { name = server.name; renaming = server }
                    }
                }
                Button {
                    model.beginAddingServer()
                } label: {
                    Label("新增管家", systemImage: "plus")
                }
                .accessibilityIdentifier("servers-add")
            } footer: {
                Text("點選管家即可切換；向右滑動可以改名，向左滑動可以移除這台管家與裝置金鑰。")
            }
        }
        .navigationTitle("管家")
        .accessibilityIdentifier("servers-list")
        .alert("管家名稱", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("名稱", text: $name)
            Button("儲存") {
                if let renaming { model.renameServer(renaming.url, to: name) }
                renaming = nil
            }
            Button("取消", role: .cancel) { renaming = nil }
        }
        .alert("無法移除管家", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
            Button("好") { error = nil }
        } message: { Text(error ?? "") }
    }

    private func remove(_ url: URL) {
        do { try model.removeServer(url) }
        catch { self.error = error.localizedDescription }
    }
}
