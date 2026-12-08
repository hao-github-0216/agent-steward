// 程式碼頁(原生):結構跟網頁的程式碼頁一樣(上面切「檔案|版本控制」),元件用 Apple 的。
//   檔案:系統清單一層層點進資料夾、搜尋、Git 標記;點檔案用原生檢視(程式碼/文字可以編輯存檔、Markdown 預覽、
//         圖片、PDF、Word/Excel/PowerPoint 用 Quick Look、Notebook);iPhone 的檔案動作放在底部工具列
//   版本控制:見 GitViews.swift
// 編譯 LaTeX、執行 Notebook、分割編輯器這些重的功能留在網頁:「在網頁版編輯器打開」
import PDFKit
import PhotosUI
import QuickLook
import SwiftUI

enum CodeRoute: Hashable {
    case folder(String)
    /// iPhone 和窄視窗:單格的編輯畫面(上方分頁列)
    case editor
    case history
    case commit(String)
}

private struct CodeSidebarColumnKey: EnvironmentKey {
    static let defaultValue = false
}

private struct CodeSidebarDepthKey: EnvironmentKey {
    static let defaultValue = 0
}

extension EnvironmentValues {
    /// 側欄裡的第幾層(0 是最上層的檔案清單)
    var codeSidebarDepth: Int {
        get { self[CodeSidebarDepthKey.self] }
        set { self[CodeSidebarDepthKey.self] = newValue }
    }
    var codeSidebarColumn: Bool {
        get { self[CodeSidebarColumnKey.self] }
        set { self[CodeSidebarColumnKey.self] = newValue }
    }
}

/// 側欄自己記錄導覽路徑，窄畫面仍使用系統的導覽連結。
struct CodeRouteLink<RowLabel: View>: View {
    @Environment(AppModel.self) private var model
    @Environment(\.codeSidebarColumn) private var sidebarColumn
    let route: CodeRoute
    @ViewBuilder let label: () -> RowLabel

    var body: some View {
        if sidebarColumn {
            Button { withAnimation(.snappy) { model.codePath.append(route) } } label: {
                HStack {
                    label()
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else {
            NavigationLink(value: route) { label() }
        }
    }
}

/// 側欄的標題和返回鍵不使用整頁的導覽列。
struct CodeSidebarHeader<Actions: View>: View {
    @Environment(AppModel.self) private var model
    @Environment(\.codeSidebarDepth) private var depth
    @ViewBuilder var actions: () -> Actions

    /// 這一層和上一層的路徑;每一層都留著，只有最上面那層有返回鍵
    private func route(at level: Int) -> CodeRoute? {
        level >= 1 && level <= model.codePath.count ? model.codePath[level - 1] : nil
    }

    var body: some View {
        HStack(spacing: 12) {
            if depth > 0 && depth == model.codePath.count {
                Button { withAnimation(.snappy) { model.codePath.removeLast() } } label: {
                    Label(title(for: route(at: depth - 1)), systemImage: "chevron.left")
                        .labelStyle(.iconOnly)
                        .frame(minWidth: 32, minHeight: 44)
                }
                .accessibilityIdentifier("code-sidebar-back")
            }
            Text(title(for: route(at: depth)))
                .font(.headline)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            actions()
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 12)
        .frame(height: 44)
        .background(.bar)
        .overlay(alignment: .bottom) { Divider() }
    }

    private func title(for route: CodeRoute?) -> String {
        switch route {
        case .folder(let dir): (dir as NSString).lastPathComponent
        case .history: String(localized: "最近的提交", bundle: AppLanguage.bundle)
        case .commit(let hash): String(hash.prefix(7))
        case .editor, nil: String(localized: "程式碼", bundle: AppLanguage.bundle)
        }
    }
}

extension CodeSidebarHeader where Actions == EmptyView {
    init() { actions = { EmptyView() } }
}

/// 每一層都保留自己的清單與捲動位置，只讓最上層接受操作。
private struct CodeSidebarNavigation: View {
    @Environment(AppModel.self) private var model
    let project: Project

    var body: some View {
        let path = model.codePath
        ZStack {
            CodeHome(project: project)
                .opacity(path.isEmpty ? 1 : 0)
                .offset(x: path.isEmpty ? 0 : -24)
                .allowsHitTesting(path.isEmpty)
                .accessibilityHidden(!path.isEmpty)
            ForEach(Array(path.enumerated()), id: \.element) { index, route in
                let visible = index == path.count - 1
                CodeDestination(route: route)
                    .opacity(visible ? 1 : 0)
                    .offset(x: visible ? 0 : -24)
                    .allowsHitTesting(visible)
                    .accessibilityHidden(!visible)
                    .environment(\.codeSidebarDepth, index + 1)
                    .zIndex(Double(index + 1))
                    .transition(.move(edge: .trailing))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
        .animation(.snappy, value: path)
    }
}

struct CodeTab: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        Group {
            // iPad(寬畫面):左側欄 + 右邊分割編輯區;iPhone 和窄視窗:清單 → 單格編輯畫面(上方分頁列)
            if sizeClass == .regular { RegularCodeLayout() } else { CompactCodeLayout() }
        }
        // 寬畫面:編輯區一直看得到,不用推進編輯畫面(窄 → 寬、或開 app 時已經推進去的都拿掉)
        .onChange(of: sizeClass, initial: true) { _, c in if c == .regular { model.codePath.removeAll { $0 == .editor } } }
        // 上傳進度(在浮動球下面一層,球不會被蓋住)
        .overlay(alignment: .bottom) { UploadStatusBar().padding(.bottom, 8).animation(.snappy, value: model.uploads.running) }
        // 窄畫面打開檔案時，貓咪改放在底部工具列。
        .overlay {
            if sizeClass != .regular && model.codePath.last != .editor && !model.isReaderFullScreen {
                BallLayer().padding(.top, 50)
            }
        }
        .modifier(UploadConflictDialog())
    }
}

/// 程式碼頁共用的導覽目的地(資料夾、提交紀錄;iPhone 還有編輯畫面)
struct CodeDestination: View {
    @Environment(AppModel.self) private var model
    @Environment(\.codeSidebarColumn) private var sidebarColumn
    let route: CodeRoute

    var body: some View {
        if model.keepsContent, let p = model.current {
            Group {
            switch route {
            case .folder(let dir):
                FolderView(project: p, dir: dir)
                    .if(!sidebarColumn) { $0.navigationTitle((dir as NSString).lastPathComponent) }
            case .editor: CompactEditor(project: p)
            case .history: HistoryView(project: p)
            case .commit(let hash): CommitView(project: p, hash: hash)
            }
            }
            .safeAreaInset(edge: .top, spacing: 0) { WorktreeViewingBar() }
        } else {
            ContentUnavailableView("還沒有專案", systemImage: "tray")
        }
    }
}

/// 導覽列右邊是選項選單，iPad 寬畫面另有管家側欄開關。
struct CodeToolbarItems: ToolbarContent {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Binding var notice: String?

    private var regularPad: Bool { UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular }

    var body: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            if regularPad {
                Button { model.drawerOpen.toggle() } label: { Image(systemName: "sidebar.right") }
                    .accessibilityIdentifier("drawer-toggle")
                    .accessibilityLabel(model.drawerOpen ? String(localized: "收起管家", bundle: AppLanguage.bundle) : String(localized: "管家", bundle: AppLanguage.bundle))
            }
            Menu {
                Button { Task { await importWeb() } } label: { Label("帶入網頁版的版面", systemImage: "square.and.arrow.down.on.square") }
                // 沒存的留著(分頁上有小圓點),跟長按分頁的「關閉其他分頁」一樣
                Button(role: .destructive) { model.code.closeAll() } label: {
                    Label("關閉所有分頁", systemImage: "xmark.square")
                }
                .disabled(model.code.allTabs.isEmpty)
                if !regularPad {
                    Divider()
                    Button(model.drawerOpen ? String(localized: "收起管家側欄", bundle: AppLanguage.bundle) : String(localized: "打開管家側欄", bundle: AppLanguage.bundle)) { model.drawerOpen.toggle() }
                        .accessibilityIdentifier("drawer-toggle")
                }
                Section {
                    Button { model.present(.settings) } label: { Label("設定…", systemImage: "gearshape") }
                        .accessibilityIdentifier("menu-settings")
                }
            } label: {
                Image(systemName: "ellipsis.circle")
            }
            .accessibilityLabel("程式碼頁選項")
            .accessibilityIdentifier("more-menu")
        }
    }

    /// 帶入電腦上網頁版的版面(只讀,不寫回)
    private func importWeb() async {
        guard let api = model.api, let pid = model.currentProjectId else { return }
        do {
            let n = model.code.importWeb(try await api.codeSession(project: pid))
            notice = n > 0 ? String(localized: "已帶入網頁版的版面(\(n) 個分頁)", bundle: AppLanguage.bundle) : String(localized: "網頁版還沒有存版面", bundle: AppLanguage.bundle)
            if n > 0, model.compact, model.codePath.last != .editor { model.codePath.append(.editor) }
        } catch {
            notice = error.localizedDescription
        }
    }
}

/// iPhone 和窄視窗:原本的一層層點進去;打開檔案推進單格編輯畫面
struct CompactCodeLayout: View {
    @Environment(AppModel.self) private var model
    @State private var notice: String?

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.codePath) {
            Group {
                if model.keepsContent, let p = model.current {
                    CodeHome(project: p).id(p.id)
                } else {
                    ContentUnavailableView("還沒有專案", systemImage: "tray")
                }
            }
            .modifier(DrawerPanel(mode: .code))
            .modifier(ProjectChrome())
            .toolbar { CodeToolbarItems(notice: $notice) }
            .navigationDestination(for: CodeRoute.self) { CodeDestination(route: $0) }
        }
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) { Button("好") {} }
    }
}

/// iPad:側欄版面(像「檔案」app、Mac 上的 Xcode):左邊「檔案|版本控制」,右邊分割編輯區。
/// 自己排兩欄(系統的分割視圖直式時會把側欄蓋在編輯區上面),直式橫式都並排;左上角按鈕收起/打開側欄
struct RegularCodeLayout: View {
    @Environment(AppModel.self) private var model
    @AppStorage("codeSidebar") private var showSidebar = true
    @State private var notice: String?

    var body: some View {
        NavigationStack {
            let sidebarVisible = showSidebar && !model.isReaderFullScreen
            HStack(spacing: 0) {
                Group {
                    if model.keepsContent, let p = model.current {
                        CodeSidebarNavigation(project: p).id(p.id)
                    } else {
                        ContentUnavailableView("還沒有專案", systemImage: "tray")
                    }
                }
                .environment(\.codeSidebarColumn, true)
                .frame(width: sidebarVisible ? 320 : 0)
                .clipped()
                .opacity(sidebarVisible ? 1 : 0)
                .allowsHitTesting(sidebarVisible)
                .accessibilityHidden(!sidebarVisible)
                if sidebarVisible { Divider() }
                Group {
                    if model.keepsContent, let p = model.current {
                        EditorArea(project: p).id(p.id)
                    } else {
                        ContentUnavailableView("還沒有專案", systemImage: "tray")
                    }
                }
                .overlay { if !model.isReaderFullScreen { BallLayer() } }
            }
            .modifier(DrawerPanel(mode: .code))
            .modifier(ProjectChrome())
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { withAnimation(.snappy) { showSidebar.toggle() } } label: { Image(systemName: "sidebar.left") }
                        .accessibilityLabel(showSidebar ? String(localized: "收起側欄", bundle: AppLanguage.bundle) : String(localized: "打開側欄", bundle: AppLanguage.bundle))
                }
                CodeToolbarItems(notice: $notice)
            }
            // 全螢幕時才送出「收起導覽列」;平常什麼都不送。
            // 一直送「自動」的話，開關管家側欄後點專案標題會沒反應。
            // 上方的切換列不收：系統把它收起再放回來後，導覽列不再讓位，會被它蓋住
            .background { if model.isReaderFullScreen { Color.clear.toolbar(.hidden, for: .navigationBar) } }
        }
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) { Button("好") {} }
    }
}

