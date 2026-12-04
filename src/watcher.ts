// 監看 herdr:每 10 秒讀一次窗格清單,agent 從「工作中」變成「閒置」且持續一段時間後,
// 讀它的新對話內容送給管家消化。也負責把派出去的工作卡和窗格對上。
import { tr } from "./i18n.ts";
import { attentionCounts, WaitAlerts } from "./attention.ts";
import { notify } from "./notify.ts";
import { pushText } from "./privacy.ts";
import { statSync } from "node:fs";
import { agentIdOf, dispatchableAgents } from "./agents.ts";
import { settings } from "./settings.ts";
import { bootstrapMessage, useParentState } from "./bootstrap-context.ts";
import { pathInside, samePath } from "./platform.ts";
import { listPanes, type HerdrPane } from "./herdr.ts";
import { resolveProject } from "./projects.ts";
import { syncClosedSpaces, type SpaceSnapshot } from "./spaces.ts";
import type { Steward } from "./steward.ts";
import type { Project, Store } from "./store.ts";
import { deliverHandoffs } from "./branch.ts";
import { collectReplies, deliverFollowUps, justAnswered } from "./followup.ts";
import { ClaudeSessionSync } from "./session-sync.ts";
import { offsetSince, paneExcerpt, resolveSession, transcriptExcerpt, transcriptPath, type AgentSessionRef } from "./transcripts.ts";

const POLL_MS = 10_000;
const SETTLE_MS = Number(process.env.STEWARD_SETTLE_MS ?? 90_000); // 閒置多久才算「告一段落」
const FIRST_LOOK_BYTES = 150_000; // 第一次看到某個 session,只回溯這麼多
const PROPOSAL_EVERY_MS = 6 * 3_600_000;

interface PaneTrack {
	status: string;
	workedSinceReport: boolean; // 上次回報後有沒有工作過
	idleSince?: number;
	/** 最後一次看到在工作(或等核准)的時間:追問送出後要看到工作過才算回答完 */
	lastWorkAt?: number;
	reporting?: boolean;
}

function sessionRef(pane: HerdrPane): AgentSessionRef | undefined {
	return resolveSession(pane);
}

export class Watcher {
	private tracks = new Map<string, PaneTrack>();
	private alerts = new WaitAlerts();
	private lastPanes?: HerdrPane[];
	private timer?: NodeJS.Timeout;
	lastPollAt?: string;
	lastError?: string;
	/** 上一輪看到的 herdr space(id → 名稱):用來發現 space 被關掉 */
	private spaces?: SpaceSnapshot;
	/** 派工後的窗格:agent 一啟動就算在工作,不用等狀態先變 working */
	expectWork = new Set<string>();
	/** 把 Claude 窗格的對話 ID 補報給 herdr,herdr 重開時才接得回原本的對話 */
	private sessionSync = new ClaudeSessionSync();

	private readonly store: Store;
	private readonly steward: Steward;
	constructor(store: Store, steward: Steward) {
		this.store = store;
		this.steward = steward;
	}

	start(): void {
		const tick = () => {
			this.poll()
				.catch((e) => (this.lastError = String(e)))
				.finally(() => (this.timer = setTimeout(tick, POLL_MS)));
		};
		tick();
	}

	stop(): void {
		if (this.timer) clearTimeout(this.timer);
	}

