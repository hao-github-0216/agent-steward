// 工作卡視窗:內容和能做的事跟網頁的工作卡視窗一樣,元件用 Apple 的清單和系統按鈕
//   標題和資訊放在內容頂端;核准派工/重新派工/重做一次放在底部，其他動作放在導覽列選單
//   追問:完成/卡住的卡在下面輸入框接著問做這張卡的 agent,進行中的先排隊;問題和 agent 的完整回覆排成一串對話
import SwiftUI

struct CardPopup: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let cardId: String
    @State private var busy = false
    @State private var error: String?
    @State private var question = ""
    @State private var sending = false
    @State private var agents: [AgentInfo] = []
    @State private var agentsLoaded = false
    /// agent 清單抓到了才標「沒有安裝」,避免載入中或抓不到時誤標
    @State private var agentsReady = false

    var body: some View {
        NavigationStack {
            Group {
                if let c = model.card(cardId) {
                    ScrollViewReader { proxy in
                    List {
                        Section {
                            Text(c.title).font(.title2.bold())
                                .accessibilityIdentifier("card-title")
                        }
                        info(c)
                        if c.lite == true || c.note?.isEmpty == false {
                            Section("最新狀態") {
                                CardContentField(card: c, value: c.note, field: "note")
                            }
                        }
                        Section("指示") {
                            CardContentField(card: c, value: c.instructions, field: "instructions")
                                .font(.callout.monospaced())
                        }
                        Section("完成標準") {
                            CardContentField(card: c, value: c.doneCriteria, field: "done-criteria")
                        }
                        if let thread = c.thread, !thread.isEmpty {
                            Section("追問") {
                                ForEach(thread) { turn in
                                    TurnRow(card: c, turn: turn, onAction: { action in Task { await followUp(c, turn, action) } })
                                        .id(turn.id)
                                }
                                if c.column == "running", thread.contains(where: { $0.status == "sent" }) {
                                    HStack(spacing: 10) {
                                        ProgressView()
                                        Text("\(c.agent ?? "agent") 回覆中…").foregroundStyle(.secondary)
                                    }
                                    .id("waiting")
                                }
                            }
                        }
                        if let error {
                            Section { Text(error).foregroundStyle(.red) }
                        }
                    }
                    .listStyle(.insetGrouped)
                    // 主要動作和追問輸入列固定在底部。
                    .safeAreaInset(edge: .bottom) {
                        VStack(spacing: 0) {
                            if let title = primaryActionTitle(c) {
                                Button { Task { await move(c, "approved") } } label: {
                                    HStack {
                                        Text(title)
                                        if busy { ProgressView() }
                                    }
                                    .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(.borderedProminent)
                                .disabled(busy)
                                .accessibilityIdentifier("card-primary-action")
                                .padding(.horizontal, 16).padding(.top, 8)
                            }
                            if c.askable { askBar(c) }
                        }
                        .background(.bar)
                    }
                    .onAppear { scrollToEnd(c, proxy, animated: false) }
                    .onChange(of: c.thread?.count) { scrollToEnd(c, proxy, animated: true) }
                    }
                } else {
                    ContentUnavailableView("找不到這張工作卡", systemImage: "questionmark.square.dashed")
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let c = model.card(cardId), ["proposed", "blocked"].contains(c.column) || canJump(c) {
                    ToolbarItem(placement: .topBarLeading) {
                        Menu { moreActions(c) } label: { Image(systemName: "ellipsis.circle") }
                            .accessibilityLabel("更多")
                            .accessibilityIdentifier("card-more")
                    }
                }
                ToolbarItem(placement: .confirmationAction) { Button("關閉") { dismiss() } }
            }
        }
        .task(id: cardId) { await model.loadFullCard(cardId) }
        .task {
            guard !agentsLoaded, let api = model.api else { return }
            agentsLoaded = true
            do { agents = try await api.agents(); agentsReady = true } catch { self.error = error.localizedDescription }
        }
    }

    private func info(_ c: Card) -> some View {
        Section("資訊") {
            LabeledContent("狀態") {
                Text(columnLabel[c.column] ?? c.column)
                    .font(.caption.bold())
                    .padding(.horizontal, 8).padding(.vertical, 2)
                    .background(columnColor(c.column).opacity(0.15), in: Capsule())
                    .foregroundStyle(columnColor(c.column))
            }
            LabeledContent("編號", value: "#\(c.id)")
            if ["proposed", "blocked", "done"].contains(c.column) {
                Picker("交給", selection: Binding(
                    get: { agentIdOf(c.agent ?? "") ?? c.agent ?? "" },
                    set: { agent in Task { await updateAgent(c, agent) } }
                )) {
                    if agentIdOf(c.agent ?? "") == nil {
                        Text(agentsReady ? String(localized: "\(c.agent ?? "")(沒有安裝)", bundle: AppLanguage.bundle) : (c.agent ?? "")).tag(c.agent ?? "")
                    }
                    ForEach(agents) { agent in
                        Text(agent.name ?? agent.id).tag(agent.id)
                    }
                }
                .disabled(busy)
            } else if let agent = c.agent, !agent.isEmpty {
                LabeledContent("Agent", value: agent)
            }
            if let p = model.project(c.projectId) { LabeledContent("所屬專案", value: p.name) }
            if let attempts = c.attempts, attempts > 1 { LabeledContent("派工次數", value: "\(attempts)") }
            if let changed = c.lastChanged { LabeledContent("最後更新", value: Fmt.ago(changed)) }
        }
    }

    private func agentIdOf(_ nameOrId: String) -> String? {
        let n = nameOrId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return agents.first { $0.id.lowercased() == n || $0.name?.lowercased() == n }?.id
    }

    private func primaryActionTitle(_ c: Card) -> String? {
        switch c.column {
        case "proposed": String(localized: "核准派工", bundle: AppLanguage.bundle)
        case "blocked": String(localized: "重新派工", bundle: AppLanguage.bundle)
        case "done": String(localized: "重做一次", bundle: AppLanguage.bundle)
        default: nil
        }
    }

    private func canJump(_ c: Card) -> Bool {
        (c.terminalId != nil || c.paneId != nil) && ["running", "blocked", "done"].contains(c.column)
    }

    @ViewBuilder
    private func moreActions(_ c: Card) -> some View {
        if c.column == "proposed" {
            Button("不要", role: .destructive) { Task { await move(c, "rejected") } }
                .disabled(busy)
        }
        if c.column == "blocked" {
            Button("標成完成") { Task { await move(c, "done") } }
                .disabled(busy)
        }
        if canJump(c) {
            Button { Task { await jump(c) } } label: { Label("在終端機看這個窗格", systemImage: "terminal") }
        }
    }

    /// 追問的輸入列
    private func askBar(_ c: Card) -> some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(c.column == "running" ? String(localized: "追問(這一輪做完就送出)", bundle: AppLanguage.bundle) : String(localized: "追問這張卡…", bundle: AppLanguage.bundle), text: $question, axis: .vertical)
                .lineLimit(1...5)
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 18))
                .accessibilityIdentifier("card-ask-field")
            Button { Task { await send(c) } } label: {
                if sending { ProgressView().frame(width: 32, height: 32) } else { Image(systemName: "arrow.up.circle.fill").font(.system(size: 32)) }
            }
            .disabled(question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
            .accessibilityLabel("送出追問")
            .accessibilityIdentifier("card-ask-send")
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
        .background(.bar)
    }

    private func send(_ c: Card) async {
        let q = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        sending = true
        defer { sending = false }
        do {
            try await model.ask(c.id, q)
            question = ""
            error = nil
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            self.error = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    private func followUp(_ c: Card, _ turn: CardTurn, _ action: String) async {
        do { try await model.followUp(c.id, turn: turn.id, action) } catch { self.error = error.localizedDescription }
    }

    /// 捲到對話最後面(打開、多一則時)
    private func scrollToEnd(_ c: Card, _ proxy: ScrollViewProxy, animated: Bool) {
        guard let last = c.thread?.last else { return }
        let target: String = c.column == "running" && c.thread?.contains(where: { $0.status == "sent" }) == true ? "waiting" : last.id
        DispatchQueue.main.async {
            if animated { withAnimation { proxy.scrollTo(target, anchor: .bottom) } } else { proxy.scrollTo(target, anchor: .bottom) }
        }
    }

    private func move(_ c: Card, _ column: String) async {
        busy = true
        defer { busy = false }
        do {
            try await model.move(c.id, to: column)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
        } catch {
            self.error = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    private func updateAgent(_ c: Card, _ agent: String) async {
        guard agent != (agentIdOf(c.agent ?? "") ?? c.agent ?? "") else { return }
        busy = true
        defer { busy = false }
        do {
            try await model.updateCardAgent(c.id, agent: agent)
            error = nil
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            self.error = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    private func jump(_ c: Card) async {
        do { try await model.showInTerminal(c) } catch { self.error = error.localizedDescription }
    }
}

private struct CardContentField: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let value: String?
    let field: String

    var body: some View {
        if card.lite == true {
            if model.cardLoadErrors.contains(card.id) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("載入不到完整內容").foregroundStyle(.secondary)
                    Button("再試一次") { Task { await model.loadFullCard(card.id) } }
                        .accessibilityIdentifier("card-retry-\(field)")
                }
            } else {
                ProgressView("載入中…")
                    .accessibilityIdentifier("card-loading-\(field)")
            }
        } else {
            Text(value?.isEmpty == false ? value! : String(localized: "(沒有)", bundle: AppLanguage.bundle))
                .textSelection(.enabled)
                .accessibilityIdentifier("card-\(field)")
        }
    }
}

/// 追問對話的一則:原本的結果、你的問題(排隊中可以取消,送不出去可以重送)、agent 的完整回覆
private struct TurnRow: View {
    let card: Card
    let turn: CardTurn
    let onAction: (String) -> Void

    var body: some View {
        if turn.isUser {
            VStack(alignment: .trailing, spacing: 6) {
                Text(turn.text)
                    .textSelection(.enabled)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(Theme.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 14))
                    .frame(maxWidth: .infinity, alignment: .trailing)
                status
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("turn-\(turn.id)")
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Label(turn.original == true ? String(localized: "原本的結果", bundle: AppLanguage.bundle) : (card.agent ?? "agent"), systemImage: turn.original == true ? "checkmark.seal" : "sparkles")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                MarkdownText(turn.text)
                    .textSelection(.enabled)
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("turn-\(turn.id)")
        }
    }

    @ViewBuilder
    private var status: some View {
        switch turn.status {
        case "queued":
            HStack(spacing: 10) {
                Text(card.column == "running" ? String(localized: "排隊中,這一輪做完就送出", bundle: AppLanguage.bundle) : String(localized: "等這個 agent 空下來就送出", bundle: AppLanguage.bundle)).font(.caption).foregroundStyle(.secondary)
                Button("取消") { onAction("cancel") }.font(.caption).buttonStyle(.borderless)
            }
        case "sent":
            Text("已送出,等回覆").font(.caption).foregroundStyle(.secondary)
        case "failed":
            VStack(alignment: .trailing, spacing: 4) {
                Text(turn.note ?? String(localized: "送不出去", bundle: AppLanguage.bundle)).font(.caption).foregroundStyle(.red)
                HStack(spacing: 14) {
                    Button("重送") { onAction("retry") }.buttonStyle(.borderless)
                    Button("取消", role: .destructive) { onAction("cancel") }.buttonStyle(.borderless)
                }
                .font(.caption)
            }
        default:
            EmptyView()
        }
    }
}
