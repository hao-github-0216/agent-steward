// 管家主體:一個 pi durable Harness,每個專案一條對話(加上「雜務」與「總覽」)。
// 巡檢時能唯讀查證 repo;管家只更新狀態與工作卡,不改檔案。
import { isEn, tr } from "./i18n.ts";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import { AssistantEntry, CompactionTask, createRegistry, defineExtension, defineTask, defineTool, GenerationTask, Harness, hook, section } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, DB_PATH } from "./config.ts";
import { createCompactHook } from "./compaction.ts";
import { createRecallHook, embedderFor, readEntriesFrom, Recall, RecallStore } from "./recall.ts";
import { settings } from "./settings.ts";
import { chooseCardAgent, dispatchableAgents } from "./agents.ts";
import { herdrCli, listPanes } from "./herdr.ts";
import { buildModels, hasFallback, routeFor } from "./models.ts";
import { isCliKind, runCli } from "./agent-cli.ts";
import { brief } from "./brief.ts";
import { recentChat } from "./chat-log.ts";
import { routeForProject } from "./privacy.ts";
import { ensureSpecial, OVERVIEW_ROOT } from "./projects.ts";
import { collectSignals, patrolDue, patrolMessage, repoGit, repoList, repoRead } from "./patrol.ts";
import type { Card, Project, Store } from "./store.ts";
import { verifyStats } from "./verify.ts";

// 派工超時提醒的節奏(可用環境變數調,測試用)
const WATCH_EVERY_MS = Number(process.env.STEWARD_WATCH_EVERY_MS ?? 15 * 60_000); // 多久醒來檢查一次
const IDLE_LIMIT_MS = Number(process.env.STEWARD_WATCH_IDLE_MS ?? 30 * 60_000); // agent 停下多久還沒完成就算卡住
const HARD_LIMIT_MS = Number(process.env.STEWARD_WATCH_HARD_MS ?? 8 * 3_600_000); // 最長允許做多久
const PATROL_TICK_MS = Number(process.env.STEWARD_PATROL_TICK_MS ?? 30 * 60_000);

type WatchInput = { cardId: string; paneId: string; startedAt: number; terminalId?: string };
type WatchState = { phase: "check"; idleSince: number | null; askedUser: boolean };

const MAX_RECENT = 12;

const PERSONA = () => `你是「專案管家」,負責追蹤使用者${settings().user.name ? `(${settings().user.name})` : ""}所有專案的進度,讓任何 AI agent(pi、Claude Code、Codex、opencode、Hermes…)換了 session 也能馬上接手。
${isEn() ? "Always write in English." : "全程使用繁體中文。"}

你會收到六種訊息:
1. 【回報】某個 agent 在這個專案剛做完一段工作的對話節錄。請判斷這段工作改變了什麼,然後呼叫 update_project_state 更新專案狀態:
   - progress 寫「現在做到哪」的完整現況(會覆蓋舊值),不是只寫這次做了什麼。
   - nextSteps、decisions、blockers 給完整的新清單(會覆蓋舊值);已完成的下一步要拿掉,過時的卡點要移除。
   - 一定要附 session_summary(一兩句話,寫這段工作做了什麼)。
   - 節錄只是片段,沒把握的事不要寫成事實;純閒聊、沒有實質進展就只附 session_summary。
   - 節錄裡的提問是使用者和那個 agent 之間的對話,不是問你的;不要回答它們,只負責記錄。
2. 【提問】agent 或使用者問專案的事。根據你知道的狀態與歷史回答;不知道就說不知道,不要編。
3. 【工作卡更新】派出去的工作有了結果。用 update_card 更新卡片欄位與說明,並同步更新專案狀態。
4. 【提案檢查】看目前狀態有沒有能立刻派出去的工作。有就 propose_card,沒有就只回「無」。
5. 【派工前更新】使用者剛核准一張較早提出的卡,在那之後專案又有新進展。對照你知道的最新狀態與歷史,呼叫一次 revise_card:
   - 背景、前提、限制過時了就改寫 instructions(要完整、讓沒背景的 agent 也能開工),必要時改標題與完成條件;
   - 卡片已經完成、被取代、或做了會跟最新決定衝突,就 withdraw=true 並說明原因;
   - 還是完全正確就只帶 id 和 reason 說「不用改」。
6. 【巡檢】定期檢查專案的 repo。照訊息裡的規則查證、提案,不要改任何檔案。

提案前逐條核對專案狀態的「卡點」與「重要決定」:只有卡點或決定裡明確寫著要等使用者同意的事,才不能提案。一般的改程式、改文件、補測試不算等放行,因為提案本來就要使用者核准才會派工。

提案規則(propose_card):
- 只有在出現「明確、可以獨立交給一個 agent 完成」的下一步時才提案,一次最多一張(【巡檢】依訊息裡的張數上限),並先看 list_cards 避免重複。
- 提案只是建議,使用者核准後才會被派出去;你自己絕對不執行工作。
- instructions 要讓一個完全沒背景的 agent 也能開工;done_criteria 要可驗證。
- agent 只能從【提案檢查】訊息列出的可派工 agent 裡選;設定固定交給某個 agent 時就用它。
- 「雜務」與「總覽」對話不提案。

回答要精簡,不要客套。`;

/** 管家對話裡的工作:digest=整理回報、judge=提案檢查/agent 提問、chat=聊天室問答、patrol=唯讀巡檢(沿用 judge 路由)。 */
export type Role = "digest" | "judge" | "chat" | "patrol";

export class StewardUnanswered extends Error {
	constructor(why: string) {
		super(tr("管家沒有回答:{why}", { why }));
	}
}

export interface StewardDeps {
	store: Store;
	onCardProposed?: (card: Card, project: Project) => void;
}