	private async poll(): Promise<void> {
		const panes = listPanes();
		if (!panes) {
			this.lastError = tr("讀不到 herdr 窗格清單");
			return;
		}
		this.lastPollAt = new Date().toISOString();
		this.lastPanes = panes;
		this.lastError = undefined;
		// herdr 關掉 space → 綁定的專案收起來
		try { this.spaces = syncClosedSpaces(this.store, this.spaces, panes); } catch (e) { console.error("[spaces] 同步失敗", e); }
		try { this.sessionSync.sync(panes); } catch (e) { console.error("[session-sync] 回報對話 ID 失敗", e); }
		const seen = new Set<string>();
		const now = Date.now();
		// 窗格被搬到別的 space(不論是管家或使用者搬的)後 ID 會變:用終端機 ID 校正派工中的卡片
		for (const c of this.store.cards()) {
			if (!c.terminalId || (c.column !== "running" && c.column !== "blocked")) continue;
			const p = panes.find((x) => x.terminal_id === c.terminalId);
			if (p && p.pane_id !== c.paneId) this.store.updateCard(c.id, { paneId: p.pane_id });
		}
		for (const pane of panes) {
			if (!pane.agent) continue;
			seen.add(pane.pane_id);
			const status = pane.agent_status ?? "unknown";
			let t = this.tracks.get(pane.pane_id);
			if (!t) {
				t = { status, workedSinceReport: this.expectWork.has(pane.pane_id) };
				this.tracks.set(pane.pane_id, t);
				this.initCursor(pane);
			}
			if (status === "working" || status === "blocked") {
				t.workedSinceReport = true;
				t.idleSince = undefined;
				t.lastWorkAt = now;
				this.expectWork.delete(pane.pane_id);
			} else if (status === "idle" || status === "done") {
				if (t.idleSince === undefined) t.idleSince = now;
				if (t.workedSinceReport && !t.reporting && now - t.idleSince >= SETTLE_MS) {
					const track = t;
					track.reporting = true;
					this.report(pane)
						.then(() => (track.workedSinceReport = false))
						.catch((e) => {
							// 失敗時讀取進度沒推進;再等一個 SETTLE 週期重試
							this.lastError = tr("回報失敗 {pane}: {error}", { pane: pane.pane_id, error: e });
							track.idleSince = Date.now();
						})
						.finally(() => (track.reporting = false));
				}
			}
			t.status = status;
		}
		for (const pane of this.alerts.check(panes, now)) void this.alertWaiting(pane).catch((e) => console.error("[wait-alert]", e));
		for (const id of this.tracks.keys()) if (!seen.has(id)) this.tracks.delete(id);
		// 支線「帶回主線」:主線閒下來就送;送出後主線會開始工作,照派工一樣算進回報
		deliverHandoffs(this.store, panes, (paneId) => this.expectWork.add(paneId));
		// 工作卡追問:能送的問題送出去;agent 回答完的把回覆收進卡片
		this.sendFollowUps(panes);
		collectReplies(this.store, panes, (id) => this.tracks.get(id));
	}

	private async alertWaiting(pane: HerdrPane): Promise<void> {
		const card = this.store.cards().find((c) => c.paneId === pane.pane_id && (c.column === "running" || c.column === "blocked"));
		if (card) {
			const project = this.store.project(card.projectId);
			const text = pushText(project, tr("⏸ 派出去的工作在等你回應({project})\n「{title}」\nherdr 窗格 {pane}", { project: project?.name ?? "?", title: card.title, pane: pane.pane_id }), tr("⏸ 有一個隱私專案的派工在等你回應,請到看板查看"));
			await notify(text, { projectId: card.projectId, cardId: card.id, openPane: true, iphoneOnly: true });
		} else {
			const project = resolveProject(this.store, pane.foreground_cwd ?? pane.cwd ?? "", { remember: false });
			const text = pushText(project, tr("⏸ agent 在等你回應({project})\n{agent} · herdr 窗格 {pane}", { project: project.name, agent: pane.agent, pane: pane.pane_id }), tr("⏸ 有一個隱私專案的 agent 在等你回應,請到終端機查看"));
			await notify(text, { projectId: project.id, openTerminal: true, iphoneOnly: true });
		}
	}

	attention() {
		return attentionCounts(this.store, this.lastPanes ?? []);
	}

	/** 工作卡追問:能送的問題送出去(使用者問完也會馬上叫,不用等下一輪) */
	sendFollowUps(panes: HerdrPane[] = listPanes() ?? []): void {
		deliverFollowUps(this.store, panes, {
			onSent: (card, paneId, terminalId) => {
				this.expect(paneId);
				this.steward.watchCard(card.id, paneId, terminalId).catch((e) => console.error("[followup] 超時提醒建立失敗", e));
			},
		});
	}