/// 程式碼頁的第一層:檔案 | 版本控制(跟網頁程式碼頁左邊的兩個按鈕一樣)
struct CodeHome: View {
    @Environment(AppModel.self) private var model
    @Environment(\.codeSidebarColumn) private var sidebarColumn
    let project: Project
    @State private var query = ""

    var body: some View {
        Group {
            if sidebarColumn && model.codeSection != "git" {
                FolderView(project: project, dir: "", rootQuery: $query)
            } else {
                VStack(spacing: 0) {
                    if sidebarColumn { CodeSidebarHeader() }
                    CodeHomeControls(query: $query)
                    if model.codeSection == "git" {
                        GitView(project: project)
                    } else {
                        FolderView(project: project, dir: "", rootQuery: $query)
                    }
                }
            }
        }
        .background(Color(.systemGroupedBackground))
        // 在看 worktree 的檔案:導覽列下面一直標著,一鍵回主資料夾
        .safeAreaInset(edge: .top, spacing: 0) { WorktreeViewingBar() }
    }
}

private struct CodeHomeControls: View {
    @Environment(AppModel.self) private var model
    @Binding var query: String

    var body: some View {
        @Bindable var model = model
        Picker("檢視", selection: $model.codeSection) {
            Text("檔案").tag("files")
            Text("版本控制").tag("git")
        }
        .pickerStyle(.segmented)
        .padding(.horizontal).padding(.vertical, 8)
        if model.codeSection != "git" {
            SearchField(prompt: String(localized: "找檔名", bundle: AppLanguage.bundle), text: $query)
                .padding(.horizontal).padding(.bottom, 6)
        }
    }
}

// MARK: - 檔案清單