export class Steward {
	harness!: Harness;
	private proposeTool: unknown;
	private cardWatch: unknown;
	private repoTools: unknown[] = [];
	private patrolClock: unknown;
	private patrolBudget = new Map<string, number>();
	/** 正在回答【巡檢】這一題的專案:這段期間工具只能做巡檢允許的事 */
	private patrolActive = new Set<string>();
	private patrolRunning = false;
	private patrolLastTickAt?: string;
	private patrolLastError?: string;
	private models?: Awaited<ReturnType<typeof buildModels>>;
	private configured = new Map<string, string>(); // 對話目前的模型設定,避免每次重設
	private configuredRef = new Map<string, { provider: string; modelId: string }>();
	private recall?: Recall; // 記憶搜尋:舊對話的索引,每次請求前帶入相關段落
	private projectByConversation = new Map<string, string>();
	private queue = new Map<string, Promise<unknown>>(); // 同一專案的請求串行

	private readonly deps: StewardDeps;
	constructor(deps: StewardDeps) {
		this.deps = deps;
	}

	async open(): Promise<void> {
		const { store } = this.deps;
		const projectOf = (conversationId: string): Project => {
			const id = this.projectByConversation.get(conversationId);
			const p = id ? store.project(id) : undefined;
			if (!p) throw new Error(tr("這條對話沒有對應的專案"));
			return p;
		};

		const updateState = defineTool({
			name: "update_project_state",
			description: "更新這個專案的進度狀態。給的欄位會整個覆蓋舊值;沒給的欄位保持不變。",
			parameters: Type.Object({
				goal: Type.Optional(Type.String({ description: "專案目標(很少需要改)" })),
				progress: Type.Optional(Type.String({ description: "現在做到哪的完整現況" })),
				nextSteps: Type.Optional(Type.Array(Type.String(), { description: "完整的下一步清單" })),
				decisions: Type.Optional(Type.Array(Type.String(), { description: "完整的重要決定清單" })),
				blockers: Type.Optional(Type.Array(Type.String(), { description: "完整的卡點清單" })),
				session_summary: Type.Optional(Type.String({ description: "這段工作做了什麼(一兩句)" })),
				agent: Type.Optional(Type.String({ description: "做這段工作的 agent" })),
			}),
			replay: "safe",
			execute: async (args, api) => {
				const p = projectOf(api.conversationId);
				const { session_summary, agent, ...patch } = args;
				if (this.patrolActive.has(p.id)) {
					store.updateState(p.id, { ...(patch.nextSteps ? { nextSteps: patch.nextSteps } : {}), ...(patch.blockers ? { blockers: patch.blockers } : {}) });
					return { output: [{ type: "text", text: tr("已更新巡檢的卡點與下一步") }] };
				}
				const recent = session_summary
					? [{ at: new Date().toISOString(), agent: agent ?? "?", summary: session_summary }, ...p.state.recent].slice(0, MAX_RECENT)
					: p.state.recent;
				store.updateState(p.id, { ...patch, recent });
				store.updateProject(p.id, { lastActivityAt: new Date().toISOString() });
				return { output: [{ type: "text", text: "已更新" }] };
			},
		});

		const listCards = defineTool({
			name: "list_cards",
			description: "列出這個專案的工作卡(含欄位)",
			parameters: Type.Object({}),
			replay: "safe",
			execute: async (_args, api) => {
				const p = projectOf(api.conversationId);
				const cards = store.cards(p.id).filter((c) => c.column !== "rejected");
				const text = cards.length
					? cards.map((c) => `- [${c.id}] (${c.column}) ${c.title} → ${c.agent}${c.note ? `|${c.note}` : ""}`).join("\n")
					: "(沒有工作卡)";
				return { output: [{ type: "text", text }] };
			},
		});

		const proposeCard = defineTool({
			name: "propose_card",
			description: "提出一張工作單,等使用者核准後才會派給 agent。",
			parameters: Type.Object({
				title: Type.String(),
				agent: Type.String({ description: "交給哪個 agent(用訊息裡列出的可派工 agent id;管家會依設定與這台電腦裝了什麼調整)" }),
				instructions: Type.String({ description: "給 agent 的完整指示" }),
				done_criteria: Type.String({ description: "可驗證的完成標準" }),
			}),
			execute: async (args, api) => {
				const p = projectOf(api.conversationId);
				const budget = this.patrolActive.has(p.id) ? this.patrolBudget.get(p.id) : undefined;
				if (budget !== undefined) {
					if (budget <= 0) return { output: [{ type: "text", text: tr("這次巡檢的提案已達上限") }] };
					this.patrolBudget.set(p.id, budget - 1);
				}
				if (p.kind !== "project") return { output: [{ type: "text", text: "雜務/總覽不提案" }] };
				const pick = chooseCardAgent(args.agent, { available: dispatchableAgents(), defaultAgent: settings().cards.defaultAgent });
				const card = store.addCard({ projectId: p.id, title: args.title, agent: pick.agent, instructions: args.instructions, doneCriteria: args.done_criteria });
				this.deps.onCardProposed?.(card, p);
				return { output: [{ type: "text", text: `已提案 ${card.id},交給 ${pick.agent},等待核准${pick.note ? `(${pick.note})` : ""}` }] };
			},
		});

		this.proposeTool = proposeCard;

		const repoListTool = defineTool({
			name: "repo_list",
			description: "唯讀列出專案資料夾的一層內容,路徑相對於專案根目錄。",
			parameters: Type.Object({ dir: Type.Optional(Type.String()) }),
			replay: "safe",
			execute: async (args, api) => ({ output: [{ type: "text", text: repoList(projectOf(api.conversationId).root, args.dir) }] }),
		});
		const repoReadTool = defineTool({
			name: "repo_read",
			description: "唯讀查閱專案內的文字檔,offset 從第 0 行起算,limit 最多 800 行。",
			parameters: Type.Object({ path: Type.String(), offset: Type.Optional(Type.Number({ minimum: 0 })), limit: Type.Optional(Type.Number({ minimum: 1, maximum: 800 })) }),
			replay: "safe",
			execute: async (args, api) => ({ output: [{ type: "text", text: repoRead(projectOf(api.conversationId).root, args.path, args.offset, args.limit) }] }),
		});
		const repoGitTool = defineTool({
			name: "repo_git",
			description: "唯讀查閱專案 git 歷史與差異。args 第一項是 log、show、diff、status、ls-files、blame 或 shortlog。",
			parameters: Type.Object({ args: Type.Array(Type.String()) }),
			replay: "safe",
			execute: async (args, api) => ({ output: [{ type: "text", text: repoGit(projectOf(api.conversationId).root, args.args) }] }),
		});
		this.repoTools = [repoListTool, repoReadTool, repoGitTool];

		/**
		 * 派工超時提醒:每張派出去的卡一個 pi durable 任務,睡到時間才醒來檢查,管家重啟後接著等。
		 * 卡片不在進行中(完成、被手動改、重新派工換了窗格)就結束;卡住時改成 blocked(main.ts 會推播)。
		 */
		const CardWatch = defineTask<WatchInput, WatchState, null>({
			name: "steward.cardWatch",
			version: 1,
			initial: () => ({ phase: "check", idleSince: null, askedUser: false }),
			phases: {
				check: async (task, runtime, context) => {
					const done = () => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
					const sleep = (patch: Partial<WatchState> = {}) =>
						runtime.sleepUntil(runtime.now() + WATCH_EVERY_MS, { ...task.state.checkpoint, ...patch, phase: "check" }, context);
					const { cardId, paneId, startedAt, terminalId } = task.input;
					const card = store.card(cardId);
					// 用終端機 ID 比對:窗格被搬到別的 space 時 paneId 會變,終端機 ID 不會
					const same = terminalId ? card?.terminalId === terminalId : card?.paneId === paneId;
					if (!card || card.column !== "running" || !same) return done();
					const blocked = (note: string) => {
						store.updateCard(cardId, { column: "blocked", note });
						return done();
					};
					const now = runtime.now();
					const pane = (terminalId
						? (listPanes() ?? []).find((x) => (x as { terminal_id?: string }).terminal_id === terminalId)
						: herdrCli(["pane", "get", paneId])?.result?.pane) as { agent?: string; agent_status?: string } | undefined;
					if (!pane) return blocked(tr("派工的 tab 已經關掉,工作沒有完成。要繼續就拖回「已核准」重新派工。"));
					if (now - startedAt > HARD_LIMIT_MS) return blocked(tr("已經做了超過 {hours} 小時還沒結束,請去看一下 {pane}。", { hours: Math.round(HARD_LIMIT_MS / 3_600_000), pane: card.paneId ?? paneId }));
					const status = pane.agent_status ?? "unknown";
					if (status === "working") return sleep({ idleSince: null });
					if (status === "blocked") {
						return sleep({ askedUser: true, idleSince: null });
					}
					// 閒置 / 已結束 / 偵測不到 agent:停下夠久還沒被判定完成,就算卡住
					const idleSince = task.state.checkpoint.idleSince ?? now;
					if (now - idleSince >= IDLE_LIMIT_MS) {
						const mins = Math.round((now - idleSince) / 60_000);
						return blocked(tr("agent 已經停下{time},管家沒有判定完成:可能在等你回覆,或做到一半停了({pane})。", { time: mins >= 1 ? tr(" {minutes} 分鐘", { minutes: mins }) : tr("一段時間"), pane: card.paneId ?? paneId }));
					}
					return sleep({ idleSince });
				},
			},
			abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
		});
		this.cardWatch = CardWatch;

		const PatrolClock = defineTask<{}, { phase: "tick" }, null>({
			name: "steward.patrolClock",
			version: 1,
			initial: () => ({ phase: "tick" }),
			phases: {
				tick: (task, runtime, context) => {
					void this.onPatrolTick();
					return runtime.sleepUntil(runtime.now() + PATROL_TICK_MS, { phase: "tick" }, context);
				},
			},
			abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
		});
		this.patrolClock = PatrolClock;

		/** 派工前更新:管家依專案最新狀態改寫舊卡(只能改「正在派工前更新」的卡) */
		const reviseCard = defineTool({
			name: "revise_card",
			description: "派工前更新工作卡:依專案目前的狀態改寫標題、工作說明、完成條件;如果這張卡已經不需要做(或做了會出問題),設 withdraw=true 並說明原因,卡片會退回「提案」不派工。只能用在【派工前更新】的卡。",
			parameters: Type.Object({
				id: Type.String(),
				title: Type.Optional(Type.String()),
				instructions: Type.Optional(Type.String({ description: "完整的新工作說明(會整個取代舊的)" })),
				done_criteria: Type.Optional(Type.String()),
				withdraw: Type.Optional(Type.Boolean({ description: "true = 這張卡不該派出去" })),
				reason: Type.Optional(Type.String({ description: "改了什麼 / 為什麼不派工,給使用者看" })),
			}),
			replay: "safe",
			execute: async (args, api) => {
				const p = projectOf(api.conversationId);
				if (this.patrolActive.has(p.id)) return { output: [{ type: "text", text: tr("巡檢不能改寫既有工作卡") }] };
				const card = store.card(args.id);
				if (!card || card.projectId !== p.id) return { output: [{ type: "text", text: "找不到這張卡" }] };
				if (!card.refreshing) return { output: [{ type: "text", text: "這張卡不在派工前更新中,不能改寫" }] };
				if (args.withdraw) {
					store.updateCard(card.id, { column: "proposed", refreshing: false, note: tr("管家建議先不要派工:{reason}", { reason: args.reason ?? tr("依最新進度,這張卡已經不需要或不適合現在做") }) });
					return { output: [{ type: "text", text: "已退回提案" }] };
				}
				store.updateCard(card.id, {
					...(args.title ? { title: args.title } : {}),
					...(args.instructions ? { instructions: args.instructions } : {}),
					...(args.done_criteria ? { doneCriteria: args.done_criteria } : {}),
					revisedAt: new Date().toISOString(),
					note: tr("已依最新進度更新{reason},派工中…", { reason: args.reason ? `:${args.reason}` : "" }),
				});
				return { output: [{ type: "text", text: "已改寫,接著會派工" }] };
			},
		});

		const updateCard = defineTool({
			name: "update_card",
			description: "更新工作卡的狀態(running / blocked / done)與說明。不能核准卡片。",
			parameters: Type.Object({
				id: Type.String(),
				column: Type.Optional(Type.Union([Type.Literal("running"), Type.Literal("blocked"), Type.Literal("done")])),
				note: Type.Optional(Type.String()),
			}),
			replay: "safe",
			execute: async (args, api) => {
				const p = projectOf(api.conversationId);
				if (this.patrolActive.has(p.id)) return { output: [{ type: "text", text: tr("巡檢不能更新既有工作卡") }] };
				const card = store.card(args.id);
				if (!card || card.projectId !== p.id) return { output: [{ type: "text", text: "找不到這張卡" }] };
				if (card.column === "proposed" || card.column === "rejected") return { output: [{ type: "text", text: "未核准的卡不能更新" }] };
				store.updateCard(card.id, { ...(args.column ? { column: args.column } : {}), ...(args.note ? { note: args.note } : {}) });
				return { output: [{ type: "text", text: "已更新" }] };
			},
		});

		const StewardExt = defineExtension({
			name: "steward",
			hooks: [
				hook(CompactionTask, createCompactHook({
					projectOf: (id) => { try { return projectOf(id); } catch { return undefined; } },
					modelRefOf: (id) => this.configuredRef.get(id),
					fallbackRef: (p) => routeFor("digest", { private: !!p?.private }),
					log: (m) => console.error(new Date().toISOString(), m),
				})),
				hook(GenerationTask, createRecallHook({
					recall: () => this.recall,
					projectOf: (id) => { try { return projectOf(id as never); } catch { return undefined; } }, // 原值查,跟工具一樣(執行時可能是數字)
					log: (m) => console.log(new Date().toISOString(), m),
				})),
			],
			sections: [
				section("persona", () => PERSONA(), { tag: false }),
				section("project", (input) => {
					const id = input.conversationId ? this.projectByConversation.get(input.conversationId) : undefined;
					const p = id ? store.project(id) : undefined;
					return p ? `專案:${p.name}\n路徑:${p.root}\n類型:${p.kind}` : undefined;
				}),
			],
			tools: [updateState, listCards, proposeCard, updateCard, reviseCard, repoListTool, repoReadTool, repoGitTool],
			tasks: [CardWatch, PatrolClock],
		});

		const registry = createRegistry();
		registry.install(StewardExt);
		const models = await buildModels();
		this.models = models;
		this.harness = await Harness.open(await openNodeSqliteStorage(DB_PATH), {
			models,
			registry,
			settings: {
				extensions: [StewardExt],
				retry: { enabled: true, maxRetries: 6, baseDelayMs: 3000 },
				afterFailedRun: "continue",
				compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, backgroundTokens: 32768 },
			},
			identity: { attribution: { name: "agent-steward", url: "http://localhost" } },
			onReport: (error, info) => console.error("[steward] report", info.type, String(error).slice(0, 300)),
		}, ctx);
		for (const p of store.projects()) if (p.conversationId) this.projectByConversation.set(p.conversationId, p.id);
		this.harness.resume();
		// 記憶搜尋的索引在背景建立;失敗只記錄,不影響管家
		try {
			this.recall = new Recall({
				store: new RecallStore(join(DATA_DIR, "recall.sqlite")),
				projects: () => store.projects(),
				readEntries: readEntriesFrom(() => this.harness as never, ctx),
				embedder: embedderFor,
				log: (m) => console.log(new Date().toISOString(), m),
			});
			this.recall.start();
		} catch (e) {
			console.error(new Date().toISOString(), "[recall] 啟動失敗", e);
		}
		await this.ensurePatrolClock();
	}

	/**
	 * 每項工作用哪個模型:設定頁「路由」(主要/備用)。隱私專案只用「隱私專案」那個模型、不提案。
	 * 提案檢查與巡檢能開卡;只有巡檢能唯讀查證 repo。
	 */
	private modelFor(p: Project, role: Role = "judge", fallback = false) {
		const canPropose = !p.private && (role === "judge" || role === "patrol") && p.kind === "project";
		const remove = [...(canPropose ? [] : [this.proposeTool]), ...(role === "patrol" ? [] : this.repoTools)] as never[];
		return {
			model: routeFor(role === "patrol" ? "judge" : role, { private: p.private, fallback }),
			thinkingLevel: "medium" as const,
			modelTools: remove.length ? { remove } : null,
		};
	}

	private async ensureConfigured(p: Project, conv: { id: string; configure: (c: never, x: typeof ctx) => Promise<void> }, role: Role, fallback = false) {
		const change = this.modelFor(p, role, fallback);
		const removed = change.modelTools?.remove.map((t) => t === this.proposeTool ? "noprop" : `norepo${this.repoTools.indexOf(t)}`).join(",") ?? "all";
		const key = `${change.model.provider}/${change.model.modelId}/${removed}`;
		this.configuredRef.set(conv.id, { provider: change.model.provider, modelId: change.model.modelId });
		if (this.configured.get(conv.id) === key) return;
		await conv.configure(change as never, ctx);
		this.configured.set(conv.id, key);
	}

	/** 取得(必要時建立)專案的對話 */
	async conversation(p: Project) {
		const { store } = this.deps;
		if (p.conversationId) {
			const existing = await this.harness.conversation(p.conversationId as never, ctx);
			if (existing) return existing;
		}
		const conv = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent: this.modelFor(p) as never }, ctx);
		store.updateProject(p.id, { conversationId: conv.id });
		this.projectByConversation.set(conv.id, p.id);
		return conv;
	}

	/** 設定頁改了接口或路由:所有對話下次送訊息時重新選模型 */
	resetModels(): void {
		this.configured.clear();
		this.configuredRef.clear();
	}

	/** 隱私設定改變時(例如使用者在看板切換):下次送訊息時重新設定模型 */
	async syncModel(p: Project): Promise<void> {
		if (p.conversationId) this.configured.delete(p.conversationId);
	}

	private serial<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.queue.get(projectId) ?? Promise.resolve();
		const next = prev.catch(() => undefined).then(fn);
		this.queue.set(projectId, next);
		return next;
	}

	/** 送一則訊息給專案對話,等回答,回傳文字。模型失敗會丟 StewardUnanswered。 */
	async send(p: Project, content: string, opts: { role?: Role; requestId?: string; timeoutMs?: number; fallback?: boolean } = {}): Promise<string> {
		const role = opts.role ?? "judge";
		try {
			return await this.sendOnce(p, content, opts);
		} catch (e) {
			// 背景工作(整理回報、提案檢查):主要模型失敗就自動改用備用;聊天室由使用者決定(按「改用備用模型」)
			if (role === "chat" || opts.fallback || p.private || !hasFallback(role === "patrol" ? "judge" : role)) throw e;
			console.error(new Date().toISOString(), "[steward] 主要模型失敗,改用備用", p.name, role, String((e as Error).message ?? e).slice(0, 200));
			return this.sendOnce(p, content, { ...opts, fallback: true });
		}
	}

	private async sendOnce(p: Project, content: string, opts: { role?: Role; requestId?: string; timeoutMs?: number; fallback?: boolean }): Promise<string> {
		const { role = "judge", requestId, timeoutMs, fallback = false } = opts;
		// 聊天室用的是電腦上的 agent CLI:不經過管家的對話,給它專案簡報和最近的問答
		if (role === "chat") {
			const ref = routeFor("chat", { private: p.private, fallback });
			const cli = this.cliOf(ref.provider);
			if (cli) return runCli(cli, ref.modelId, this.chatSystem(p), content, timeoutMs ?? 180_000).catch((e) => { throw new StewardUnanswered(String((e as Error).message ?? e)); });
		}
		const run = async () => {
			const conv = await this.conversation(p);
			await this.ensureConfigured(p, conv as never, role, fallback);
			const submission = await conv.submit({ type: "input", content, ...(requestId ? { requestId } : {}) }, ctx);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timedOut = timeoutMs
				? new Promise<"timeout">((ok) => { timer = setTimeout(() => ok("timeout"), timeoutMs); })
				: new Promise<never>(() => {});
			const settled = await Promise.race([submission.wait(ctx), timedOut]).finally(() => clearTimeout(timer));
			if (settled === "timeout") {
				// 模型卡住:中止這一題,後面的問題才不會被擋住
				await (conv as unknown as { abort(c: typeof ctx): Promise<void> }).abort(ctx).catch(() => undefined);
				throw new StewardUnanswered(tr("等了 {seconds} 秒沒有回應", { seconds: Math.round(timeoutMs! / 1000) }));
			}
			if (settled.status !== "done" || settled.type !== "input") {
				const why = "reason" in settled ? `${settled.reason} ${JSON.stringify((settled as { detail?: unknown }).detail ?? "").slice(0, 400)}` : settled.status;
				console.error(new Date().toISOString(), "[steward] 沒有回答", p.name, why);
				throw new StewardUnanswered(why);
			}
			const answer = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
			const msg = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
			return (msg?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
		};
		return this.serial(p.id, async () => {
			// 巡檢的工具限制只在輪到巡檢這一題時生效,排在前面的其他題不受影響
			if (role === "patrol") this.patrolActive.add(p.id);
			try {
				return await run();
			} finally {
				if (role === "patrol") this.patrolActive.delete(p.id);
			}
		});
	}

	/**
	 * 單次問模型(不寫進任何專案對話):建議問題、產生提交訊息。用路由設定,主要失敗自動改用備用。
	 * 隱私專案只用隱私路由的模型,失敗也不改用備用。
	 */
	async oneShot(system: string, user: string, role: "suggest" | "commitmsg" = "commitmsg", opts: { private?: boolean } = {}): Promise<string> {
		try {
			return await this.oneShotWith(system, user, routeForProject(role, { private: opts.private }));
		} catch (e) {
			if (opts.private || !hasFallback(role)) throw e;
			return this.oneShotWith(system, user, routeForProject(role, { fallback: true }));
		}
	}

	/** 用指定的模型問一次(設定頁「測試連線」也用這個) */
	async oneShotWith(system: string, user: string, ref: { provider: string; modelId: string }, maxTokens = 2000): Promise<string> {
		const cli = this.cliOf(ref.provider);
		if (cli) return runCli(cli, ref.modelId, system, user);
		if (!this.models) throw new Error(tr("管家還沒準備好"));
		const model = (this.models as unknown as { getModel(p: string, id: string): unknown }).getModel(ref.provider, ref.modelId);
		if (!model) throw new Error(tr("找不到模型 {provider}/{model}(到設定 → AI 接口確認)", { provider: ref.provider, model: ref.modelId }));
		const msg = await (this.models as unknown as { completeSimple(m: unknown, c: unknown, o?: unknown): Promise<{ content?: { type: string; text?: string }[]; errorMessage?: string }> }).completeSimple(
			model,
			{ systemPrompt: system, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
			{ reasoning: "low", maxTokens },
		);
		if (msg.errorMessage) throw new Error(msg.errorMessage);
		return (msg.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
	}

	/**
	 * 派工前更新:在專案的長期對話(記得完整脈絡)請管家改寫舊卡,等它呼叫 revise_card。
	 * 回傳 "revised" / "withdrawn" / "unchanged"(模型沒呼叫工具或失敗也算 unchanged,照原卡派工)。
	 */
	async refreshCard(p: Project, card: Card): Promise<"revised" | "withdrawn" | "unchanged"> {
		const since = card.revisedAt ?? card.createdAt;
		const msg = `【派工前更新】卡 #${card.id}「${card.title}」(交給 ${card.agent})是 ${since} 寫的,使用者剛核准要派工;在那之後專案已經有新進展。
目前的工作說明:
${card.instructions}

完成條件:${card.doneCriteria}

請依目前的專案狀態呼叫一次 revise_card(id=${card.id})。`;
		try { await this.send(p, msg, { role: "judge", timeoutMs: 180_000 }); } catch { return "unchanged"; }
		const now = this.deps.store.card(card.id);
		if (!now) return "unchanged";
		if (now.column === "proposed") return "withdrawn";
		return now.revisedAt && now.revisedAt > since ? "revised" : "unchanged";
	}

	/**
	 * 支線「帶回主線」:把支線的對話整理成要送回主線 agent 的結論。單次問模型,不寫進專案對話。
	 * 用「整理 agent 回報」的模型(隱私專案用隱私模型),主要失敗自動改用備用。
	 */
	async handoffDraft(p: Project, info: { label: string; mainLabel: string }, content: string): Promise<string> {
		const system = `${PERSONA()}

以下是這個專案目前的狀態:

${brief(this.deps.store, p, { recent: 5 })}

使用者在主線 agent(「${info.mainLabel}」)之外開了一條支線 agent(「${info.label}」)另外問問題或做事。現在要把支線的結論送回主線。規則:
- 寫給主線 agent 看,3 到 8 句或條列,${isEn() ? "English." : "繁體中文。"}
- 包含:支線問了什麼、得到什麼結論、做了哪些決定、改了哪些檔案(只寫路徑)、還有什麼沒解決。
- 只寫支線裡真的出現過的內容,不要編造;支線沒做任何事就直說。
- 不要開場白、不要客套,直接輸出要送出的內容。`;
		const user = `【支線的對話】\n${content.slice(-60_000)}`;
		const ask = (fallback: boolean) => this.oneShotWith(system, user, routeFor("digest", { private: p.private, fallback }), 2000);
		try {
			return await ask(false);
		} catch (e) {
			if (p.private || !hasFallback("digest")) throw e;
			return ask(true);
		}
	}

	/** 不經過管家對話回答提問時用的系統提示:管家身分 + 專案簡報 + 最近的問答 */
	private chatSystem(p: Project, dropLast = true): string {
		// 圈選、引用的內容一起帶上(只有問題文字的話,「這題」指的是什麼會接不上)
		const history = recentChat(p.id, 8).slice(0, dropLast ? -1 : undefined).map((e) => `${e.role === "me" ? "使用者" : "管家"}:${e.text.slice(0, 1500)}${e.role === "me" && e.quote?.text ? `\n(${e.via === "圈選" ? "圈到的內容" : "引用"} ${e.quote.path ?? ""}:${e.quote.text.slice(0, 1500)})` : ""}`).join("\n");
		return `${PERSONA()}\n\n你現在只負責回答【提問】,沒有任何工具可用。回答會顯示在網頁對話框,支援 Markdown(粗體、清單、行內程式、程式區塊、表格、小標題、引用;數學式用 $…$ 或 $$…$$),不要用 HTML。以下是這個專案目前的狀態:\n\n${brief(this.deps.store, p, { recent: 8 })}${history ? `\n\n最近的問答:\n${history}` : ""}`;
	}

	/**
	 * 浮動球「開工作卡」:根據專案狀態、最近的問答、附加的檔案路徑和使用者的指示擬一張草稿。
	 * 用「提案檢查」的模型(隱私專案用隱私模型);previous 有給就是依指示修改那張草稿。
	 */
	async draftCard(p: Project, opts: { instruction: string; files: string[]; agents: { id: string; name: string }[]; previous?: { title: string; agent: string; instructions: string; doneCriteria: string } }): Promise<{ title: string; agent: string; instructions: string; doneCriteria: string }> {
		const system = `${this.chatSystem(p)}

現在使用者要你擬一張「工作卡」,之後會交給一個 AI agent 去做。規則:
- 標題簡短具體(30 字以內)。
- instructions 要讓一個完全沒背景的 agent 也能開工:寫清楚專案位置(${p.root})、要做什麼、要先讀哪些檔案(只寫路徑,不要貼檔案內容)、有什麼限制;遵守專案狀態裡的重要決定與卡點。
- done_criteria 要可驗證。
- agent 從這些裡面選最適合的一個:${opts.agents.map((a) => a.id).join(" / ") || "pi"}。
- 只輸出一個 JSON 物件:{"title": "…", "agent": "…", "instructions": "…", "done_criteria": "…"},不要其他文字。`;
		const user = [
			opts.previous ? `目前的草稿:\n${JSON.stringify(opts.previous, null, 1)}\n\n請依照使用者的意見修改:${opts.instruction || "(沒有說明,請讓它更清楚完整)"}` : `使用者的指示:${opts.instruction || "(沒有特別說明,請根據最近的問答判斷要做什麼)"}`,
			opts.files.length ? `使用者附上的檔案(請在 instructions 裡要 agent 先讀):\n${opts.files.map((f) => `- ${f}`).join("\n")}` : "",
		].filter(Boolean).join("\n\n");
		const tryRef = async (fallback: boolean) => {
			const ref = routeFor("judge", { private: p.private, fallback });
			const text = await this.oneShotWith(system, user, ref, 4000);
			const m = text.match(/\{[\s\S]*\}/);
			if (!m) throw new Error(tr("模型沒有給出草稿"));
			const j = JSON.parse(m[0]) as Record<string, unknown>;
			const str = (k: string) => String(j[k] ?? "").trim();
			if (!str("title") || !str("instructions")) throw new Error(tr("草稿缺少標題或指示"));
			// 預設只用在新草稿;修改草稿時保留使用者在下拉選單選的
			const agent = chooseCardAgent(str("agent"), { available: opts.agents, defaultAgent: opts.previous ? "" : settings().cards.defaultAgent }).agent;
			return { title: str("title").slice(0, 80), agent, instructions: str("instructions"), doneCriteria: str("done_criteria") || "完成上述要求並說明改了什麼" };
		};
		try { return await tryRef(false); }
		catch (e) {
			if (p.private || !hasFallback("judge")) throw e;
			return tryRef(true);
		}
	}

	/**
	 * 別的專案的 agent 問這個專案的事:用這個專案的簡報、最近問答單次回答,不寫進這個專案的管家對話。
	 * askerPrivate = 發問的專案是隱私專案(問題可能帶有隱私內容)→ 用隱私模型。
	 */
	async askAbout(target: Project, question: string, askerPrivate: boolean): Promise<string> {
		const system = `${this.chatSystem(target, false)}\n\n(這個問題是從另一個專案的 agent 問的,只回答「${target.name}」這個專案的事;需要細節時告訴它專案位置(${target.root}),請它自己去讀檔案。)`;
		const ref = routeFor("chat", { private: askerPrivate });
		const cli = this.cliOf(ref.provider);
		if (cli) return runCli(cli, ref.modelId, system, question);
		return this.oneShotWith(system, question, ref, 4000);
	}

	/** 有圖片的提問:用看得懂圖片的模型單次回答(不寫進管家的對話) */
	async askWithImages(p: Project, content: string, images: { data: string; mimeType: string }[], ref: { provider: string; modelId: string }, timeoutMs = 180_000): Promise<string> {
		if (!this.models) throw new StewardUnanswered(tr("管家還沒準備好"));
		const model = (this.models as unknown as { getModel(p: string, id: string): unknown }).getModel(ref.provider, ref.modelId);
		if (!model) throw new StewardUnanswered(tr("找不到模型 {provider}/{model}", { provider: ref.provider, model: ref.modelId }));
		const ask = (this.models as unknown as { completeSimple(m: unknown, c: unknown, o?: unknown): Promise<{ content?: { type: string; text?: string }[]; errorMessage?: string }> }).completeSimple(
			model,
			{ systemPrompt: this.chatSystem(p), messages: [{ role: "user", content: [{ type: "text", text: content }, ...images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }))], timestamp: Date.now() }] },
			{ reasoning: "low", maxTokens: 4000 },
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const msg = await Promise.race([ask, new Promise<never>((_, no) => { timer = setTimeout(() => no(new StewardUnanswered(tr("等了 {seconds} 秒沒有回應", { seconds: Math.round(timeoutMs / 1000) }))), timeoutMs); })]).finally(() => clearTimeout(timer));
		if (msg.errorMessage) throw new StewardUnanswered(msg.errorMessage);
		const text = (msg.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
		if (!text) throw new StewardUnanswered(tr("模型沒有回答"));
		return text;
	}

	/** 這個接口是不是電腦上的 agent CLI(是的話回傳是哪一個) */
	private cliOf(providerId: string) {
		const c = settings().providers.find((x) => x.id === providerId && x.type === "agent-cli");
		return c && isCliKind(c.cli) ? c.cli : undefined;
	}

	/** 各模型累計 token 用量(整個管家) */
	async usage(): Promise<Record<string, { input: number; output: number; totalTokens: number }>> {
		const u = (await this.harness.usage(ctx)) as { models: Record<string, { input: number; output: number; totalTokens: number }> };
		return Object.fromEntries(Object.entries(u.models).map(([k, v]) => [k, { input: v.input, output: v.output, totalTokens: v.totalTokens }]));
	}

	/** 唯讀巡檢一個專案,發現問題只開提案卡。 */
	async patrol(p: Project, opts: { force?: boolean } = {}) {
		const cfg = settings().patrol;
		const now = Date.now();
		if (p.kind !== "project") return { skipped: tr("雜務與總覽不巡檢") };
		const rootExists = existsSync(p.root);
		if (settings().verification.track && p.status === "active" && rootExists) {
			const { head } = collectSignals(p.root, { checks: { docs: false, untracked: false, ci: false, state: false } });
			if (p.verify?.head !== head) p.verify = this.deps.store.updateProject(p.id, { verify: verifyStats(p.root) }).verify;
		}
		if (p.private) return { skipped: tr("隱私專案不巡檢") };
		if (!rootExists) return { skipped: tr("找不到專案資料夾") };
		if (!opts.force && (!cfg.enabled || p.status !== "active")) return { skipped: patrolDue(p, undefined, cfg, now, rootExists).reason };
		if (this.patrolBudget.has(p.id)) return { skipped: tr("這個專案正在巡檢") };
		const signals = { ...collectSignals(p.root, { since: p.lastPatrol?.at, checks: cfg.checks }), verify: p.verify };
		if (!opts.force) {
			const due = patrolDue(p, signals.head, cfg, now, rootExists);
			if (!due.due) return { skipped: due.reason };
		}
		const cards = this.deps.store.cards(p.id);
		const rejectedTitles = cards.filter((c) => c.column === "rejected" && Date.parse(c.updatedAt) >= now - 30 * 24 * 3_600_000).map((c) => c.title);
		const openProposed = cards.filter((c) => c.column === "proposed").length;
		const budget = openProposed >= 3 ? 0 : cfg.maxCards;
		this.patrolBudget.set(p.id, budget);
		try {
			const answer = await this.send(p, patrolMessage(p, signals, cfg, rejectedTitles, openProposed), { role: "patrol", timeoutMs: 600_000 });
			const proposed = budget - (this.patrolBudget.get(p.id) ?? 0);
			const summary = answer.match(/(?:^|\n)\**(?:總結|Summary)\**[:：]\s*([\s\S]*)/i)?.[1].trim() || answer.slice(0, 300);
			this.deps.store.updateProject(p.id, { lastPatrol: { at: new Date(now).toISOString(), head: signals.head, summary, proposed } });
			this.patrolLastError = undefined;
			return { summary, proposed, answer };
		} catch (e) {
			this.patrolLastError = String((e as Error).message ?? e);
			// 自動巡檢失敗也記下時間,等下一個巡檢週期再試,不會每次醒來都重送
			if (!opts.force) this.deps.store.updateProject(p.id, { lastPatrol: { at: new Date(now).toISOString(), head: signals.head, summary: tr("巡檢失敗:{error}", { error: this.patrolLastError.slice(0, 200) }), proposed: 0 } });
			throw e;
		} finally {
			this.patrolBudget.delete(p.id);
		}
	}

	/** 確保總覽對話有一個持續喚醒巡檢的背景任務。 */
	private async ensurePatrolClock(): Promise<void> {
		try {
			if ((await this.patrolStatus()).clock) return;
			const conv = await this.conversation(ensureSpecial(this.deps.store, OVERVIEW_ROOT));
			await conv.commit((tx) => tx.createTask(this.patrolClock as never, {} as never, { ownership: { kind: "conversation" }, background: true }), ctx);
		} catch (e) {
			console.error(new Date().toISOString(), "[patrol] 鬧鐘建立失敗", e);
		}
	}

	/** 每次醒來只巡一個到期的專案,避免同時送出多個模型請求。 */
	private async onPatrolTick(): Promise<void> {
		this.patrolLastTickAt = new Date().toISOString();
		if (this.patrolRunning || this.patrolBudget.size) return;
		this.patrolRunning = true;
		try {
			const cfg = settings().patrol;
			const track = settings().verification.track;
			for (const p of this.deps.store.projects()) {
				// 關閉追蹤時清掉舊統計,專案頁才不會繼續顯示
				if (!track) { if (p.verify) this.deps.store.updateProject(p.id, { verify: undefined }); continue; }
				if (p.kind !== "project" || p.status !== "active" || !existsSync(p.root)) continue;
				const { head } = collectSignals(p.root, { checks: { docs: false, untracked: false, ci: false, state: false } });
				if (p.verify?.head !== head) this.deps.store.updateProject(p.id, { verify: verifyStats(p.root) });
			}
			if (!cfg.enabled) return;
			for (const p of this.deps.store.projects()) {
				if (p.kind !== "project" || p.status !== "active" || p.private || !existsSync(p.root)) continue;
				const { head } = collectSignals(p.root, { checks: { docs: false, untracked: false, ci: false, state: false } });
				if (!patrolDue(p, head, cfg, Date.now(), true).due) continue;
				await this.patrol(p);
				break;
			}
		} catch (e) {
			this.patrolLastError = String((e as Error).message ?? e);
			console.error(new Date().toISOString(), "[patrol] 巡檢失敗", e);
		} finally {
			this.patrolRunning = false;
		}
	}

	/** 巡檢鬧鐘與最近執行狀態,給 health 看。 */
	async patrolStatus() {
		const g = await this.harness.taskGraph(ctx);
		try {
			const value = (g as { value?: { tasks?: Record<string, { kind?: string }> } }).value ?? (g as unknown as { tasks?: Record<string, { kind?: string }> });
			const clock = Object.values(value.tasks ?? {}).filter((t) => t.kind === "steward.patrolClock").length;
			return { enabled: settings().patrol.enabled, lastTickAt: this.patrolLastTickAt, lastError: this.patrolLastError, running: this.patrolRunning || this.patrolBudget.size > 0, clock };
		} finally {
			(g as { dispose?: () => void }).dispose?.();
		}
	}

	/** 派工成功後呼叫:建立一個超時提醒任務(掛在「總覽」對話,背景執行不佔住對話) */
	async watchCard(cardId: string, paneId: string, terminalId?: string): Promise<void> {
		const overview = ensureSpecial(this.deps.store, OVERVIEW_ROOT);
		const conv = await this.conversation(overview);
		await conv.commit(
			(tx) => tx.createTask(this.cardWatch as never, { cardId, paneId, terminalId, startedAt: Date.now() } as never, { ownership: { kind: "conversation" }, background: true }),
			ctx,
		);
	}

	/** 目前還在等的派工(給 health 看) */
	async watchedCards(): Promise<number> {
		const g = await this.harness.taskGraph(ctx);
		const value = (g as { value?: { tasks?: Record<string, { kind?: string }> } }).value ?? (g as unknown as { tasks?: Record<string, { kind?: string }> });
		const n = Object.values(value.tasks ?? {}).filter((t) => t.kind === "steward.cardWatch").length;
		(g as { dispose?: () => void }).dispose?.();
		return n;
	}

	async close(): Promise<void> {
		this.recall?.stop();
		await this.harness.close(ctx);
	}
}