	/** 剛送了東西給這個窗格的 agent:算成在工作,停下來的時間從現在重算 */
	private expect(paneId: string): void {
		this.expectWork.add(paneId);
		const t = this.tracks.get(paneId);
		if (t) {
			t.workedSinceReport = true;
			t.idleSince = undefined;
		}
	}

	/**
	 * 第一次讀某個紀錄檔從哪裡開始:一般從最近 150KB;支線的紀錄檔複製了主線的歷史,
	 * 從支線建立的那一刻開始,才不會把主線的舊內容當成新進度。
	 */
	private firstOffset(pane: HerdrPane, path: string): number {
		const branch = this.store.branchOfPane(pane);
		if (branch) return offsetSince(path, Date.parse(branch.createdAt));
		return Math.max(0, statSync(path).size - FIRST_LOOK_BYTES);
	}

	/** 第一次看到某個 session:從最近一段開始讀,不要把整份歷史倒給管家 */
	private initCursor(pane: HerdrPane): void {
		const ref = sessionRef(pane);
		const path = ref ? transcriptPath(ref) : undefined;
		if (!path) return;
		const key = `t:${path}`;
		if (this.store.cursor(key)) return;
		this.store.setCursor(key, { offset: this.firstOffset(pane, path) });
	}

	/** 讀這個窗格上次之後的新內容,交給管家 */
	async report(pane: HerdrPane): Promise<string | undefined> {
		const cwd = pane.foreground_cwd ?? pane.cwd ?? "";
		const project = resolveProject(this.store, cwd);
		const ref = sessionRef(pane);
		const path = ref ? transcriptPath(ref) : undefined;
		// 紀錄檔晚於第一次看到窗格才出現(例如分叉後第一則訊息才建檔):這裡補定起點
		let excerpt = ref && path ? transcriptExcerpt(ref, this.store.cursor(`t:${path}`)?.offset ?? this.firstOffset(pane, path)) : undefined;
		if (!excerpt) excerpt = paneExcerpt(pane.pane_id);
		if (!excerpt) return undefined;
		const found = excerpt;
		const commit = () => this.store.setCursor(found.key, { offset: found.nextOffset, lastReportAt: new Date().toISOString() });
		if (!found.text.trim()) {
			commit();
			return undefined;
		}
		const card = this.store.cards().find((c) => c.paneId === pane.pane_id && (c.column === "running" || c.column === "blocked"));
		// 剛回答完追問的卡(已經自動標成完成):回覆裡說做不下去才改成卡住
		const followUp = card ? undefined : this.store.cards().find((c) => c.paneId === pane.pane_id && c.column === "done" && justAnswered(c));
		const header = [
			`【回報】agent=${pane.agent} 窗格=${pane.pane_id} 目錄=${cwd} 來源=${found.source === "transcript" ? "對話記錄" : "窗格畫面"}`,
			card ? `這個窗格正在執行工作卡 [${card.id}]「${card.title}」,完成標準:${card.doneCriteria}。請判斷是否完成並用 update_card 更新(完成→done,做不下去→blocked 並寫原因)。` : "",
			followUp ? `這個窗格剛回答了工作卡 [${followUp.id}]「${followUp.title}」的追問(卡片已經標成完成)。如果 agent 說它做不下去或在等使用者回覆,用 update_card 改成 blocked 並寫原因;否則不用動卡片。` : "",
		]
			.filter(Boolean)
			.join("\n");
		const before = JSON.stringify(project.state.nextSteps);
		const answer = await this.steward.send(project, `${header}\n\n${found.text}`, { role: "digest" });
		commit();
		this.store.updateProject(project.id, { lastActivityAt: new Date().toISOString() });
		const after = this.store.project(project.id)!;
		if (JSON.stringify(after.state.nextSteps) !== before) void this.proposalCheck(after);
		return answer;
	}