struct FolderView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.codeSidebarColumn) private var sidebarColumn
    let project: Project
    let dir: String
    @State private var entries: [FileEntry]?
    @State private var error: String?
    /// 最上層的找檔名(搜尋框在 CodeHome,點進資料夾就沒有)
    var rootQuery: Binding<String>?
    private var query: String { rootQuery?.wrappedValue ?? "" }
    @State private var results: [String] = []
    @State private var naming: NameAction?
    @State private var newName = ""
    @State private var trashing: FileEntry?
    // 上傳:傳到哪個資料夾、從哪裡挑
    @State private var uploadBase = ""
    @State private var importing = false
    @State private var importFolder = false
    @State private var pickingPhotos = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var takingPhoto = false
    @State private var dropTargeted = false

    /// 新檔案/新資料夾帶著要建在哪個資料夾(長按資料夾「在這裡新增」)
    enum NameAction: Identifiable {
        case newFile(String), newFolder(String), rename(FileEntry)
        var id: String {
            switch self {
            case .newFile(let d): "newFile-\(d)"
            case .newFolder(let d): "newFolder-\(d)"
            case .rename(let e): "rename-\(e.rel)"
            }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if sidebarColumn {
                CodeSidebarHeader { addMenu }
                if let rootQuery { CodeHomeControls(query: rootQuery) }
            }
            fileList
        }
        .overlay { if entries == nil && error == nil { ProgressView() } }
        .task(id: query) {
            let q = query.trimmingCharacters(in: .whitespaces)
            guard !q.isEmpty else { results = []; return }
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled, model.phase == .ready else { return }
            results = (try? await model.api?.findFiles(project: project.id, query: q)) ?? []
        }
        .task(id: model.showHiddenFiles) { await load() }
        .refreshable { await load() }
        .onChange(of: model.uploads.refresh) { Task { await load() } }
        .onChange(of: model.code.gitChanged) { Task { await load() } }
        .if(!sidebarColumn) {
            $0.toolbar { ToolbarItem(placement: .topBarTrailing) { addMenu } }
        }
        // 上傳:從「檔案」挑(檔案或整個資料夾)、從照片挑、拍照、iPad 拖進來
        .fileImporter(isPresented: $importing, allowedContentTypes: importFolder ? [.folder] : [.item], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result, !urls.isEmpty else { return }
            let base = uploadBase
            Task { await startUpload(to: base) { await model.uploads.importPicked(urls) } }
        }
        .photosPicker(isPresented: $pickingPhotos, selection: $photoItems, maxSelectionCount: 30, selectionBehavior: .ordered, matching: .any(of: [.images, .videos]), preferredItemEncoding: .compatible)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            let base = uploadBase
            Task { await startUpload(to: base) { await model.uploads.importPhotos(items) } }
        }
        .fullScreenCover(isPresented: $takingPhoto) {
            CameraPicker(onPick: { img in
                let base = uploadBase
                Task { await startUpload(to: base) { model.uploads.importPhoto(img) } }
            })
            .ignoresSafeArea()
        }
        .onDrop(of: [.item], delegate: UploadDropDelegate(targeted: $dropTargeted) { providers in
            let base = dir
            Task { await startUpload(to: base) { await model.uploads.importDropped(providers) } }
        })
        .overlay {
            if dropTargeted {
                RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.accent, lineWidth: 3).padding(6).allowsHitTesting(false)
            }
        }
        .alert(alertTitle, isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil } })) {
            TextField("名稱", text: $newName)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            // 先記下要建什麼:按下去對話框就關了,naming 會被清成 nil
            Button("好") { let action = naming; Task { await commitName(action) } }
            Button("取消", role: .cancel) {}
        }
        .confirmationDialog("把「\(trashing?.name ?? "")」移到垃圾桶?", isPresented: Binding(get: { trashing != nil }, set: { if !$0 { trashing = nil } }), titleVisibility: .visible) {
            Button("移到垃圾桶", role: .destructive) { if let e = trashing { Task { await op("trash", e.rel) } } }
        } message: {
            Text("會移到電腦的垃圾桶,救得回來。")
        }
    }

    private var fileList: some View {
        List {
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                Section("搜尋結果") {
                    if results.isEmpty { Text("找不到").foregroundStyle(.secondary) }
                    ForEach(results, id: \.self) { rel in
                        FileOpenRow(rel: rel) {
                            Label {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text((rel as NSString).lastPathComponent)
                                    Text(rel).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                            } icon: { Image(systemName: fileIcon(rel)) }
                        }
                        .contextMenu { openMenu(rel) }
                    }
                }
            } else {
                ForEach(entries ?? []) { e in
                    row(e)
                        .contextMenu { menu(e) }
                        .swipeActions(edge: .trailing) {
                            Button(role: .destructive) { trashing = e } label: { Label("移到垃圾桶", systemImage: "trash") }
                            Button { newName = e.name; naming = .rename(e) } label: { Label("重新命名", systemImage: "pencil") }.tint(.gray)
                        }
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    private var addMenu: some View {
        Menu {
            Section {
                Button { newName = ""; naming = .newFile(dir) } label: { Label("新檔案", systemImage: "doc.badge.plus") }
                Button { newName = ""; naming = .newFolder(dir) } label: { Label("新資料夾", systemImage: "folder.badge.plus") }
            }
            Section(dir.isEmpty ? String(localized: "上傳到專案最上層", bundle: AppLanguage.bundle) : String(localized: "上傳到「\((dir as NSString).lastPathComponent)」", bundle: AppLanguage.bundle)) { uploadButtons(to: dir) }
            Section {
                Toggle(isOn: Binding(get: { model.showHiddenFiles }, set: { model.showHiddenFiles = $0 })) {
                    Label("顯示 . 開頭的檔案", systemImage: "eye")
                }
            }
        } label: {
            Image(systemName: "plus")
                .frame(minWidth: 32, minHeight: 36)
        }
        .accessibilityLabel("新增、上傳檔案")
    }

    private var alertTitle: String {
        switch naming {
        case .newFile(let d): d == dir ? String(localized: "新檔案", bundle: AppLanguage.bundle) : String(localized: "在「\((d as NSString).lastPathComponent)」新增檔案", bundle: AppLanguage.bundle)
        case .newFolder(let d): d == dir ? String(localized: "新資料夾", bundle: AppLanguage.bundle) : String(localized: "在「\((d as NSString).lastPathComponent)」新增資料夾", bundle: AppLanguage.bundle)
        case .rename: String(localized: "重新命名", bundle: AppLanguage.bundle)
        case nil: ""
        }
    }

    /// 上傳的四個來源(+ 選單和長按資料夾共用)
    @ViewBuilder
    private func uploadButtons(to base: String) -> some View {
        Button { uploadBase = base; importFolder = false; importing = true } label: { Label("從「檔案」上傳…", systemImage: "arrow.up.doc") }
        Button { uploadBase = base; importFolder = true; importing = true } label: { Label("上傳整個資料夾…", systemImage: "folder") }
        Button { uploadBase = base; pickingPhotos = true } label: { Label("從照片上傳…", systemImage: "photo.on.rectangle") }
        if UIImagePickerController.isSourceTypeAvailable(.camera) {
            Button { uploadBase = base; takingPhoto = true } label: { Label("拍照上傳", systemImage: "camera") }
        }
    }

    private func startUpload(to base: String, _ gather: () async -> [UploadItem]) async {
        guard !Task.isCancelled, model.phase == .ready, let api = model.api else { return }
        guard !model.uploads.running else { model.uploads.notice(String(localized: "還有檔案在上傳,等它傳完", bundle: AppLanguage.bundle)); return }
        let items = await gather()
        guard !Task.isCancelled, model.phase == .ready else { return }
        let pid = project.id
        await model.uploads.upload(items, to: base, project: pid, api: api) { model.phase == .ready && model.currentProjectId == pid }
    }

    @ViewBuilder
    private func row(_ e: FileEntry) -> some View {
        let label = HStack(spacing: 10) {
            Image(systemName: e.isDir ? "folder.fill" : fileIcon(e.name))
                .foregroundStyle(e.isDir ? Theme.accent : .secondary)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 1) {
                Text(e.name).lineLimit(1)
                if !e.isDir, let size = e.size {
                    Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 4)
            if let g = e.git { GitMark(code: g) }
        }
        .opacity(e.ignored == true ? 0.5 : 1)
        if e.isDir {
            CodeRouteLink(route: .folder(e.rel)) { label }
                .accessibilityIdentifier("row-\(e.rel)")
        } else {
            FileOpenRow(rel: e.rel) { label }
        }
    }

    /// iPad:檔案開在右邊/下面(長按選單)
    @ViewBuilder
    private func openMenu(_ rel: String) -> some View {
        if !model.compact {
            Button { model.openCode(.file(rel), zone: .right) } label: { Label("在右邊打開", systemImage: "rectangle.righthalf.inset.filled") }
            Button { model.openCode(.file(rel), zone: .bottom) } label: { Label("在下面打開", systemImage: "rectangle.bottomhalf.inset.filled") }
        }
    }

    /// 長按的動作(寫在這個畫面裡,不另外做成會讀環境的 View:長按選單畫在一般畫面樹外面)
    @ViewBuilder
    private func menu(_ e: FileEntry) -> some View {
        if !e.isDir {
            openMenu(e.rel)
            Button { model.pendingChat = .file(e.rel); model.present(.chat) } label: { Label("問管家這個檔案", systemImage: "bubble.left.and.text.bubble.right") }
        } else {
            Menu { uploadButtons(to: e.rel) } label: { Label("上傳到這個資料夾", systemImage: "square.and.arrow.up") }
            Button { newName = ""; naming = .newFile(e.rel) } label: { Label("在這裡新增檔案", systemImage: "doc.badge.plus") }
            Button { newName = ""; naming = .newFolder(e.rel) } label: { Label("在這裡新增資料夾", systemImage: "folder.badge.plus") }
        }
        Button { newName = e.name; naming = .rename(e) } label: { Label("重新命名", systemImage: "pencil") }
        Button { UIPasteboard.general.string = e.rel } label: { Label("複製路徑", systemImage: "doc.on.doc") }
        Button(role: .destructive) { trashing = e } label: { Label("移到垃圾桶", systemImage: "trash") }
    }

    private func load() async {
        guard !Task.isCancelled, model.phase == .ready else { return }
        do {
            entries = try await model.api?.tree(project: project.id, dir: dir, hidden: model.showHiddenFiles)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func commitName(_ action: NameAction?) async {
        let name = newName.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return }
        let join = { (d: String, n: String) in d.isEmpty ? n : "\(d)/\(n)" }
        switch action {
        case .newFile(let d): await op("mkfile", join(d, name))
        case .newFolder(let d): await op("mkdir", join(d, name))
        case .rename(let e):
            let parent = (e.rel as NSString).deletingLastPathComponent
            await op("rename", e.rel, to: parent.isEmpty ? name : "\(parent)/\(name)")
        case nil: break
        }
    }

    private func op(_ op: String, _ path: String, to: String? = nil) async {
        do {
            try await model.api?.fsOp(project: project.id, op: op, path: path, to: to)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            await load()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// 系統樣式的搜尋框(系統的 .searchable 只能放在導覽列,這個可以放在「檔案|版本控制」下面)
/// 清單裡的一個檔案:點了打開成分頁(iPhone 推進編輯畫面、iPad 開在目前那一格);
/// iPad 上目前開著的檔案標亮,也可以拖到右邊編輯區的某一格
struct FileOpenRow<RowLabel: View>: View {
    @Environment(AppModel.self) private var model
    let rel: String
    @ViewBuilder let label: () -> RowLabel

    var body: some View {
        let open = model.code.activeTab?.id == EditorTab.file(rel).id
        Button { model.openCode(.file(rel)) } label: {
            HStack(spacing: 0) {
                label()
                if model.compact {
                    Spacer(minLength: 6)
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("row-\(rel)")
        .listRowBackground(!model.compact && open ? Theme.accent.opacity(0.14) : nil)
        .if(!model.compact) { $0.draggable(EditorTab.file(rel)) }
    }
}

/// 從「檔案」app 拖檔案進清單 = 上傳;app 裡拖的分頁不算
struct UploadDropDelegate: DropDelegate {
    @Binding var targeted: Bool
    let onDrop: ([NSItemProvider]) -> Void

    func validateDrop(info: DropInfo) -> Bool { !info.hasItemsConforming(to: [.stewardTab]) && info.hasItemsConforming(to: [.item]) }
    func dropEntered(info: DropInfo) { targeted = validateDrop(info: info) }
    func dropExited(info: DropInfo) { targeted = false }
    func dropUpdated(info: DropInfo) -> DropProposal? { validateDrop(info: info) ? DropProposal(operation: .copy) : DropProposal(operation: .forbidden) }

    func performDrop(info: DropInfo) -> Bool {
        targeted = false
        guard validateDrop(info: info) else { return false }
        onDrop(info.itemProviders(for: [.item]))
        return true
    }
}

/// 找檔名。沒在找的時候只是長得像搜尋框的按鈕，點了才換成輸入框。
/// iPad 的檔案側欄跟專案標題在同一個導覽區塊裡，輸入框一直在的話，開關管家側欄後點標題會叫不出選單
struct SearchField: View {
    let prompt: String
    @Binding var text: String
    @FocusState private var focused: Bool
    @State private var editing = false

    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                if editing || !text.isEmpty {
                    TextField(prompt, text: $text)
                        .focused($focused)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .onAppear { if editing { focused = true } }
                    if !text.isEmpty {
                        Button { text = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                            .buttonStyle(.plain)
                            .accessibilityLabel("清除")
                    }
                } else {
                    Text(prompt)
                        .foregroundStyle(.tertiary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .background(Color(.tertiarySystemFill), in: Capsule())
            .contentShape(Capsule())
            .onTapGesture { if !editing { editing = true } }
            .accessibilityElement(children: editing || !text.isEmpty ? .contain : .combine)
            .accessibilityAddTraits(editing || !text.isEmpty ? [] : .isButton)
            if focused {
                Button("取消") { text = ""; focused = false; editing = false }
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: focused)
        // 離開輸入框又沒有字，就變回按鈕
        .onChange(of: focused) { _, f in if !f && text.isEmpty { editing = false } }
    }
}

/// Git 標記(跟網頁的檔案樹一樣:U 新檔、M 修改、A 新增、D 刪除、! 衝突、• 資料夾裡有變更)
struct GitMark: View {
    let code: String
    var body: some View {
        Text(code)
            .font(.caption.monospaced().bold())
            .foregroundStyle(gitColor(code))
            .accessibilityLabel(gitLabel(code))
    }
}

func gitColor(_ code: String) -> Color {
    switch code {
    case "U", "?", "A": .green
    case "M", "R": .orange
    case "D": .red
    case "!": .red
    default: .secondary
    }
}

func gitLabel(_ code: String) -> String {
    switch code {
    case "U", "?": String(localized: "新檔案", bundle: AppLanguage.bundle)
    case "A": String(localized: "新增", bundle: AppLanguage.bundle)
    case "M": String(localized: "修改過", bundle: AppLanguage.bundle)
    case "D": String(localized: "刪除", bundle: AppLanguage.bundle)
    case "R": String(localized: "改名", bundle: AppLanguage.bundle)
    case "!": String(localized: "衝突", bundle: AppLanguage.bundle)
    default: String(localized: "裡面有變更", bundle: AppLanguage.bundle)
    }
}

/// 依副檔名挑 SF Symbols 圖示
func fileIcon(_ name: String) -> String {
    switch (name as NSString).pathExtension.lowercased() {
    case "swift", "ts", "tsx", "js", "jsx", "mjs", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "m", "sh", "zsh": "chevron.left.forwardslash.chevron.right"
    case "md", "markdown", "txt", "rtf": "doc.plaintext"
    case "json", "yml", "yaml", "toml", "xml", "plist": "curlybraces"
    case "png", "jpg", "jpeg", "gif", "webp", "heic", "svg": "photo"
    case "pdf": "doc.richtext"
    case "doc", "docx": "doc.text"
    case "xls", "xlsx", "xlsm", "csv": "tablecells"
    case "ppt", "pptx": "rectangle.on.rectangle"
    case "ipynb": "book.pages"
    case "tex", "bib": "function"
    case "html", "css": "globe"
    default: "doc"
    }
}

// MARK: - 打開一個檔案

struct FileView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    let project: Project
    let path: String
    /// 這個分頁的 id:編輯中還沒存的內容記在版面資料裡(切分頁、重開 app 都還在)
    var tabId: String?
    /// 在分割編輯區的格子裡:用格子自己的動作列,不用導覽列
    var embedded = false
    /// 是目前這一格(⌘S、⌘F 只給它)
    var isActive = true
    @StateObject private var markup = PDFMarkupSession()
    @StateObject private var markdownEditor = MarkdownEditorController()
    @State private var pdfConflict: PdfConflict?
    @State private var pdfDocument: PDFDocument?
    @State private var file: CodeFile?
    /// 開始編輯時檔案的指紋(存檔時偵測別人改過)
    @State private var baseHash: String?
    @State private var error: String?
    @State private var data: Data?
    @State private var showPreview = true
    @State private var previewReloadToken = 0
    @State private var editing = false
    @State private var draft = ""
    @State private var saving = false
    @State private var conflict: SaveConflict?
    @State private var quickLookURL: URL?
    @State private var saveError: String?
    @State private var quickLookedOnce = false
    /// 很大的檔案多載入的行數(跟網頁「載入更多」一樣每次多 2000 行)
    @State private var more = 0
    /// 目前顯示的內容的指紋:電腦上的檔案改了(agent 改檔)就自動重新載入
    @State private var stamp: String?
    @State private var gone = false
    @State private var note: String?
    /// 點行號選取的行(問管家、開工作卡、複製)
    @State private var lineSel: ClosedRange<Int>?
    /// 這一格剛變成目前這一格的時間(那一下點擊是用來換格子的,不切全螢幕)
    @State private var activatedAt = Date.distantPast
    /// Markdown 的網頁排版載不到(沒網路):改用原生的簡單預覽
    @State private var mdFallback = false
    @State private var finding = false
    @State private var findText = ""
    @State private var findIndex = 0
    @FocusState private var findFocused: Bool
    @State private var showHistory = false

    private var ext: String { (path as NSString).pathExtension.lowercased() }
    private var isMarkdown: Bool { ["md", "markdown", "mdx"].contains(ext) }
    private var isHTML: Bool { ["html", "htm"].contains(ext) }
    private var isNotebook: Bool { ext == "ipynb" }
    private var compactFile: Bool { !embedded && sizeClass == .compact }

    var body: some View {
        dialogs(lifecycle(chrome))
    }

    /// 內容 + 導覽列/動作列。
    /// 格子裡:動作列和提示列直接排在內容上面(用浮在上面的列的話,iPad 格子裡的編輯框會拿不到焦點);
    /// 不在格子裡:提示列浮在上面;iPhone 的閱讀動作在底部工具列，編輯動作在導覽列
    private var chrome: some View {
        VStack(spacing: 0) {
            if embedded && !fullScreen { topBars }
            Group {
                if let error {
                    ContentUnavailableView("打不開", systemImage: "exclamationmark.triangle", description: Text(error))
                } else if let file {
                    content(file)
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .if(!embedded) {
            $0.navigationTitle((path as NSString).lastPathComponent)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
                .safeAreaInset(edge: .top, spacing: 0) { if !fullScreen { topBars } }
                .if(compactFile) { view in
                    view.toolbar(.hidden, for: .tabBar)
                        .toolbar(fullScreen ? .hidden : .automatic, for: .navigationBar, .bottomBar)
                }
                .if(!compactFile) { $0.toolbar(fullScreen ? .hidden : .automatic, for: .navigationBar, .tabBar) }
                .if(compactFile) { view in
                    Group {
                        if #available(iOS 26.0, *) { view.navigationSubtitle(project.name) } else { view }
                    }
                }
        }
        // iPad 的導覽列由外層統一控制，縮成零的格子不改工具列的顯示狀態。
        .background {
            // 外接鍵盤 Esc 也能結束全螢幕
            if fullScreen { Button("結束全螢幕") { toggleFullScreen() }.keyboardShortcut(.escape, modifiers: []).hidden() }
        }
    }

    // MARK: 全螢幕閱讀(點一下畫面切換,像「照片」「檔案」app)

    /// 全螢幕記的是哪一個分頁(沒有分頁就用路徑)
    private var readerKey: String { tabId ?? "file:\(path)" }
    private var fullScreen: Bool { model.readerFullScreen == readerKey }
    /// 看(不是編輯)的時候才能全螢幕:編輯中、選行、尋找時點一下不切換
    private var canFullScreen: Bool {
        guard let f = file, !isHTML, !editing, !markup.blocksReload, lineSel == nil, !finding else { return false }
        return ["text", "image", "pdf"].contains(f.kind)
    }

    private func toggleFullScreen() {
        // iPad 分割:點別格先只是換到那一格(PDF、圖片收不到格子的點擊,這裡自己換),再點一下才全螢幕。
        // PDF、圖片的單擊要等雙擊沒成立才算,那時格子可能已經被點成目前這一格:剛換過來的這一下也不算
        if embedded && !fullScreen && (!isActive || Date.now.timeIntervalSince(activatedAt) < 0.6) {
            if !isActive, let tabId, let p = model.code.paneOf(tab: tabId) { model.code.focus(p) }
            return
        }
        guard fullScreen || canFullScreen else { return }
        withAnimation(.easeInOut(duration: 0.2)) { model.readerFullScreen = fullScreen ? nil : readerKey }
    }

    /// 載入、監看、記下編輯中的內容
    private func lifecycle(_ v: some View) -> some View {
        v
        .task { await load() }
        // 沒在編輯時每 4 秒看一次電腦上的檔案有沒有被改(跟網頁一樣)
        .task(id: editing) { await watch() }
        .onChange(of: file?.content) { _, c in if file?.kind == "text", !editing, let c, let tabId { model.code.texts[tabId] = c } }
        .onChange(of: draft) { _, d in
            guard editing, let tabId else { return }
            model.code.texts[tabId] = d
            model.code.setDraft(tabId, EditorDraft(text: d, baseHash: baseHash ?? file?.hash), dirty: d != file?.content)
        }
        .onChange(of: editing) { _, e in
            guard !e, let tabId else { return }
            model.code.setDraft(tabId, nil, dirty: false)
            if let c = file?.content { model.code.texts[tabId] = c }
        }
        .onChange(of: findText) { findIndex = 0 }
        .onDisappear {
            if let tabId { model.code.texts[tabId] = nil }
            if fullScreen { model.readerFullScreen = nil }
        }
        // 換到別的分頁、開始編輯:結束全螢幕
        .onChange(of: isActive) { _, a in
            if a { activatedAt = .now }
            if !a, fullScreen { model.readerFullScreen = nil }
        }
        .onChange(of: editing) { _, e in if e, fullScreen { model.readerFullScreen = nil } }
    }

    /// Quick Look、歷史版本、存檔失敗、被改過的提醒
    private func dialogs(_ v: some View) -> some View {
        v
        .quickLookPreview($quickLookURL)
        .fullScreenCover(isPresented: Binding(get: { markup.previewURL != nil }, set: { if !$0 { markup.previewURL = nil } }), onDismiss: {
            Task { await savePDF() }
        }) {
            if let url = markup.previewURL {
                PDFMarkupPreview(url: url) { editedURL in
                    do { try markup.update(from: editedURL) }
                    catch { saveError = error.localizedDescription }
                } onDismiss: {
                    markup.previewURL = nil
                }
                .ignoresSafeArea()
            }
        }
        .confirmationDialog("檔案在你開啟之後被改過了", isPresented: Binding(get: { pdfConflict != nil }, set: { if !$0 { pdfConflict = nil } }), titleVisibility: .visible) {
            Button("重新載入", role: .destructive) { Task { await reloadPDF() } }
            Button("蓋過去", role: .destructive) { Task { await savePDF(force: true) } }
            Button("取消", role: .cancel) {}
        } message: {
            Text("重新載入會捨棄還沒存的標註。蓋過去會用目前的 PDF 和標註取代電腦上的版本。")
        }
        .sheet(isPresented: $showHistory) {
            OfficeHistoryView(project: project, path: path) { Task { await reloadFromDisk(note: String(localized: "已還原", bundle: AppLanguage.bundle)) } }
        }
        .alert("存檔失敗", isPresented: Binding(get: { saveError != nil }, set: { if !$0 { saveError = nil } })) {
            Button("好") {}
        } message: {
            Text(saveError ?? "")
        }
        .alert("檔案在你打開之後被改過了", isPresented: Binding(get: { conflict != nil }, set: { if !$0 { conflict = nil } })) {
            Button("用我的覆蓋", role: .destructive) { Task { await save(force: true) } }
            Button("放棄我的、載入新版") {
                if let c = conflict { file?.content = c.diskContent; file?.hash = c.diskHash; stamp = c.diskHash; draft = c.diskContent }
                editing = false
                baseHash = nil
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("可能是 agent 或電腦上的編輯器改的。")
        }
    }

    @ViewBuilder
    private func content(_ f: CodeFile) -> some View {
        switch f.kind {
        case "text":
            if editing {
                if isMarkdown {
                    VStack(spacing: 0) {
                        MarkdownToolbar(controller: markdownEditor, project: project.id, path: path) { saveError = $0 }
                        MarkdownEditor(text: $draft, finding: $finding, controller: markdownEditor)
                    }
                } else {
                    TextEditor(text: $draft)
                        .font(.system(.footnote, design: .monospaced))
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .scrollContentBackground(.hidden)
                        .padding(.horizontal, 8)
                        .findNavigator(isPresented: $finding)
                }
            } else if isNotebook && showPreview, let d = (f.content ?? "").data(using: .utf8) {
                NotebookView(json: d).modifier(ReaderTap(fullScreen: fullScreen) { toggleFullScreen() })
            } else if isHTML && showPreview {
                HTMLPreviewView(project: project.id, path: path, reloadToken: previewReloadToken)
            } else if isMarkdown && showPreview {
                if mdFallback {
                    MarkdownFallbackView(project: project.id, path: path, source: f.content ?? "")
                        .modifier(ReaderTap(fullScreen: fullScreen) { toggleFullScreen() })
                } else {
                    // 跟網頁一樣的排版(表格、圖片、HTML、清單…);點連結照常、點其他地方切換全螢幕
                    MarkdownWebView(project: project.id, path: path, source: f.content ?? "", onTap: { toggleFullScreen() }, onFallback: { mdFallback = true })
                        .accessibilityAction(named: fullScreen ? String(localized: "結束全螢幕", bundle: AppLanguage.bundle) : String(localized: "全螢幕", bundle: AppLanguage.bundle)) { toggleFullScreen() }
                }
            } else {
                CodeText(
                    project: project.id, path: path,
                    text: f.content ?? "",
                    truncated: f.truncated.map { String(localized: "檔案太大,只顯示開頭和結尾各 \($0.shown) 行(共 \($0.total) 行)", bundle: AppLanguage.bundle) },
                    onMore: f.truncated == nil ? nil : { more += 2000; Task { await reloadFromDisk(note: nil) } },
                    find: finding ? findText : "",
                    findIndex: findIndex,
                    // 只顯示頭尾的大檔行號不連續:不給選
                    selection: f.truncated == nil ? $lineSel : nil
                )
                .modifier(ReaderTap(fullScreen: fullScreen) { toggleFullScreen() })
            }
        case "image":
            if let data, let img = UIImage(data: data) {
                ZoomableImage(image: img) { toggleFullScreen() }
                    .ignoresSafeArea(edges: fullScreen ? .all : [])
                    .accessibilityAction(named: fullScreen ? String(localized: "結束全螢幕", bundle: AppLanguage.bundle) : String(localized: "全螢幕", bundle: AppLanguage.bundle)) { toggleFullScreen() }
            } else { ProgressView() }
        case "pdf":
            if let pdfDocument {
                PDFKitView(document: pdfDocument, project: project.id, path: path) { toggleFullScreen() }
                    .ignoresSafeArea(edges: fullScreen ? .all : .bottom)
                    .accessibilityAction(named: fullScreen ? String(localized: "結束全螢幕", bundle: AppLanguage.bundle) : String(localized: "全螢幕", bundle: AppLanguage.bundle)) { toggleFullScreen() }
            } else { ProgressView() }
        case "office":
            VStack(spacing: 16) {
                Image(systemName: fileIcon(path)).font(.system(size: 56)).foregroundStyle(.secondary)
                Text((path as NSString).lastPathComponent).font(.headline)
                Button("用 Quick Look 預覽") { Task { await openQuickLook() } }.buttonStyle(.borderedProminent)
                Button { showHistory = true } label: { Label("歷史版本", systemImage: "clock.arrow.circlepath") }.buttonStyle(.bordered)
                Text("要編輯 Word / Excel / PowerPoint,在電腦上用 Office 打開").font(.footnote).foregroundStyle(.secondary)
            }
            .padding()
        case "toolarge":
            ContentUnavailableView("檔案太大", systemImage: "doc.badge.ellipsis", description: Text("超過能預覽的大小。"))
        default:
            ContentUnavailableView("不是文字檔", systemImage: "doc.questionmark", description: Text("這個檔案沒辦法在這裡預覽。"))
        }
    }

    private var canEdit: Bool { file?.kind == "text" && file?.readonly != true && (!isNotebook || !showPreview) }
    private var hasPreview: Bool { file?.kind == "text" && (isMarkdown || isHTML || isNotebook) }

    private func startEdit() {
        guard let f = file else { return }
        draft = f.content ?? ""
        baseHash = f.hash
        lineSel = nil
        editing = true
        showPreview = false
    }

    private func cancelEdit() {
        editing = false
        draft = file?.content ?? ""
        baseHash = nil
    }

    /// 「⋯」選單(導覽列和格子的動作列共用)
    @ViewBuilder
    private var moreMenu: some View {
        if let f = file, f.kind == "text", !editing, !((isMarkdown || isHTML) && showPreview), !(isNotebook && showPreview) {
            Button { finding = true; findFocused = true } label: { Label("在檔案中尋找", systemImage: "magnifyingglass") }
            if f.truncated == nil {
                Button { lineSel = 1...1 } label: { Label("選取幾行來問管家或開工作卡", systemImage: "text.line.first.and.arrowtriangle.forward") }
            }
        }
        if file?.kind == "office" {
            Button { showHistory = true } label: { Label("歷史版本", systemImage: "clock.arrow.circlepath") }
        }
        Button { UIPasteboard.general.string = path } label: { Label("複製路徑", systemImage: "doc.on.doc") }
        Button { model.present(.web(.codeEditor)) } label: { Label("在網頁版編輯器打開", systemImage: "safari") }
    }

    @ViewBuilder
    private var moreMenuCompact: some View {
        if file?.kind == "office" {
            Button { showHistory = true } label: { Label("歷史版本", systemImage: "clock.arrow.circlepath") }
        }
        Button { UIPasteboard.general.string = path } label: { Label("複製路徑", systemImage: "doc.on.doc") }
        Button { model.present(.web(.codeEditor)) } label: { Label("在網頁版編輯器打開", systemImage: "safari") }
    }

    @ViewBuilder
    private var compactBottomBar: some View {
        if file?.kind == "text" {
            Button { showPreview = false; finding = true; findFocused = true } label: { Image(systemName: "magnifyingglass") }
                .accessibilityLabel("在檔案中尋找")
                .accessibilityIdentifier("file-find")
            Spacer()
            Button { showPreview = false; lineSel = 1...1 } label: { Image(systemName: "list.number") }
                .disabled(file?.truncated != nil)
                .accessibilityLabel("選取幾行來問管家或開工作卡")
                .accessibilityIdentifier("file-select-lines")
            Spacer()
        }
        ToolbarCatButton { model.pendingChat = .file(path); model.present(.chat) }
        Spacer()
        if hasPreview {
            Button { showPreview.toggle() } label: { showPreview ? Text("原文") : Text("預覽") }
                .accessibilityIdentifier("file-preview-toggle")
            Spacer()
        }
        Menu { moreMenuCompact } label: { Image(systemName: "ellipsis.circle") }
            .accessibilityLabel("更多")
            .accessibilityIdentifier("file-more")
    }

    /// 格子裡的動作列(像 Xcode 編輯器上方那一條):路徑、預覽/原文、編輯(或取消/儲存)、尋找、⋯
    private var actionBar: some View {
        HStack(spacing: 14) {
            Text(path).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
            Spacer(minLength: 4)
            if editing {
                Button("取消") { cancelEdit() }
                Button { Task { await save(force: false) } } label: {
                    if saving { ProgressView() } else { Text("儲存").bold() }
                }
                .keyboardShortcut(isActive ? KeyboardShortcut("s", modifiers: .command) : nil)
                .disabled(saving || draft == file?.content)
            } else {
                if hasPreview {
                    Picker("檢視", selection: $showPreview) {
                        Text("預覽").tag(true)
                        Text("原文").tag(false)
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 110)
                }
                if canEdit { Button("編輯") { startEdit() } }
            }
            if file?.kind == "text" {
                Button { finding.toggle() } label: { Image(systemName: "magnifyingglass") }
                    .keyboardShortcut(isActive ? KeyboardShortcut("f", modifiers: .command) : nil)
                    .accessibilityLabel("在檔案中尋找")
            }
            Menu { moreMenu } label: { Image(systemName: "ellipsis.circle") }
                .accessibilityLabel("更多")
        }
        .font(.subheadline)
        .buttonStyle(.borderless)
        .padding(.horizontal, 12)
        .frame(height: 38)
        .background(.bar)
        .overlay(alignment: .bottom) { Divider() }
    }

    /// 導覽列上的按鈕(格子裡不用,改用格子自己的動作列)
    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if !embedded { navToolbar }
        if compactFile && !editing {
            ToolbarItemGroup(placement: .bottomBar) { compactBottomBar }
        }
    }

    @ToolbarContentBuilder
    private var navToolbar: some ToolbarContent {
        if editing {
            ToolbarItem(placement: .cancellationAction) {
                Button("取消") { cancelEdit() }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button { Task { await save(force: false) } } label: {
                    if saving { ProgressView() } else { Text("儲存").bold() }
                }
                .keyboardShortcut("s", modifiers: .command)
                .disabled(saving || draft == file?.content)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { finding.toggle() } label: { Image(systemName: "magnifyingglass") }
                    .keyboardShortcut("f", modifiers: .command)
                    .accessibilityLabel("在檔案中尋找")
            }
        } else {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if !compactFile, hasPreview {
                    Picker("檢視", selection: $showPreview) {
                        Text("預覽").tag(true)
                        Text("原文").tag(false)
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 120)
                }
                if canEdit {
                    Button("編輯") { startEdit() }
                }
                if !compactFile {
                    Menu { moreMenu } label: { Image(systemName: "ellipsis.circle") }
                        .accessibilityLabel("更多")
                }
            }
        }
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            let f = try await api.readFile(project: project.id, path: path, more: more)
            file = f
            stamp = f.hash
            if let tabId {
                if let d = model.code.drafts[tabId], f.kind == "text" {
                    draft = d.text
                    baseHash = d.baseHash
                    editing = true
                    showPreview = false
                    model.code.texts[tabId] = d.text
                } else if let c = f.content {
                    model.code.texts[tabId] = c
                }
            }
            if let o = model.codeOpenLines, o.path == path { model.codeOpenLines = nil; if f.kind == "text", f.truncated == nil { lineSel = o.lines; showPreview = false } }
            if let o = model.codeOpenFind, o.path == path { model.codeOpenFind = nil; if f.kind == "text" { findText = o.text; finding = true; showPreview = false } }
            if f.kind == "pdf" || f.kind == "image" {
                let raw = try await api.rawFile(project: project.id, path: path)
                data = raw
                if f.kind == "pdf" { pdfDocument = PDFDocument.forDisplay(raw) }
            }
            // Office 檔第一次打開時自動用 Quick Look 預覽(只一次;之後用按鈕)
            if f.kind == "office", !quickLookedOnce, tabId.map({ !model.code.quickLooked.contains($0) }) ?? true {
                quickLookedOnce = true
                if let tabId { model.code.quickLooked.insert(tabId) }
                await openQuickLook()
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Office 檔:下載到暫存資料夾,用 iPhone 內建的 Quick Look 預覽
    private func openQuickLook() async {
        guard let api = model.api else { return }
        do {
            let d = try await api.rawFile(project: project.id, path: path)
            let url = FileManager.default.temporaryDirectory.appendingPathComponent((path as NSString).lastPathComponent)
            try d.write(to: url, options: .atomic)
            quickLookURL = url
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// 電腦上的檔案被改了(agent 改檔、Office 存檔、LaTeX 重新產生 PDF)就重新載入;被刪掉就提示
    private func watch() async {
        guard !editing else { return }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled, model.phase == .ready, !editing, !markup.blocksReload, model.mode == .code, let api = model.api, let f = file, ["text", "image", "pdf", "office"].contains(f.kind) else { continue }
            guard let st = try? await api.stamps(project: project.id, paths: [path])[path], !Task.isCancelled, model.phase == .ready, !editing, !markup.blocksReload else { continue }
            if st.gone == true { gone = true; continue }
            gone = false
            guard let h = st.hash else { continue }
            if stamp == nil { stamp = h } else if h != stamp { await reloadFromDisk(note: String(localized: "電腦上的檔案改過了,已更新", bundle: AppLanguage.bundle)) }
        }
    }

    private func reloadFromDisk(note msg: String?) async {
        guard !Task.isCancelled, model.phase == .ready, let api = model.api else { return }
        do {
            let f = try await api.readFile(project: project.id, path: path, more: more)
            guard !Task.isCancelled, model.phase == .ready, !editing, !markup.blocksReload else { return }
            if f.kind == "image" || f.kind == "pdf" {
                let raw = try await api.rawFile(project: project.id, path: path)
                guard !Task.isCancelled, model.phase == .ready, !editing, !markup.blocksReload else { return }
                data = raw
                if f.kind == "pdf" { pdfDocument = PDFDocument.forDisplay(raw) }
            }
            file = f
            previewReloadToken += 1
            if let h = f.hash { stamp = h } else if let h = try? await api.stamps(project: project.id, paths: [path])[path]?.hash { stamp = h }
            if let msg { flash(msg) }
        } catch {}
    }

    private func beginPDFMarkup() {
        guard file?.fromTex != true, let data, !markup.saving else { return }
        if markup.editedData != nil {
            Task { await savePDF() }
            return
        }
        do {
            try markup.begin(data: data, path: path, hash: file?.hash)
            if markup.previewURL == nil { Task { await savePDF() } }
        } catch {
            saveError = error.localizedDescription
        }
    }

    private func savePDF(force: Bool = false) async {
        guard !Task.isCancelled, model.phase == .ready, let api = model.api else { return }
        do {
            guard let saved = try await markup.save(api: api, project: project.id, path: path, force: force) else { return }
            file?.hash = saved.hash
            stamp = saved.hash
            data = saved.data
            pdfDocument = PDFDocument.forDisplay(saved.data)
            model.code.gitChanged += 1
            flash(String(localized: "已儲存", bundle: AppLanguage.bundle))
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch let conflict as PdfConflict {
            pdfConflict = conflict
        } catch {
            saveError = error.localizedDescription
        }
    }

    private func reloadPDF() async {
        guard let api = model.api else { return }
        do {
            let f = try await api.readFile(project: project.id, path: path)
            let raw = try await api.rawFile(project: project.id, path: path)
            markup.discard()
            file = f
            stamp = f.hash
            data = raw
            pdfDocument = PDFDocument.forDisplay(raw)
        } catch {
            saveError = error.localizedDescription
        }
    }

    private func flash(_ msg: String) {
        withAnimation { note = msg }
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            if note == msg { withAnimation { note = nil } }
        }
    }

    /// 上面的提示列:檔案被刪了、已更新、尋找、選取的行
    @ViewBuilder
    private var topBars: some View {
        VStack(spacing: 0) {
            if embedded { actionBar }
            if gone {
                Label("這個檔案已經被刪除或改名了", systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote).foregroundStyle(.orange)
                    .frame(maxWidth: .infinity).padding(8).background(.bar)
            } else if let note {
                Label(note, systemImage: "arrow.triangle.2.circlepath")
                    .font(.footnote).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity).padding(8).background(.bar)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
            if file?.kind == "pdf" {
                HStack(spacing: 12) {
                    if file?.fromTex == true {
                        Text("這是 LaTeX 產生的 PDF,請改 .tex").font(.caption).foregroundStyle(.secondary)
                            .accessibilityIdentifier("pdf-latex-notice")
                    } else {
                        Button(action: beginPDFMarkup) { Label("標示", systemImage: "pencil.tip.crop.circle") }
                            .accessibilityIdentifier("pdf-markup")
                            .disabled(pdfDocument == nil || markup.previewURL != nil || markup.saving)
                        if markup.saving { ProgressView().accessibilityIdentifier("pdf-markup-saving") }
                        #if DEBUG
                        if markup.editedData != nil {
                            Text(verbatim: "Unsaved PDF markup")
                                .accessibilityIdentifier("pdf-markup-unsaved")
                        }
                        #endif
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12).padding(.vertical, 6).background(.bar)
            }
            if finding && !editing { findBar }
            if let sel = lineSel, !editing { selectionBar(sel) }
        }
    }

    private var findHits: [Int] { CodeText.matches((file?.content ?? "").components(separatedBy: "\n"), findText) }

    private var findBar: some View {
        let hits = findHits
        return HStack(spacing: 10) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("在檔案中尋找", text: $findText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($findFocused)
                .onSubmit { if !hits.isEmpty { findIndex = (findIndex + 1) % hits.count } }
            if !findText.isEmpty {
                Text(hits.isEmpty ? String(localized: "找不到", bundle: AppLanguage.bundle) : "\(min(findIndex, hits.count - 1) + 1)/\(hits.count)")
                    .font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
            Button { findIndex = (findIndex - 1 + hits.count) % max(hits.count, 1) } label: { Image(systemName: "chevron.up") }
                .disabled(hits.isEmpty).accessibilityLabel("上一個")
            Button { findIndex = (findIndex + 1) % max(hits.count, 1) } label: { Image(systemName: "chevron.down") }
                .disabled(hits.isEmpty).accessibilityLabel("下一個")
            Button("完成") { finding = false; findText = "" }
        }
        .padding(.horizontal).padding(.vertical, 8)
        .background(.bar)
        .onAppear { findFocused = true }
    }

    private func selectionBar(_ sel: ClosedRange<Int>) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(lineLabel(sel)).font(.subheadline.weight(.semibold)).monospacedDigit()
                Spacer(minLength: 4)
                Button("問管家") { askLines(sel) }
                Button("開工作卡") { cardLines(sel) }
                Button("複製") { UIPasteboard.general.string = lineText(sel); flash(String(localized: "已複製 \(lineLabel(sel))", bundle: AppLanguage.bundle)); lineSel = nil }
                Button { lineSel = nil } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                    .buttonStyle(.plain).accessibilityLabel("取消選取")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            Text("點左邊的行號選取;再點另一個行號選一段範圍").font(.caption2).foregroundStyle(.secondary)
        }
        .padding(.horizontal).padding(.vertical, 8)
        .background(.bar)
    }

    private func lineLabel(_ sel: ClosedRange<Int>) -> String {
        sel.lowerBound == sel.upperBound ? String(localized: "第 \(sel.lowerBound) 行", bundle: AppLanguage.bundle) : String(localized: "第 \(sel.lowerBound)–\(sel.upperBound) 行", bundle: AppLanguage.bundle)
    }

    private func lineText(_ sel: ClosedRange<Int>) -> String {
        let lines = (file?.content ?? "").components(separatedBy: "\n")
        let lo = max(1, sel.lowerBound), hi = min(lines.count, sel.upperBound)
        return lo <= hi ? lines[(lo - 1)..<hi].joined(separator: "\n") : ""
    }

    /// 選取的行 → 問管家(當成引用,跟網頁編輯器右鍵「問管家」一樣)
    private func askLines(_ sel: ClosedRange<Int>) {
        model.pendingChat = .quote(ChatQuote(path: path, from: sel.lowerBound, to: sel.upperBound, text: lineText(sel)))
        lineSel = nil
        model.present(.chat)
    }

    /// 選取的行 → 請管家擬工作卡(跟圈選的「開工作卡」一樣,擬好可以改再放進提案)
    private func cardLines(_ sel: ClosedRange<Int>) {
        model.pendingChat = .draft(String(localized: "依照這段程式碼開工作卡\n出處:\(path) \(lineLabel(sel))\n內容:\n```\n\(lineText(sel).prefix(3000))\n```", bundle: AppLanguage.bundle))
        lineSel = nil
        model.present(.chat)
    }

    private func save(force: Bool) async {
        guard let api = model.api else { return }
        saving = true
        defer { saving = false }
        do {
            let hash = try await api.saveFile(project: project.id, path: path, content: draft, baseHash: baseHash ?? file?.hash, force: force)
            file?.content = draft
            file?.hash = hash
            stamp = hash
            previewReloadToken += 1
            baseHash = nil
            editing = false
            model.code.gitChanged += 1
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch let c as SaveConflict {
            conflict = c
        } catch {
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            saveError = error.localizedDescription
        }
    }
}

/// 唯讀的程式碼:左邊行號、等寬字、可以左右捲(長行不折)。
/// 尋找時符合的行標黃色、目前這個捲過去;點行號選行(再點另一個行號選一段範圍)
struct CodeText: View {
    @Environment(AppModel.self) private var model
    let project: String
    let path: String
    let text: String
    var truncated: String?
    var onMore: (() -> Void)?
    var find = ""
    var findIndex = 0
    var selection: Binding<ClosedRange<Int>?>?
    @State private var topLine: Int?
    @State private var horizontalOffset: CGFloat = 0
    @State private var restoreX: CGFloat?
    @State private var appeared = false

    /// 含有關鍵字的行(從 0 開始,不分大小寫)
    static func matches(_ lines: [String], _ q: String) -> [Int] {
        let q = q.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return [] }
        return lines.indices.filter { lines[$0].range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
    }

    /// 程式碼的字型(跟下面的 .footnote 等寬字一樣,量寬度用)
    private static var uiFont: UIFont { UIFont.monospacedSystemFont(ofSize: UIFont.preferredFont(forTextStyle: .footnote).pointSize, weight: .regular) }
    private static let widthCache = NSCache<NSString, NSNumber>()

    /// 最長那一行的寬度:先用字數挑出最長的幾行(中日韓字、emoji 算兩格、tab 算四格),再實際量
    static func longestLineWidth(_ lines: [String], text: String) -> CGFloat {
        let font = uiFont
        let key = "\(text.hashValue)-\(text.utf16.count)-\(font.pointSize)" as NSString
        if let w = widthCache.object(forKey: key) { return CGFloat(w.doubleValue) }
        let cols = lines.map { line in
            line.unicodeScalars.reduce(0) { n, u in n + (u.value == 9 ? 4 : (u.value >= 0x2E80 || u.properties.isEmojiPresentation) ? 2 : 1) }
        }
        let top = cols.indices.sorted { cols[$0] > cols[$1] }.prefix(6)
        let w = top.map { (lines[$0] as NSString).size(withAttributes: [.font: font]).width }.max() ?? 0
        widthCache.setObject(NSNumber(value: Double(w)), forKey: key)
        return w
    }

    var body: some View {
        let lines = text.components(separatedBy: "\n")
        let width = String(lines.count).count
        let gutter = ("0" as NSString).size(withAttributes: [.font: Self.uiFont]).width * CGFloat(width) + 8 + 12
        let contentWidth = ceil(gutter + Self.longestLineWidth(lines, text: text) + 12)
        let hits = Self.matches(lines, find)
        let hitSet = Set(hits)
        let current = hits.isEmpty ? nil : hits[min(findIndex, hits.count - 1)]
        let sel = selection?.wrappedValue
        GeometryReader { geo in
            ScrollViewReader { proxy in
                ScrollView([.vertical, .horizontal]) {
                    VStack(alignment: .leading, spacing: 0) {
                        if let truncated {
                            HStack(spacing: 12) {
                                Text(truncated).foregroundStyle(.secondary)
                                if let onMore { Button("載入更多", action: onMore) }
                            }
                            .font(.caption)
                            .padding(.bottom, 8)
                        }
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(lines.enumerated()), id: \.offset) { i, line in
                                HStack(alignment: .firstTextBaseline, spacing: 12) {
                                    Text(String(i + 1).leftPad(width))
                                        .foregroundStyle(sel?.contains(i + 1) == true ? AnyShapeStyle(Theme.accent) : AnyShapeStyle(.tertiary))
                                        .padding(.horizontal, 4)
                                        .contentShape(Rectangle())
                                        .onTapGesture { tap(i + 1) }
                                    Text(line.isEmpty ? " " : line)
                                        .textSelection(.enabled)
                                }
                                .font(.system(.footnote, design: .monospaced))
                                .fixedSize(horizontal: true, vertical: false)
                                // 每一行都跟最長那一行一樣寬:清單才會比螢幕寬,手指才拖得動
                                .frame(width: max(contentWidth, geo.size.width - 24), alignment: .leading)
                                .background(background(i, sel: sel, hit: hitSet.contains(i), current: i == current))
                                .id(i)
                            }
                        }
                        .scrollTargetLayout()
                    }
                    .frame(width: max(contentWidth, geo.size.width - 24), alignment: .leading)
                    .padding(.vertical)
                    .padding(.horizontal, 12)
                    .background {
                        ReadingScrollObserver(restore: { scroll in
                            guard appeared else { return false }
                            if let restoreX {
                                let x = min(max(0, restoreX), max(0, scroll.contentSize.width - scroll.bounds.width))
                                scroll.setContentOffset(CGPoint(x: x, y: scroll.contentOffset.y), animated: false)
                            }
                            return true
                        }, onChange: { scroll in
                            horizontalOffset = max(0, scroll.contentOffset.x + scroll.adjustedContentInset.left)
                        })
                    }
                }
                .scrollPosition(id: $topLine, anchor: .topLeading)
                .onChange(of: current) { _, c in
                    if let c { withAnimation { proxy.scrollTo(c, anchor: UnitPoint(x: 0, y: 0.35)) } }
                }
                .onAppear {
                    if let current {
                        proxy.scrollTo(current, anchor: UnitPoint(x: 0, y: 0.35))
                    } else if let sel {
                        proxy.scrollTo(min(max(0, sel.lowerBound - 1), lines.count - 1), anchor: .topLeading)
                    } else if let saved = ReadingPositions.shared.position(project: project, path: path, isDemo: model.isDemo), saved.kind == .text {
                        let line = min(max(0, saved.line), lines.count - 1)
                        restoreX = saved.x
                        horizontalOffset = saved.x
                        topLine = line
                        proxy.scrollTo(line, anchor: .topLeading)
                    }
                    appeared = true
                }
                .onChange(of: topLine) { savePosition() }
                .onChange(of: horizontalOffset) { savePosition() }
                .onDisappear { savePosition(); appeared = false }
            }
        }
        .background(Color(.systemBackground))
    }

    private func savePosition() {
        guard appeared else { return }
        ReadingPositions.shared.save(ReadingPosition(kind: .text, line: topLine ?? 0, x: horizontalOffset),
                                     project: project, path: path, isDemo: model.isDemo)
    }

    private func background(_ i: Int, sel: ClosedRange<Int>?, hit: Bool, current: Bool) -> Color {
        if sel?.contains(i + 1) == true { return Theme.accent.opacity(0.16) }
        if current { return Color.yellow.opacity(0.45) }
        if hit { return Color.yellow.opacity(0.18) }
        return .clear
    }

    /// 點行號:沒選 → 選這行;點同一行 → 取消;點範圍裡面 → 從這行重選;點外面 → 延伸範圍
    private func tap(_ n: Int) {
        guard let selection else { return }
        if let s = selection.wrappedValue {
            if s.lowerBound == n && s.upperBound == n { selection.wrappedValue = nil }
            else if s.contains(n) { selection.wrappedValue = n...n }
            else { selection.wrappedValue = min(s.lowerBound, n)...max(s.upperBound, n) }
        } else {
            selection.wrappedValue = n...n
        }
        UISelectionFeedbackGenerator().selectionChanged()
    }
}

/// 原生 Markdown 預覽依可捲動高度保存比例。
private struct MarkdownFallbackView: View {
    @Environment(AppModel.self) private var model
    let project: String
    let path: String
    let source: String
    @State private var appeared = false
    @State private var saved: ReadingPosition?

    var body: some View {
        ScrollView {
            MarkdownText(source).padding()
                .background {
                    ReadingScrollObserver(restore: { scroll in
                        guard appeared else { return false }
                        if let saved, saved.kind == .markdown {
                            let viewport = scroll.bounds.height - scroll.adjustedContentInset.top - scroll.adjustedContentInset.bottom
                            let y = saved.markdownY(height: scroll.contentSize.height, viewport: viewport)
                            scroll.setContentOffset(CGPoint(x: 0, y: y - scroll.adjustedContentInset.top), animated: false)
                        }
                        return true
                    }, onChange: { scroll in
                        guard appeared else { return }
                        let height = scroll.contentSize.height
                        let viewport = scroll.bounds.height - scroll.adjustedContentInset.top - scroll.adjustedContentInset.bottom
                        let maximum = max(0, height - viewport)
                        let y = min(maximum, max(0, scroll.contentOffset.y + scroll.adjustedContentInset.top))
                        ReadingPositions.shared.save(ReadingPosition(kind: .markdown, fraction: maximum > 0 ? y / maximum : 0,
                                                                     y: y, contentHeight: height),
                                                     project: project, path: path, isDemo: model.isDemo)
                    })
                }
        }
        .onAppear {
            saved = ReadingPositions.shared.position(project: project, path: path, isDemo: model.isDemo)
            appeared = true
        }
        .onDisappear { appeared = false }
    }
}

/// 觀察 SwiftUI 捲動畫面的偏移，並在內容完成配置後還原一次。
private struct ReadingScrollObserver: UIViewRepresentable {
    var restore: (UIScrollView) -> Bool
    var onChange: (UIScrollView) -> Void

    func makeUIView(context: Context) -> Probe { Probe() }
    func updateUIView(_ view: Probe, context: Context) {
        view.restore = restore
        view.onChange = onChange
        view.refresh()
    }

    final class Probe: UIView {
        var restore: (UIScrollView) -> Bool = { _ in false }
        var onChange: (UIScrollView) -> Void = { _ in }
        private weak var scroll: UIScrollView?
        private var observations: [NSKeyValueObservation] = []
        private var restored = false

        override func didMoveToWindow() { super.didMoveToWindow(); refresh() }
        override func layoutSubviews() { super.layoutSubviews(); refresh() }

        func refresh() {
            DispatchQueue.main.async { [weak self] in self?.connect() }
        }

        private func connect() {
            guard window != nil else { return }
            var ancestor = superview
            while let view = ancestor, !(view is UIScrollView) { ancestor = view.superview }
            guard let next = ancestor as? UIScrollView else { return }
            if scroll !== next {
                scroll = next
                restored = false
                observations = [
                    next.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                        MainActor.assumeIsolated { self?.refresh() }
                    },
                    next.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
                        MainActor.assumeIsolated { self?.refresh() }
                    },
                    next.observe(\.bounds, options: [.new]) { [weak self] _, _ in
                        MainActor.assumeIsolated { self?.refresh() }
                    }
                ]
            }
            guard next.bounds.height > 0, next.contentSize.height > 0, next.contentSize.width > 0 else { return }
            if !restored { restored = restore(next) }
            if restored { onChange(next) }
        }
    }
}

extension String {
    func leftPad(_ n: Int) -> String { count >= n ? self : String(repeating: " ", count: n - count) + self }
}

/// 文字類的檢視(程式碼、Markdown、Notebook):點一下切換全螢幕(點行號選行、長按選字照常)
struct ReaderTap: ViewModifier {
    let fullScreen: Bool
    let action: () -> Void

    func body(content: Content) -> some View {
        content
            .contentShape(Rectangle())
            .onTapGesture { action() }
            .accessibilityAction(named: fullScreen ? String(localized: "結束全螢幕", bundle: AppLanguage.bundle) : String(localized: "全螢幕", bundle: AppLanguage.bundle)) { action() }
    }
}

/// PDF、圖片點一下切全螢幕前的檢查:手指放下時畫面還在捲(慣性滑動),那一下是要停住捲動。
/// 單擊要等雙擊失敗才成立(約 0.3 秒),所以往回看 0.5 秒。
enum ReaderScrollGuard {
    static func justScrolled(_ lastScrollAt: CFTimeInterval) -> Bool {
        CACurrentMediaTime() - lastScrollAt < 0.5
    }
}

/// 圖片:系統的縮放(雙指在手指的位置放大、雙擊放大/還原);最小只能縮到圖片寬度剛好塞滿畫面;點一下切換全螢幕
struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    var onTap: () -> Void = {}

    func makeUIView(context: Context) -> ImageZoomView { ImageZoomView(image: image) }
    func updateUIView(_ v: ImageZoomView, context: Context) { v.onTap = onTap }
}

final class ImageZoomView: UIScrollView, UIScrollViewDelegate {
    private let imageView: UIImageView
    var onTap: () -> Void = {}
    /// 圖片寬度剛好塞滿畫面的縮放(最小只能縮到這裡)
    private var fitScale: CGFloat = 0
    /// 最後一次捲動、縮放的時間:剛捲完時的點一下是要停住慣性捲動,不切全螢幕
    private var lastScrollAt: CFTimeInterval = 0

    init(image: UIImage) {
        imageView = UIImageView(image: image)
        super.init(frame: .zero)
        delegate = self
        addSubview(imageView)
        imageView.frame = CGRect(origin: .zero, size: image.size)
        contentSize = image.size
        contentInsetAdjustmentBehavior = .never
        showsHorizontalScrollIndicator = false
        decelerationRate = .fast
        backgroundColor = .systemBackground
        let double = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
        double.numberOfTapsRequired = 2
        let single = UITapGestureRecognizer(target: self, action: #selector(singleTapped))
        single.require(toFail: double)
        addGestureRecognizer(double)
        addGestureRecognizer(single)
        accessibilityIdentifier = "image-view"
    }

    required init?(coder: NSCoder) { fatalError() }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }
    func scrollViewDidZoom(_ scrollView: UIScrollView) { lastScrollAt = CACurrentMediaTime(); center(); report() }
    func scrollViewDidScroll(_ scrollView: UIScrollView) { lastScrollAt = CACurrentMediaTime() }

    /// 縮放(塞滿寬度 = 100%):VoiceOver 和 UI 測試讀這個
    private func report() {
        guard fitScale > 0 else { return }
        accessibilityValue = String(localized: "縮放 \(Int((zoomScale / fitScale * 100).rounded()))%", bundle: AppLanguage.bundle)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let w = imageView.image?.size.width ?? 0
        guard w > 0, bounds.width > 1 else { return }
        let fit = bounds.width / w
        if abs(fit - fitScale) > 0.0001 {
            // 原本就是塞滿寬度(或還沒設過):畫面變寬變窄(轉向、拖格子)後還是塞滿
            let wasFit = fitScale == 0 || zoomScale <= fitScale + 0.0001
            fitScale = fit
            minimumZoomScale = fit
            maximumZoomScale = max(fit * 6, 3)
            if wasFit || zoomScale < fit { zoomScale = fit }
        }
        center()
        report()
    }

    /// 圖比畫面矮(或縮小時比畫面窄)就置中
    private func center() {
        let dx = max(0, (bounds.width - contentSize.width) / 2)
        let dy = max(0, (bounds.height - contentSize.height) / 2)
        let inset = UIEdgeInsets(top: dy, left: dx, bottom: dy, right: dx)
        if contentInset != inset { contentInset = inset }
    }

    @objc private func doubleTapped(_ g: UITapGestureRecognizer) {
        if zoomScale > minimumZoomScale + 0.001 {
            setZoomScale(minimumZoomScale, animated: true)
        } else {
            let s = min(maximumZoomScale, minimumZoomScale * 2.5)
            let p = g.location(in: imageView)
            let size = CGSize(width: bounds.width / s, height: bounds.height / s)
            zoom(to: CGRect(x: p.x - size.width / 2, y: p.y - size.height / 2, width: size.width, height: size.height), animated: true)
        }
    }

    @objc private func singleTapped() {
        guard !ReaderScrollGuard.justScrolled(lastScrollAt) else { return }
        onTap()
    }
}

/// PDF:最小只能縮到最寬的那一頁剛好塞滿寬度(不會無限縮小);點一下切換全螢幕
/// (等雙擊放大沒成立才算;點到連結、有選取文字時照 PDF 原本的行為)
struct PDFKitView: UIViewRepresentable {
    @Environment(AppModel.self) private var model
    let document: PDFDocument
    let project: String
    let path: String
    var onTap: () -> Void = {}

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> FitPDFView {
        let c = context.coordinator
        sync(c)
        let v = FitPDFView()
        v.displayMode = .singlePageContinuous
        v.displayDirection = .vertical
        v.autoScales = false
        v.preparePosition(ReadingPositions.shared.position(project: project, path: path, isDemo: model.isDemo))
        v.document = document
        let tap = UITapGestureRecognizer(target: c, action: #selector(Coordinator.tapped))
        tap.delegate = c
        v.addGestureRecognizer(tap)
        c.tap = tap
        c.pdfView = v
        v.onLayout = { [weak c] in c?.watchScroll(); c?.waitForDoubleTaps() }
        v.onPositionChange = { [weak c] in c?.positionChanged() }
        return v
    }

    func updateUIView(_ v: FitPDFView, context: Context) {
        sync(context.coordinator)
        if v.document !== document {
            let position = v.readingPosition
            v.preparePosition(position)
            v.document = document
            v.setNeedsLayout()
        }
        context.coordinator.waitForDoubleTaps()
        context.coordinator.watchScroll()
    }

    private func sync(_ c: Coordinator) {
        c.onTap = onTap
        c.project = project
        c.path = path
        c.isDemo = model.isDemo
    }

    static func dismantleUIView(_ v: FitPDFView, coordinator: Coordinator) {
        coordinator.saveNow()
        coordinator.pendingSave?.cancel()
        v.onLayout = {}
        v.onPositionChange = {}
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        weak var pdfView: FitPDFView?
        weak var tap: UITapGestureRecognizer?
        var onTap: () -> Void = {}
        var project = ""
        var path = ""
        var isDemo = false
        var pendingSave: DispatchWorkItem?
        private var lastSave: CFTimeInterval = 0
        private var waited = Set<ObjectIdentifier>()
        /// PDF 內部捲動畫面最後一次移動的時間(剛捲完時的點一下是要停住慣性捲動,不切全螢幕)
        private var lastScrollAt: CFTimeInterval = 0
        private var offsetWatch: NSKeyValueObservation?
        private weak var watchedScroll: UIScrollView?

        override init() {
            super.init()
            NotificationCenter.default.addObserver(self, selector: #selector(backgrounded), name: UIApplication.didEnterBackgroundNotification, object: nil)
        }

        deinit {
            pendingSave?.cancel()
            NotificationCenter.default.removeObserver(self)
        }

        /// 盯著 PDF 內部的捲動畫面;PDF 換文件時可能換一個新的,每次更新都檢查
        func watchScroll() {
            guard let v = pdfView, let sv = v.readingScrollView, watchedScroll !== sv else { return }
            watchedScroll = sv
            offsetWatch = sv.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.positionChanged() }
            }
        }

        func positionChanged() {
            lastScrollAt = CACurrentMediaTime()
            pdfView?.report()
            guard pdfView?.readingPosition != nil, pendingSave == nil else { return }
            let delay = max(0, 0.5 - (CACurrentMediaTime() - lastSave))
            if delay == 0 {
                saveNow()
            } else {
                let work = DispatchWorkItem { [weak self] in self?.saveNow() }
                pendingSave = work
                DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
            }
        }

        func saveNow() {
            pendingSave?.cancel()
            pendingSave = nil
            guard let position = pdfView?.readingPosition else { return }
            ReadingPositions.shared.save(position, project: project, path: path, isDemo: isDemo)
            lastSave = CACurrentMediaTime()
        }

        @objc private func backgrounded() {
            saveNow()
            ReadingPositions.shared.flush()
        }

        @objc func tapped() { onTap() }

        /// PDF 自己的雙擊(放大)要先失敗,單擊才算(PDF 內部的手勢是之後才建的,每次更新都補一次)
        func waitForDoubleTaps() {
            guard let v = pdfView, let tap else { return }
            func walk(_ view: UIView) {
                for g in view.gestureRecognizers ?? [] {
                    if let t = g as? UITapGestureRecognizer, t !== tap, t.numberOfTapsRequired >= 2, waited.insert(ObjectIdentifier(t)).inserted {
                        tap.require(toFail: t)
                    }
                }
                view.subviews.forEach(walk)
            }
            walk(v)
        }

        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            waitForDoubleTaps()
            guard let v = pdfView else { return true }
            if ReaderScrollGuard.justScrolled(lastScrollAt) { return false }
            // 有選取的文字:這一下是取消選取
            if v.currentSelection != nil { return false }
            // 點到連結:照常開連結
            let p = g.location(in: v)
            if let page = v.page(for: p, nearest: false), let a = page.annotation(at: v.convert(p, to: page)),
               a.type == "Link" || a.url != nil || a.action != nil {
                return false
            }
            return true
        }

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }
}

extension PDFDocument {
    /// 預覽用的文件：PDFView 放大時只重畫頁面內容，標註(手寫、文字框)卻沿用低解析度的圖，看起來會糊。
    /// 所以把有標註的頁面先畫成一頁新的 PDF,標註變成頁面內容，放大時一起重畫。
    /// 連結保留在新頁面上;有表單欄位的頁面不動，才能繼續填。原始檔不變，標示編輯仍用原始資料。
    static func forDisplay(_ data: Data) -> PDFDocument? {
        guard let document = PDFDocument(data: data) else { return nil }
        for index in 0..<document.pageCount {
            guard let page = document.page(at: index),
                  let flat = flattenedForDisplay(page) else { continue }
            document.removePage(at: index)
            document.insert(flat, at: index)
        }
        return document
    }

    private static func flattenedForDisplay(_ page: PDFPage) -> PDFPage? {
        let annotations = page.annotations
        let kept = annotations.filter { ["Link", "Popup"].contains($0.type ?? "") }
        guard annotations.count > kept.count,
              !annotations.contains(where: { $0.type == "Widget" }) else { return nil }
        let media = page.bounds(for: .mediaBox)
        let crop = page.bounds(for: .cropBox)
        let rotation = page.rotation
        // 連結沒有外觀，拿掉再畫，畫完加回新頁面
        kept.forEach { page.removeAnnotation($0) }
        page.rotation = 0
        defer {
            page.rotation = rotation
            kept.forEach { page.addAnnotation($0) }
        }
        // page.draw 會把 MediaBox 原點移到 (0,0),新頁面就從原點開始，裁切框和連結跟著平移
        let data = NSMutableData()
        var box = CGRect(origin: .zero, size: media.size)
        guard let consumer = CGDataConsumer(data: data as CFMutableData),
              let context = CGContext(consumer: consumer, mediaBox: &box, nil) else { return nil }
        context.beginPDFPage(nil)
        page.draw(with: .mediaBox, to: context)
        context.endPDFPage()
        context.closePDF()
        guard let flat = PDFDocument(data: data as Data)?.page(at: 0) else { return nil }
        flat.setBounds(crop.offsetBy(dx: -media.minX, dy: -media.minY), for: .cropBox)
        flat.rotation = rotation
        for annotation in kept {
            guard let copy = annotation.copy() as? PDFAnnotation else { continue }
            copy.bounds = annotation.bounds.offsetBy(dx: -media.minX, dy: -media.minY)
            flat.addAnnotation(copy)
        }
        return flat
    }
}

final class FitPDFView: PDFView {
    /// 最寬的那一頁剛好塞滿寬度的縮放(最小只能縮到這裡)
    private var fitScale: CGFloat = 0
    private var pendingPosition: ReadingPosition?
    private var restoring = true
    private var restoreQueued = false
    var onLayout: () -> Void = {}
    var onPositionChange: () -> Void = {}
    /// 右上角的頁碼(「3 / 12」):捲動時出現,停下 1.5 秒後淡出
    private let pageBadge = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
    private let pageLabel = UILabel()
    private var shownPage: (Int, Int)?
    private var badgeHide: DispatchWorkItem?

    override init(frame: CGRect) {
        super.init(frame: frame)
        accessibilityIdentifier = "pdf-view"
        setUpPageBadge()
        NotificationCenter.default.addObserver(self, selector: #selector(scaleChanged), name: .PDFViewScaleChanged, object: self)
        NotificationCenter.default.addObserver(self, selector: #selector(report), name: .PDFViewPageChanged, object: self)
    }

    required init?(coder: NSCoder) { fatalError() }

    var readingScrollView: UIScrollView? {
        func find(_ view: UIView) -> UIScrollView? {
            if let scroll = view as? UIScrollView { return scroll }
            for sub in view.subviews { if let scroll = find(sub) { return scroll } }
            return nil
        }
        return find(self)
    }

    private var viewportOrigin: CGPoint {
        CGPoint(x: bounds.minX + safeAreaInsets.left, y: bounds.minY + safeAreaInsets.top)
    }

    var readingPosition: ReadingPosition? {
        guard !restoring, fitScale > 0, let document,
              let page = page(for: viewportOrigin, nearest: true) else { return nil }
        return ReadingPosition(kind: .pdf, page: document.index(for: page), point: convert(viewportOrigin, to: page), scale: scaleFactor / fitScale)
    }

    func preparePosition(_ position: ReadingPosition?) {
        pendingPosition = position?.kind == .pdf ? position : nil
        restoring = true
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        bringSubviewToFront(pageBadge)
        updateFit()
        onLayout()
        guard restoring, !restoreQueued, fitScale > 0, bounds.height > 1, let document, document.pageCount > 0 else { return }
        restoreQueued = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.restoreQueued = false
            self.restorePosition()
        }
    }

    /// 塞滿寬度的縮放算好後，才還原頁面座標與相對縮放。
    private func restorePosition() {
        guard restoring, let document, document.pageCount > 0, fitScale > 0 else { return }
        if let saved = pendingPosition,
           let page = document.page(at: min(max(0, saved.page), document.pageCount - 1)) {
            scaleFactor = min(maxScaleFactor, max(minScaleFactor, fitScale * saved.scale))
            layoutDocumentView()
            let box = page.bounds(for: displayBox)
            let point = CGPoint(x: min(box.maxX, max(box.minX, saved.point.x)), y: min(box.maxY, max(box.minY, saved.point.y)))
            go(to: PDFDestination(page: page, at: point))
            layoutIfNeeded()
            if let scroll = readingScrollView {
                let actual = convert(point, from: page)
                let inset = scroll.adjustedContentInset
                let x = min(max(-inset.left, scroll.contentOffset.x + actual.x - viewportOrigin.x), max(-inset.left, scroll.contentSize.width - scroll.bounds.width + inset.right))
                let y = min(max(-inset.top, scroll.contentOffset.y + actual.y - viewportOrigin.y), max(-inset.top, scroll.contentSize.height - scroll.bounds.height + inset.bottom))
                scroll.setContentOffset(CGPoint(x: x, y: y), animated: false)
            }
        }
        pendingPosition = nil
        restoring = false
        report()
        onPositionChange()
    }

    @objc private func scaleChanged() { report(); onPositionChange() }

    private func setUpPageBadge() {
        pageBadge.translatesAutoresizingMaskIntoConstraints = false
        pageBadge.layer.cornerRadius = 12
        pageBadge.clipsToBounds = true
        pageBadge.alpha = 0
        pageBadge.isUserInteractionEnabled = false
        pageBadge.isAccessibilityElement = true
        pageBadge.accessibilityIdentifier = "pdf-page-badge"
        pageLabel.translatesAutoresizingMaskIntoConstraints = false
        pageLabel.font = .monospacedDigitSystemFont(ofSize: UIFont.preferredFont(forTextStyle: .footnote).pointSize, weight: .semibold)
        pageLabel.adjustsFontForContentSizeCategory = true
        pageLabel.textColor = .secondaryLabel
        pageBadge.contentView.addSubview(pageLabel)
        addSubview(pageBadge)
        NSLayoutConstraint.activate([
            pageLabel.leadingAnchor.constraint(equalTo: pageBadge.contentView.leadingAnchor, constant: 10),
            pageLabel.trailingAnchor.constraint(equalTo: pageBadge.contentView.trailingAnchor, constant: -10),
            pageLabel.topAnchor.constraint(equalTo: pageBadge.contentView.topAnchor, constant: 4),
            pageLabel.bottomAnchor.constraint(equalTo: pageBadge.contentView.bottomAnchor, constant: -4),
            pageBadge.topAnchor.constraint(equalTo: safeAreaLayoutGuide.topAnchor, constant: 8),
            pageBadge.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -8),
        ])
    }

    /// 頁碼以畫面中間那一頁為準;一頁的檔案不顯示
    private func updatePageBadge() {
        guard let document, document.pageCount > 1 else { pageBadge.alpha = 0; return }
        let middle = CGPoint(x: bounds.midX, y: (bounds.minY + safeAreaInsets.top + bounds.maxY - safeAreaInsets.bottom) / 2)
        guard let page = page(for: middle, nearest: true) else { return }
        let current = (document.index(for: page) + 1, document.pageCount)
        if shownPage == nil || shownPage! != current {
            shownPage = current
            pageLabel.text = "\(current.0) / \(current.1)"
            pageBadge.accessibilityLabel = String(localized: "第 \(current.0) 頁，共 \(current.1) 頁", bundle: AppLanguage.bundle)
        }
        if pageBadge.alpha < 1 { UIView.animate(withDuration: 0.15) { self.pageBadge.alpha = 1 } }
        badgeHide?.cancel()
        let hide = DispatchWorkItem { [weak self] in UIView.animate(withDuration: 0.4) { self?.pageBadge.alpha = 0 } }
        badgeHide = hide
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: hide)
    }

    /// 縮放(最寬的那頁塞滿寬度 = 100%):VoiceOver 和 UI 測試讀這個
    @objc func report() {
        updatePageBadge()
        guard fitScale > 0 else { return }
        accessibilityValue = String(localized: "縮放 \(Int((scaleFactor / fitScale * 100).rounded()))%", bundle: AppLanguage.bundle)
        #if DEBUG
        if let document, let page = page(for: viewportOrigin, nearest: true) {
            accessibilityValue = (accessibilityValue ?? "") + "; page=\(document.index(for: page) + 1)"
        }
        #endif
    }

    private func updateFit() {
        guard let doc = document, doc.pageCount > 0, bounds.width > 1 else { return }
        var widest: CGFloat = 0
        // 很多頁的檔案只看前 500 頁(夠用,也不會卡)
        for i in 0..<min(doc.pageCount, 500) {
            guard let page = doc.page(at: i) else { continue }
            let b = page.bounds(for: displayBox)
            widest = max(widest, page.rotation % 180 == 0 ? b.width : b.height)
        }
        guard widest > 0 else { return }
        let m = pageBreakMargins
        let fit = (bounds.width - safeAreaInsets.left - safeAreaInsets.right - m.left - m.right) / widest
        guard fit > 0, abs(fit - fitScale) > 0.0001 else { return }
        // 原本就是塞滿寬度(或還沒設過):畫面變寬變窄(轉向、拖格子、全螢幕)後還是塞滿
        let wasFit = fitScale == 0 || scaleFactor <= fitScale + 0.0001
        fitScale = fit
        minScaleFactor = fit
        maxScaleFactor = max(fit * 8, 4)
        if wasFit || scaleFactor < fit { scaleFactor = fit }
        report()
    }
}

/// Notebook(.ipynb):Markdown 格子照排版、程式格子等寬、文字和圖片輸出;要執行用網頁版
struct NotebookView: View {
    let json: Data

    private struct Cell: Identifiable {
        let id: Int
        let type: String
        let source: String
        let outputs: [Output]
    }
    private struct Output: Identifiable {
        let id: Int
        let text: String?
        let image: UIImage?
    }

    private var cells: [Cell] {
        guard let root = try? JSONSerialization.jsonObject(with: json) as? [String: Any], let raw = root["cells"] as? [[String: Any]] else { return [] }
        func str(_ v: Any?) -> String { (v as? [String])?.joined() ?? (v as? String) ?? "" }
        return raw.enumerated().map { i, c in
            let outs = (c["outputs"] as? [[String: Any]] ?? []).enumerated().map { j, o -> Output in
                let data = o["data"] as? [String: Any]
                let png = (data?["image/png"] as? String).flatMap { Data(base64Encoded: $0.replacingOccurrences(of: "\n", with: "")) }.flatMap(UIImage.init(data:))
                let text = str(o["text"]).isEmpty ? str(data?["text/plain"]) : str(o["text"])
                return Output(id: j, text: text.isEmpty ? nil : text, image: png)
            }
            return Cell(id: i, type: c["cell_type"] as? String ?? "code", source: str(c["source"]), outputs: outs)
        }
    }

    var body: some View {
        let list = cells
        if list.isEmpty {
            ContentUnavailableView("讀不出這個 Notebook", systemImage: "book.pages")
        } else {
            List {
                ForEach(list) { c in
                    Section {
                        if c.type == "markdown" {
                            MarkdownText(c.source)
                        } else {
                            Text(c.source.isEmpty ? " " : c.source)
                                .font(.system(.footnote, design: .monospaced))
                                .textSelection(.enabled)
                            ForEach(c.outputs) { o in
                                if let img = o.image { Image(uiImage: img).resizable().scaledToFit() }
                                if let t = o.text {
                                    Text(t).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary).textSelection(.enabled)
                                }
                            }
                        }
                    }
                }
                Section {} footer: { Text("要執行 Notebook:右上「⋯」→ 在網頁版編輯器打開。") }
            }
            .listStyle(.insetGrouped)
        }
    }
}

/// Office 檔的歷史版本:每次從 Office 存檔前留下的舊版本(最近 20 版、30 天內),可以預覽、還原(跟網頁一樣)
struct OfficeHistoryView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let project: Project
    let path: String
    let onRestored: () -> Void
    @State private var info: OfficeInfo?
    @State private var error: String?
    @State private var busy: String?
    @State private var restoring: OfficeVersion?
    @State private var preview: URL?

    private var name: String { (path as NSString).lastPathComponent }

    var body: some View {
        NavigationStack {
            List {
                if info?.editing == true {
                    Section {
                        Label("這個檔案正在電腦的 Office 編輯中\(info?.owner.map { "(\($0))" } ?? "")", systemImage: "pencil.circle")
                            .foregroundStyle(.orange)
                    }
                }
                Section {
                    ForEach(info?.versions ?? []) { v in
                        Button { Task { await open(v) } } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(Self.time(v.at)).foregroundStyle(.primary)
                                    if let size = v.size {
                                        Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)).font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                if busy == v.id { ProgressView() } else { Image(systemName: "eye").foregroundStyle(.secondary) }
                            }
                        }
                        .swipeActions { Button("還原") { restoring = v }.tint(.orange) }
                        .contextMenu {
                            Button { Task { await open(v) } } label: { Label("預覽", systemImage: "eye") }
                            Button { restoring = v } label: { Label("還原成這個版本", systemImage: "clock.arrow.circlepath") }
                        }
                    }
                } footer: {
                    if let vs = info?.versions {
                        Text(vs.isEmpty ? String(localized: "還沒有歷史版本。從電腦的 Office 存檔之後,每次存檔前的版本會留在這裡。", bundle: AppLanguage.bundle) : String(localized: "每次從 Office 存檔前會留下舊版本(最近 20 版、30 天內)。點一下預覽;左滑或長按可以還原,還原時目前的版本也會先留一份。", bundle: AppLanguage.bundle))
                    }
                }
                if let error { Section { Text(error).foregroundStyle(.red) } }
            }
            .listStyle(.insetGrouped)
            .overlay { if info == nil && error == nil { ProgressView() } }
            .navigationTitle("歷史版本 · \(name)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            .task { await load() }
            .refreshable { await load() }
            .quickLookPreview($preview)
            .confirmationDialog("還原這個版本?", isPresented: Binding(get: { restoring != nil }, set: { if !$0 { restoring = nil } }), titleVisibility: .visible, presenting: restoring) { v in
                Button("還原") { Task { await restore(v) } }
            } message: { v in
                Text("把「\(name)」還原成 \(Self.time(v.at)) 的版本?目前的版本會先留一份在歷史版本裡。\(info?.editing == true ? String(localized: "\n注意:這個檔案正在 Office 編輯中,還原後請在 Office 重新打開,否則 Office 存檔時會蓋掉還原的內容。", bundle: AppLanguage.bundle) : "")")
            }
        }
    }

    static func time(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(.dateTime.year().month().day().hour().minute())
    }

    private func load() async {
        do {
            info = try await model.api?.officeInfo(project: project.id, path: path)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// 用 Quick Look 預覽舊版本(副檔名要對,Quick Look 才認得)
    private func open(_ v: OfficeVersion) async {
        guard let api = model.api else { return }
        busy = v.id
        defer { busy = nil }
        do {
            let d = try await api.officeVersion(project: project.id, path: path, id: v.id)
            let base = (name as NSString).deletingPathExtension, ext = (name as NSString).pathExtension
            let stamp = Date(timeIntervalSince1970: v.at / 1000).formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false).timeSeparator(.omitted))
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(base)(\(stamp)).\(ext)")
            try d.write(to: url, options: .atomic)
            preview = url
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func restore(_ v: OfficeVersion) async {
        guard let api = model.api else { return }
        busy = v.id
        defer { busy = nil }
        do {
            try await api.officeRestore(project: project.id, path: path, id: v.id)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onRestored()
            await load()
        } catch {
            self.error = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }
}

extension View {
    /// 條件成立才套用(例如只有不在格子裡時才設導覽列標題)
    @ViewBuilder
    func `if`<T: View>(_ condition: Bool, _ transform: (Self) -> T) -> some View {
        if condition { transform(self) } else { self }
    }
}