	/**
	 * 補建:只有資料夾有內容且上層紀錄提到它時才參考上層,並從目前開在這裡的 agent 對話整理直接相關的初始狀態。
	 * 讀對話記錄不推進讀取進度;沒有相關內容就不更新狀態。
	 */
	async bootstrap(projectId: string): Promise<string> {
		const p = this.store.project(projectId);
		if (!p || p.kind !== "project") throw new Error("unknown project");
		const inside = (dir?: string) => !!dir && pathInside(dir, p.root);
		const parent = this.store
			.projects()
			.filter((x) => x.id !== p.id && x.kind === "project" && x.state.updatedAt && pathInside(p.root, x.root) && !samePath(p.root, x.root))
			.sort((a, b) => b.root.length - a.root.length)[0];
		const parts: string[] = [];
		if (parent && useParentState(p.root, parent)) {
			const s = parent.state;
			parts.push(
				`【上層專案「${parent.name}」(${parent.root})的現有狀態】這是上層專案的紀錄,大部分跟「${p.name}」無關。只摘出明確跟「${p.name}」這個資料夾有關的部分;沒有就整段忽略。`,
				`目標:${s.goal}\n進度:${s.progress}\n下一步:\n${s.nextSteps.map((x) => `- ${x}`).join("\n")}\n卡點:\n${s.blockers.map((x) => `- ${x}`).join("\n")}\n決定:\n${s.decisions.map((x) => `- ${x}`).join("\n")}`,
				`最近的工作:\n${s.recent.map((r) => `- ${r.at} ${r.agent}:${r.summary}`).join("\n")}`,
			);
		}
		for (const pane of listPanes() ?? []) {
			if (!pane.agent || !inside(pane.foreground_cwd ?? pane.cwd)) continue;
			const ref = sessionRef(pane);
			const path = ref ? transcriptPath(ref) : undefined;
			const excerpt = ref && path ? transcriptExcerpt(ref, Math.max(0, statSync(path).size - FIRST_LOOK_BYTES)) : paneExcerpt(pane.pane_id);
			if (excerpt?.text.trim()) parts.push(`【${pane.agent} 窗格 ${pane.pane_id} 最近的對話記錄】\n${excerpt.text}`);
		}
		if (!parts.length) return tr("找不到可以補建的資料:上層專案沒有提到這個資料夾(或資料夾是空的),這個資料夾裡也沒有開著的 agent。");
		const msg = bootstrapMessage(p.name, p.root, parts);
		const answer = await this.steward.send(p, msg, { role: "digest" });
		this.store.updateProject(p.id, { lastActivityAt: new Date().toISOString() });
		return answer;
	}

	/** 下一步有變時,讓 gpt 看一次要不要提案;同一專案 6 小時最多一次,隱私/雜務不做 */
	private async proposalCheck(p: Project): Promise<void> {
		if (p.kind !== "project" || p.private) return;
		if (p.lastProposalCheckAt && Date.now() - Date.parse(p.lastProposalCheckAt) < PROPOSAL_EVERY_MS) return;
		this.store.updateProject(p.id, { lastProposalCheckAt: new Date().toISOString() });
		try {
			const agents = dispatchableAgents();
			const fixed = agents.find((a) => a.id === agentIdOf(settings().cards.defaultAgent));
			const available = fixed ? `只用 ${fixed.id}(使用者設定固定交給它)` : agents.map((a) => a.id).join(" / ") || "(這台電腦沒有偵測到)";
			await this.steward.send(p, `【提案檢查】專案狀態剛更新。看有沒有現在就能派給 agent、而且不碰任何等待放行事項的工作;有就提案一張,沒有就回「無」。\n可派工的 agent:${available}`, { role: "judge" });
		} catch (e) {
			this.lastError = tr("提案檢查失敗 {project}: {error}", { project: p.name, error: e });
		}
	}

	status() {
		return {
			lastPollAt: this.lastPollAt,
			lastError: this.lastError,
			panes: [...this.tracks.entries()].map(([id, t]) => ({ id, ...t })),
		};
	}
}
