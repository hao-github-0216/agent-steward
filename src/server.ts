// HTTP API + 看板網頁 + SSE 即時更新。只綁本機與 tailnet IP。
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathInside, SERVICE, serviceHint } from "./platform.ts";
import { connect as netConnect, isIPv4 } from "node:net";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Duplex } from "node:stream";
import { appendFileSync, closeSync, mkdirSync, openSync, statSync as fileStat } from "node:fs";
import { authorize, authorizeTerminal, authAllowed, clientAddress, issueLocalTicket, redeemLocalTicket, hasDesktopToken, hasLocalToken, hasPassword, hasSetupCode, isPureLocal, listSessions, lock, login, logout, recordAuthFailure, revokeOthers, revokeSession, sessionLive, setPassword, unlock, unlockSession, issueSession } from "./terminal-auth.ts";
import { addCredential, addDeviceKey, hasCredentialFor, hasDeviceKey, hostIsIp, listCredentials, listDeviceKeys, newChallenge, removeCredential, removeDeviceKey, userId as webauthnUserId, verifyDeviceLogin, verifyLogin, verifyRegistration } from "./webauthn.ts";
import { normalizePairingCode, PairingCodes } from "./pairing.ts";
import { execFile, execFileSync, spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import { getCurrent, getSession, putCurrent, putSession } from "./code-session.ts";
import { listDevices, pushAll, pushMode, registerDevice, tokenMatches, unregisterDevice } from "./apns.ts";
import { desktopSignal, expandHome, findTailscale, onSettingsChange, providerLabel, publicSettings, settings, stripMasked, updateSettings } from "./settings.ts";
import { hermesSecret, notify } from "./notify.ts";
import { APP_DIR, agentIdOf, chooseCardAgent, dispatchableAgents, listAgents, setAgent } from "./agents.ts";
import { checkUpdate } from "./update.ts";
import { resolvePorts } from "./ports.ts";
import { checkIntegrity, integrityStatus } from "./integrity.ts";
import { serveOff, serveOn } from "./tailscale.ts";
import { cancelLogin, loginStatus, startLogin, submitCode } from "./oauth-login.ts";
import { stewardAuth } from "./auth-store.ts";
import { buildLatex } from "./latex.ts";
import { PasteError, savePastedImage } from "./term-paste.ts";
import { bridgeTerminalSocket, terminalEndpoint } from "./term-proxy.ts";
import { closeMoshSession, closeMoshSessionsWhere, MoshError, moshStatus, startMoshSession, tailnetIPv4 } from "./mosh.ts";
import { checkMoshUpdate, upgradeMosh } from "./mosh-update.ts";
import { findSnapPane, parseSnap, snapPrompt, terminalContext } from "./snap.ts";
import { pluginEnabled, pluginList, removePluginFiles, togglePlugin } from "./plugins.ts";
import { handleDav, officeEditing, officeLink, officeRestore, officeVersionFile, officeVersions } from "./office-dav.ts";
import { check as checkPython, installKernel, pyId, kernelInfo, pythonEnvs, sendKernel, startKernel, stopKernelFor, subscribe as subscribeKernel } from "./notebook.ts";
import { CLI_KINDS, detectCliProviders, isCliKind } from "./agent-cli.ts";
import { chatUsesCli, compatInfo, fillEmptyRouting, missingCoreRoutes, imageRoute, LOGIN_PROVIDERS, signedIn, testModelFor, hasFallback, modelIds, modelLabel, NoModelError, parseRef, routeFor, syncProviders } from "./models.ts";
import { mentionsPrivate, publicProjectView } from "./privacy.ts";
import { embedTexts } from "./recall.ts";
import { BUILTINS, detectPiProviders, type ProviderConfig } from "./settings.ts";
import { appendChat, updateChat, clearChat, getSuggestions, putSuggestions, readChat, recentChat, markShared, unseenImageTurns, onChatChange, onChatAppend, type ChatQuote } from "./chat-log.ts";
import { chatReplyPush, clearAway, markAway, takeAway } from "./chat-away.ts";
import { CodeError, diffIn, fileForChat, fileStamps, findFiles, fsOp, gitActionIn, inProject, isRepo, listDir, pdfInkStamps, rawFile, readFile, statusIn, uploadFile, vectorizePdfInk, viewFile, writeFile, writePdf } from "./code.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { brief } from "./brief.ts";
import { liteCard, liteProject } from "./board-lite.ts";
import { isEn, readEnTable, renderIndex, tr } from "./i18n.ts";
import { DATA_DIR, HOME, HOSTS, isPrivatePath, MISC_ROOTS, PORT, publicUrl } from "./config.ts";
import { dispatchCard, focusProject } from "./dispatch.ts";
import { askCard, cancelQuestion, FollowUpError, retryQuestion } from "./followup.ts";
import { BranchError, callerPane, closeBranch, draftHandoff, mainAlive, openBranch, pickMainPane, queueHandoff } from "./branch.ts";
import { herdrCli, listPanes, listWorkspaces } from "./herdr.ts";
import { boundSpace, ensureSpace, movePane, projectOfSpace, runTidy, strayPanes, tidyPlan } from "./spaces.ts";
import { worktreeTree } from "./worktree-tree.ts";
import { chatPlan, findWorktree, ignoreWorktrees, listWorktrees, mergePreview, mergeWorktree, removeWorktreeItem, untrackGitlinks, worktreeCounts, worktreeView, WorktreesError } from "./worktrees.ts";
import { createProject } from "./create.ts";
import { cleanupPendingProjects, displayProject, ensureSpecial, MISC_ROOT, OVERVIEW_ROOT, ownerOf, resolveProject } from "./projects.ts";
import type { Steward } from "./steward.ts";
import type { Card, CardColumn, Project, Store } from "./store.ts";
import type { Watcher } from "./watcher.ts";

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const MOVABLE: CardColumn[] = ["proposed", "approved", "running", "blocked", "done", "rejected"];

/** OpenAI 相容接口的模型清單(GET {baseUrl}/models) */
async function fetchCompatModels(c: ProviderConfig): Promise<string[]> {
	const base = (c.baseUrl ?? "").replace(/\/$/, "");
	let r: Response;
	try {
		r = await fetch(`${base}/models`, { headers: c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}, signal: AbortSignal.timeout(10_000) });
	} catch (e) {
		throw new Error(tr("連不上 {base}:{error}", { base, error: (e as Error).message }));
	}
	if (!r.ok) throw new Error(tr("{base}/models 回應 {status}", { base, status: r.status }));
	return (((await r.json()) as { data?: { id: string }[] }).data ?? []).map((m) => m.id).filter(Boolean);
}

/** 網頁對話框能顯示的格式(附在使用者從網頁問的問題後面,管家的長期對話也看得到) */
const CHAT_FORMAT = "\n\n(回答會顯示在網頁對話框,支援 Markdown:**粗體**、清單、`行內程式`、```程式區塊```、表格、## 小標題、> 引用;數學式用 $…$ 或 $$…$$。不要用 HTML。)";

async function body(req: IncomingMessage): Promise<any> {
	const chunks: Buffer[] = [];
	for await (const c of req) chunks.push(c as Buffer);
	if (!chunks.length) return {};
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * 卡片移動規則:每種拖法都要有明確意義,沒有意義的直接拒絕(看板會彈回原欄位並顯示原因)。
 *   提案 → 已核准:派工        卡住/完成 → 已核准:重新派工(附上次結果)
 *   進行中:只能由派工產生     進行中/已核准 ↔ 卡住/完成:手動標記
 *   任何 → 提案:退回重新考慮  任何 → 不要:不做了
 */
function moveRule(from: CardColumn, to: CardColumn): { ok: true; action?: "dispatch" | "redispatch" } | { ok: false; reason: string } {
	if (from === to) return { ok: false, reason: tr("已經在這一欄") };
	if (to === "running") return { ok: false, reason: tr("「進行中」只能由派工產生:要派工請拖到「已核准」") };
	if (to === "approved") {
		if (from === "proposed") return { ok: true, action: "dispatch" };
		if (from === "blocked" || from === "done") return { ok: true, action: "redispatch" };
		return { ok: false, reason: tr("這張卡已經在派工中") };
	}
	if (to === "blocked" || to === "done") {
		if (from === "running" || from === "approved" || from === "blocked" || from === "done") return { ok: true };
		return { ok: false, reason: tr("還沒派工的提案不能直接標成卡住/完成:不要的話請按「不要」") };
	}
	if (to === "proposed" || to === "rejected") return { ok: true };
	return { ok: false, reason: tr("不支援這種移動") };
}

function header(req: IncomingMessage, name: string): string | undefined {
	const v = req.headers[name];
	return Array.isArray(v) ? v[0] : v;
}

function send(res: ServerResponse, status: number, data: unknown, type = "application/json; charset=utf-8") {
	const body = typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data);
	const headers: Record<string, string> = { "content-type": type, "cache-control": "no-store" };
	const out = maybeGzip(res, headers, body);
	res.writeHead(status, headers);
	res.end(out);
}

/** 文字類回應超過 1KB、而且瀏覽器接受 gzip 時壓縮(海外連回來時傳輸量是主要延遲)。 */
function maybeGzip(res: ServerResponse, headers: Record<string, string>, body: string | Buffer, cached?: Buffer): string | Buffer {
	const accepts = /\bgzip\b/.test(String(res.req?.headers["accept-encoding"] ?? ""));
	const textual = /^(text\/|application\/(json|javascript)|image\/svg)/.test(headers["content-type"] ?? "");
	if (!textual || Buffer.byteLength(body) < 1024) return body;
	res.setHeader("vary", "accept-encoding");
	if (!accepts) return body;
	res.setHeader("content-encoding", "gzip");
	return cached ?? gzipSync(body, { level: 6 });
}

const gzipCache = new Map<string, Buffer>();
/** 網頁與 /web 檔:帶 ETag 讓瀏覽器留著,每次只確認有沒有改,沒改就回 304 不重傳。 */
function sendCacheable(req: IncomingMessage, res: ServerResponse, body: string | Buffer, type: string) {
	const tag = `W/"${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"`;
	const headers: Record<string, string> = { "content-type": type, "cache-control": "private, no-cache", etag: tag };
	if (header(req, "if-none-match") === tag) {
		res.writeHead(304, { "cache-control": headers["cache-control"], etag: tag, vary: "accept-encoding" });
		return res.end();
	}
	let gz = gzipCache.get(tag);
	if (!gz && Buffer.byteLength(body) >= 1024) {
		gz = gzipSync(body, { level: 9 });
		if (gzipCache.size > 64) gzipCache.clear();
		gzipCache.set(tag, gz);
	}
	const out = maybeGzip(res, headers, body, gz);
	res.writeHead(200, headers);
	res.end(out);
}

/** 設定改變後在背景重新套用桌面整合,輸出留在資料目錄。 */
function runDesktopSetup(): void {
	const log = join(DATA_DIR, "logs", "desktop-setup.log");
	let out: number | undefined;
	try {
		mkdirSync(dirname(log), { recursive: true });
		appendFileSync(log, `\n===== ${new Date().toISOString()} =====\n`);
		out = openSync(log, "a");
		const node = process.env.STEWARD_NODE || process.execPath;
		const child = spawn(node, ["--experimental-strip-types", "--no-warnings", join(APP_DIR, "src", "desktop-setup.ts")], {
			env: { ...process.env, STEWARD_APP_DIR: APP_DIR, STEWARD_NODE: node },
			stdio: ["ignore", out, out], windowsHide: true,
		});
		child.on("error", (error) => appendFileSync(log, `[desktop-setup] ${error.message}\n`));
		child.on("close", (code, signal) => appendFileSync(log, `[desktop-setup] exit ${code ?? signal}\n`));
	} catch (error) {
		console.error("[desktop-setup] 無法啟動", error);
	} finally {
		if (out !== undefined) closeSync(out);
	}
}

type ConnectionPeer = { name: string; os: string; direct: boolean; relay: string | null };
type ConnectionPeers = { ips: string[]; peer: ConnectionPeer }[];
let connectionCache: { until: number; peers: ConnectionPeers | undefined } | undefined;
let connectionQuery: Promise<ConnectionPeers | undefined> | undefined;

/** 共用查詢與五秒快取,只保留裝置資訊與是否直連,不保留公網位址。 */
function connectionPeers(): Promise<ConnectionPeers | undefined> {
	if (connectionQuery) return connectionQuery;
	if (connectionCache && connectionCache.until > Date.now()) return Promise.resolve(connectionCache.peers);
	connectionQuery = new Promise<ConnectionPeers | undefined>((resolve) => {
		const bin = findTailscale();
		if (!bin) return resolve(undefined);
		execFile(bin, ["status", "--json"], { encoding: "utf8", timeout: 3000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
			if (error) return resolve(undefined);
			try {
				const status = JSON.parse(stdout);
				const peers: ConnectionPeers = Object.values(status.Peer ?? {}).map((value) => {
					const p = value as { TailscaleIPs?: unknown; HostName?: unknown; OS?: unknown; CurAddr?: unknown; Relay?: unknown };
					return {
						ips: Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs.filter((ip): ip is string => typeof ip === "string") : [],
						peer: { name: typeof p.HostName === "string" ? p.HostName : "", os: typeof p.OS === "string" ? p.OS : "",
							direct: typeof p.CurAddr === "string" && p.CurAddr.trim().length > 0, relay: typeof p.Relay === "string" && p.Relay ? p.Relay : null },
					};
				});
				resolve(peers);
			} catch { resolve(undefined); }
		});
	}).then((peers) => {
		connectionCache = { until: Date.now() + 5000, peers };
		return peers;
	}).finally(() => { connectionQuery = undefined; });
	return connectionQuery;
}

async function connectionStatus(req: IncomingMessage) {
	const ip = clientAddress(req).replace(/^::ffff:/i, "");
	if ((ip === "::1" || ip.startsWith("127.")) && !header(req, "x-forwarded-for")) {
		return { termHeartbeat: true, client: { via: "local" }, peer: null, at: Date.now() };
	}
	const peers = await connectionPeers();
	const found = peers?.find((p) => p.ips.includes(ip));
	const tailnetIp = isIPv4(ip) && ip.split(".")[0] === "100" && Number(ip.split(".")[1]) >= 64 && Number(ip.split(".")[1]) <= 127;
	const via = found ? "tailscale" : peers === undefined && tailnetIp ? "tailscale" : "other";
	return { termHeartbeat: true, client: { via }, peer: found?.peer ?? null, at: Date.now() };
}

async function reapMosh(): Promise<void> {
	try {
		await closeMoshSessionsWhere((owner) => /^[a-f0-9]{64}$/.test(owner) && !sessionLive(owner));
	} catch {
		console.error("[mosh] Unable to close sessions for revoked or expired sign-ins");
	}
}

export function startServer(store: Store, steward: Steward, watcher: Watcher, options: { onPortChange?: () => void } = {}): () => Promise<void> {
	void reapMosh();
	const moshReaper = setInterval(() => void reapMosh(), 10 * 60_000).unref();
	const clients = new Set<ServerResponse>();
	store.onChange((what) => {
		for (const c of clients) c.write(`data: ${JSON.stringify({ what })}\n\n`);
	});
	const offChatChange = onChatChange((pid) => {
		for (const c of clients) c.write(`data: ${JSON.stringify({ what: "chat", project: pid })}\n\n`);
	});
	const offChatAppend = onChatAppend((pid, entry) => {
		if (entry.role !== "bot") return;
		const tokens = takeAway(pid);
		const project = store.project(pid);
		if (!project) return;
		for (const token of tokens) void pushAll(chatReplyPush(project, entry), token).catch(() => {});
	});

	/** 用名稱找專案(不分大小寫;名稱的一部分只對到一個也算) */
	const projectByName = (name: string): { p?: Project; hints: string[] } => {
		const all = store.projects().filter((x) => x.kind === "project" && x.status === "active");
		const n = name.trim().toLowerCase();
		const exact = store.project(name) ?? all.find((x) => x.name.toLowerCase() === n);
		if (exact) return { p: exact, hints: [] };
		const part = all.filter((x) => x.name.toLowerCase().includes(n) || n.includes(x.name.toLowerCase()));
		return part.length === 1 ? { p: part[0], hints: [] } : { hints: (part.length ? part : all).map((x) => x.name).slice(0, 20) };
	};
	const PRIVATE_NOTE = (p: { name?: string; private?: boolean }) => tr("「{name}」是隱私專案,內容不對其他專案開放。請到那個專案的資料夾裡問。", { name: p.name ?? tr("隱私路徑") });
	/**
	 * 派工:卡片寫好之後專案又有新進度(舊卡)→ 先在 pi durable 的專案長期對話請管家依最新狀態改寫(revise_card),
	 * 再派工並開始監看。卡片上的 refreshing 標記讓管家重啟後可以接著做。
	 */
	const startDispatch = async (cardId: string, previous?: { column: string; note?: string; paneId?: string }) => {
		let card = store.card(cardId);
		if (!card) return;
		const p = store.project(card.projectId);
		const since = card.revisedAt ?? card.createdAt;
		const stale = !!p?.state?.updatedAt && p.state.updatedAt > since;
		if (p && (stale || card.refreshing)) {
			store.updateCard(card.id, { column: "approved", refreshing: true, note: tr("管家正在依最新進度更新卡片…") });
			const r = await steward.refreshCard(p, store.card(card.id)!).catch(() => "unchanged" as const);
			store.updateCard(card.id, { refreshing: false });
			if (r === "withdrawn") return; // 退回提案(revise_card 已寫好原因)
			if (r === "unchanged") store.updateCard(card.id, { revisedAt: new Date().toISOString(), note: previous ? tr("重新派工中…") : tr("派工中…") });
			card = store.card(card.id)!;
			if (card.column !== "approved") return;
		}
		await dispatchCard(store, watcher, card, previous as never)
			.then((c) => (c.column === "running" && c.paneId ? steward.watchCard(c.id, c.paneId, c.terminalId) : undefined))
			.catch((e) => store.updateCard(cardId, { column: "blocked", note: tr("派工失敗:{error}", { error: e }) }));
	};
	// 管家重啟:還在「派工前更新」的卡接著做
	setTimeout(() => {
		for (const c of store.cards()) if (c.refreshing && c.column === "approved") void startDispatch(c.id);
	}, 15_000);
	const projectFrom = (q: URLSearchParams | Record<string, string | undefined>, opts: { remember?: boolean } = {}): Project | undefined => {
		const get = (k: string) => (q instanceof URLSearchParams ? (q.get(k) ?? undefined) : q[k]);
		const id = get("project");
		if (id) return store.project(id) ?? store.projects().find((p) => p.name === id);
		const cwd = get("cwd");
		if (cwd) return resolveProject(store, cwd, opts);
		return undefined;
	};

	// herdr 目前停在哪個專案(側欄跟著切換用;多個瀏覽器同時輪詢,快取 1.5 秒)。
	// herdr 0.9 起每個畫面(電腦上的 herdr、每個網頁終端機)用自己的介面換 space 時各看各的,herdr 只回報「最近有操作的那個畫面」停在哪:
	// 網頁終端機帶 space(從自己的視窗標題讀到的)就回那個 space 的狀態,電腦上換 space 不會把它拉走;沒帶就照舊。
	// 注意:用指令跳轉(workspace/tab/agent focus)是全場的,其他畫面下次打字就會跟過去、字也打到那裡(herdr 0.9.5 實測)
	const currentCache = new Map<string, { at: number; value: unknown }>();
	const terminalCurrent = (space?: string) => {
		const hit = currentCache.get(space ?? "");
		if (hit && Date.now() - hit.at < 1500) return hit.value;
		const all = listWorkspaces();
		const focusedWs = all.find((w) => w.focused);
		const ws = space ? (all.find((w) => w.label === space && w.focused) ?? all.find((w) => w.label === space) ?? focusedWs) : focusedWs;
		let value: { project: string | null; via?: string; space?: string; pane?: string; agent?: string; branch?: unknown } = { project: null };
		if (ws) {
			const panes = listPanes() ?? [];
			const inWs = panes.filter((x) => x.workspace_id === ws.workspace_id);
			// 焦點窗格只有「最近有操作的畫面」看的那個 space 才有;別的 space 用它目前分頁裡的 agent(沒有就第一個窗格)
			const pane = inWs.find((x) => x.focused) ?? inWs.filter((x) => x.tab_id === ws.active_tab_id).sort((a, b) => Number(!!b.agent) - Number(!!a.agent))[0];
			const cwd = pane?.foreground_cwd || pane?.cwd;
			const byPane = cwd ? ownerOf(store, cwd) : undefined;
			const bySpace = projectOfSpace(store, ws.workspace_id);
			const p = byPane ?? bySpace;
			// 焦點窗格是不是支線(網頁顯示「開支線」/「帶回主線」用)
			const b = pane ? store.branchOfPane(pane) : undefined;
			value = {
				project: p?.id ?? null,
				via: byPane ? "pane" : bySpace ? "space" : undefined,
				space: ws.label,
				pane: pane?.pane_id,
				agent: pane?.agent,
				branch: b
					? { id: b.id, label: b.label, mainLabel: b.mainLabel, mainAlive: mainAlive(b, panes), handoff: b.handoff?.status, worktree: b.worktree && !b.worktree.removed ? { path: b.worktree.path, gitBranch: b.worktree.gitBranch } : undefined }
					: undefined,
			};
		}
		currentCache.set(space ?? "", { at: Date.now(), value });
		return value;
	};

	// ---------- 聊天室的三個建議問題(路由「建議問題」指定的模型產生) ----------
	const suggesting = new Set<string>();
	const SUGGEST_SYS = () => "你幫使用者想「接下來可以問專案管家的問題」。根據專案狀態和最近的問答,產生 3 個簡短、具體、彼此不同的問題," + (isEn() ? "必須用英文,每題 15 個英文字以內" : "必須用繁體中文(台灣用字,不可以出現任何簡體字),每題 30 字以內") + "。有最近問答時,順著那個方向往下問(追問細節、下一步、風險);沒有時依專案的下一步和卡住的地方。不要問管家做不到的事(它只能回答,不能改檔或派工)。只輸出 JSON 陣列,例如 [\"…\",\"…\",\"…\"],不要其他文字。";
	const makeSuggestions = async (p: Project) => {
		if (suggesting.has(p.id)) return getSuggestions(p.id);
		suggesting.add(p.id);
		try {
			const st = (p.state ?? {}) as { goal?: string; progress?: string; nextSteps?: string[]; blockers?: string[] };
			const recent = recentChat(p.id, 6).map((e) => `${e.role === "me" ? "使用者" : "管家"}:${e.text.slice(0, 400)}`).join("\n");
			const ask = () => steward.oneShot(SUGGEST_SYS(), `專案:${p.name}\n目標:${st.goal || "(未記錄)"}\n進度:${st.progress || "(未記錄)"}\n下一步:${(st.nextSteps ?? []).join(";") || "(無)"}\n卡住:${(st.blockers ?? []).join(";") || "(無)"}\n\n最近問答:\n${recent || "(還沒有)"}`, "suggest", { private: p.private });
			// 有些模型偶爾混簡體字:看到常見簡體字就重問一次
			const SIMPLIFIED = /[这们为么备条认续时间会没还进开关应该从说过对现发问题项单证据读写样钟头无产业东车门见长难风险]/;
			let out = await ask();
			if (SIMPLIFIED.test(out)) out = await ask();
			let items: string[] = [];
			try { items = JSON.parse(out.match(/\[[\s\S]*\]/)?.[0] ?? "[]"); } catch { items = out.split("\n"); }
			items = [...new Set(items.filter((x) => typeof x === "string").map((x) => x.replace(/^\s*(\d+[.、)]|[-*•])\s*/, "").replace(/^["「]|["」]$/g, "").trim()).filter((x) => x && x.length <= 80))].slice(0, 3);
			return items.length ? putSuggestions(p.id, items) : getSuggestions(p.id);
		} finally {
			suggesting.delete(p.id);
		}
	};

	/** 檢查接口清單:id 不重複、格式正確;內建服務的 id 要等於服務名稱 */
	const checkProviders = (list: ProviderConfig[]): string | null => {
		const seen = new Set<string>();
		for (const p of list) {
			if (!p.id || !/^[a-z0-9][a-z0-9_-]{0,30}$/.test(p.id)) return tr("接口代號「{id}」只能用小寫英文、數字、- 和 _", { id: p.id });
			if (seen.has(p.id)) return tr("接口代號「{id}」重複了", { id: p.id });
			seen.add(p.id);
			if (p.type === "builtin") {
				if (!p.builtin || !(BUILTINS as readonly string[]).includes(p.builtin)) return tr("「{name}」不是支援的服務", { name: p.name });
				if (p.id !== p.builtin) return tr("「{name}」的代號必須是 {id}", { name: p.name, id: p.builtin });
			} else if (p.type === "openai-compatible") {
				if (!/^https?:\/\//.test(p.baseUrl ?? "")) return tr("「{name}」的網址要以 http:// 或 https:// 開頭", { name: p.name });
			} else if (p.type === "agent-cli") {
				if (!isCliKind(p.cli)) return tr("「{name}」不是支援的 agent CLI", { name: p.name });
			} else if (p.type !== "pi-models") return tr("不支援的接口類型 {type}", { type: p.type });
		}
		return null;
	};

	/** /api/code/<專案>/worktrees… (sub 是 worktrees 後面那段,可能是空字串) */
	const worktreeRoute = async (p: Project, sub: string, req: IncomingMessage, res: ServerResponse) => {
		const deps = () => ({ panes: listPanes() ?? [] });
		const b = req.method === "POST" ? await body(req).catch(() => ({})) : {};
		if (req.method === "GET" && sub === "") return send(res, 200, await listWorktrees(store, p, deps()));
		if (req.method === "GET" && sub === "tree") return send(res, 200, await worktreeTree(store, p, deps()));
		if (req.method === "POST" && sub === "ignore") return send(res, 200, await ignoreWorktrees(store, p, deps()));
		if (req.method === "POST" && sub === "untrack") return send(res, 200, await untrackGitlinks(store, p, deps()));
		const m = sub.match(/^([0-9a-f]{10})\/(merge|remove|chat)$/);
		if (!m) return send(res, 404, { error: "not found" });
		const [, id, op] = m;
		if (op === "merge" && req.method === "GET") return send(res, 200, await mergePreview(store, p, id, deps()));
		if (op === "merge" && req.method === "POST") return send(res, 200, await mergeWorktree(store, p, id, deps()));
		if (op === "remove" && req.method === "POST") {
			const c = (b as { confirm?: Record<string, unknown> }).confirm ?? {};
			const dirty = c.dirty === "discard" || c.dirty === "commit" ? c.dirty : !!c.dirty;
			return send(res, 200, await removeWorktreeItem(store, p, id, { dirty, locked: !!c.locked, alive: !!c.alive }, deps()));
		}
		if (op === "chat" && req.method === "POST") {
			const { item } = await findWorktree(store, p, id, deps());
			if (item.source === "main") return send(res, 400, { error: tr("這是主資料夾,直接用終端機頁就好") });
			if (!item.exists) return send(res, 400, { error: tr("這個 worktree 的資料夾已經不在了,沒辦法在裡面開 agent") });
			const plan = chatPlan(item, String((b as { agent?: string }).agent ?? "") || "claude");
			if (plan.kind === "focus") {
				const r = herdrCli(["agent", "focus", plan.paneId!]);
				if (r?.error) return send(res, 400, { error: tr("跳不過去:{error}", { error: String(r.error.message ?? tr("herdr 拒絕切換")) }) });
				return send(res, 200, { kind: "focus", paneId: plan.paneId });
			}
			const { space } = ensureSpace(store, p);
			const label = tr("分支:{name}", { name: item.branch ?? basename(item.path) }).slice(0, 48);
			const created = herdrCli(["tab", "create", "--workspace", space.workspace_id, "--cwd", plan.cwd, "--label", label]);
			const pane = created?.result?.root_pane as { pane_id?: string; tab_id?: string } | undefined;
			if (!pane?.pane_id) return send(res, 500, { error: tr("開 tab 失敗:{error}", { error: JSON.stringify(created?.error ?? created).slice(0, 200) }) });
			const started = herdrCli(["agent", "start", `wt-${Date.now().toString(36)}`, "--kind", plan.agent, "--pane", pane.pane_id, "--timeout", "60000", ...(plan.args?.length ? ["--", ...plan.args] : [])], 70_000);
			// 停在確認畫面(例如要不要用專案的 MCP 伺服器、要不要信任這個資料夾):tab 留著,請使用者去確認
			const waitingUser = started?.error?.code === "agent_not_ready" && /blocked/i.test(String(started.error.message ?? ""));
			if (started?.error && !waitingUser) {
				herdrCli(["tab", "close", pane.tab_id!]);
				return send(res, 500, { error: tr("啟動 {agent} 失敗:{error}", { agent: plan.agent, error: String(started.error.message ?? "").slice(0, 300) }) });
			}
			herdrCli(["agent", "focus", pane.pane_id]);
			return send(res, 200, { kind: plan.kind, paneId: pane.pane_id, agent: plan.agent, label, note: waitingUser ? tr("{agent} 啟動時停在確認畫面,請到「{label}」那個 tab 確認", { agent: plan.agent, label }) : undefined });
		}
		return send(res, 404, { error: "not found" });
	};

	const codeRoute = async (p: Project, sub: string, req: IncomingMessage, res: ServerResponse, url: URL) => {
		const q = (k: string) => url.searchParams.get(k) ?? "";
		try {
			// ---------- 分支(worktree)總覽 ----------
			if (sub === "worktrees" || sub.startsWith("worktrees/")) return await worktreeRoute(p, sub.slice(10), req, res);
			// 看/改 worktree 裡的檔案:?wt=<id> 讓這次請求的專案資料夾換成 worktree 裡對應的位置(id 由伺服器對照 git worktree list,不收路徑)
			const wt = q("wt");
			const repo = q("repo");
			if (repo && wt) return send(res, 400, { error: tr("worktree 裡不能切換 repo") });
			if (wt) {
				const item = await worktreeView(p, wt);
				if (!item.exists) return send(res, 404, { error: tr("這個 worktree 的資料夾已經不在了") });
				if (sub.startsWith("office/") || sub.startsWith("nb/")) return send(res, 400, { error: tr("worktree 裡的檔案先不支援 Office 編輯與 Notebook 執行,請到主資料夾或讓 agent 處理") });
				if (sub === "session") return send(res, 200, {}); // 版面記錄只存主資料夾的
				p = { ...p, root: existsSync(item.cwd) ? item.cwd : item.path };
			}
			// ---------- LaTeX 編譯 ----------
			const off = (id: "latex" | "notebook" | "office", name: string) => send(res, 403, { error: tr("「{name}」外掛沒有開啟(設定 → 外掛)", { name }) });
			if (sub === "latex" && !pluginEnabled("latex")) return off("latex", tr("LaTeX 編譯"));
			if (sub.startsWith("nb/") && !pluginEnabled("notebook")) return off("notebook", tr("Notebook 執行"));
			if (sub.startsWith("office/") && !pluginEnabled("office")) return off("office", tr("Office 編輯"));
			if (req.method === "POST" && sub === "latex") return send(res, 200, await buildLatex(p, String((await body(req)).path ?? "")));
			// ---------- Office:專用連結、編輯狀態、歷史版本 ----------
			if (sub.startsWith("office/")) {
				const op = sub.slice(7);
				const ob = req.method === "GET" ? {} : await body(req).catch(() => ({}));
				const rel = req.method === "GET" ? q("path") : String(ob.path ?? "");
				if (!/\.(docx|doc|xlsx|xlsm|xls|pptx|ppt)$/i.test(rel)) return send(res, 400, { error: tr("不是 Office 檔") });
				inProject(p, rel); // 路徑檢查(不能跑出專案)
				if (op === "link" && req.method === "POST") return send(res, 200, { token: officeLink(p, rel) });
				if (op === "info" && req.method === "GET") return send(res, 200, { ...officeEditing(p, rel), versions: officeVersions(p, rel) });
				if (op === "version" && req.method === "GET") {
					const f = officeVersionFile(p, rel, q("id"));
					res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
					return res.end(readFileSync(f));
				}
				if (op === "restore" && req.method === "POST") {
					officeRestore(p, rel, String(ob.id ?? ""));
					return send(res, 200, { ok: true });
				}
				return send(res, 404, { error: "not found" });
			}
			if (req.method === "GET" && sub === "find") return send(res, 200, { files: findFiles(p, q("q")) });
			if (req.method === "GET" && sub === "tree") return send(res, 200, { entries: await listDir(p, q("dir"), q("hidden") === "1"), repo: await isRepo(p) });
			if (req.method === "GET" && sub === "file") return send(res, 200, readFile(p, q("path"), { more: Number(q("more")) || 0 }));
			if (req.method === "GET" && sub.startsWith("view/")) {
				let rel: string;
				try { rel = sub.slice(5).split("/").map(decodeURIComponent).join("/"); }
				catch { return send(res, 400, { error: "bad request" }); }
				const { buf, type } = viewFile(p, rel);
				res.writeHead(200, {
					"content-type": type,
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
					"content-security-policy": "sandbox allow-same-origin; default-src 'none'; script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; connect-src 'none'; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: https:; font-src 'self' data: https:; media-src 'self' https:",
				});
				return res.end(buf);
			}
			if (req.method === "GET" && sub === "raw") {
				const { buf, type } = rawFile(p, q("path"));
				// SVG 可能夾帶指令碼:沙箱化;PDF 不能加 sandbox(瀏覽器的 PDF 檢視器會被擋)
				res.writeHead(200, { "content-type": type, "cache-control": "no-store", ...(type === "image/svg+xml" ? { "content-security-policy": "sandbox" } : {}) });
				return res.end(buf);
			}
			if (req.method === "PUT" && sub === "file") {
				const b = await body(req);
				return send(res, 200, writeFile(p, String(b.path ?? ""), String(b.content ?? ""), b.baseHash, !!b.force));
			}
			if (req.method === "POST" && sub === "fs") {
				const b = await body(req);
				return send(res, 200, await fsOp(p, String(b.op ?? ""), String(b.path ?? ""), b.to ? String(b.to) : undefined));
			}
			if (req.method === "POST" && sub === "stamps") {
				const b = await body(req);
				return send(res, 200, fileStamps(p, Array.isArray(b.paths) ? b.paths.map(String) : []));
			}
			// 上傳:請求本文就是檔案內容(串流寫入,不經 JSON)
			if (req.method === "PUT" && sub === "upload") return send(res, 200, await uploadFile(p, q("path"), req, q("overwrite") === "1", Number(req.headers["content-length"]) || 0));
			if (req.method === "PUT" && sub === "pdf") return send(res, 200, await writePdf(p, q("path"), req, q("baseHash") || undefined, q("force") === "1", Number(req.headers["content-length"]) || 0));
			if (req.method === "GET" && sub === "pdf-ink") return send(res, 200, await pdfInkStamps(p, q("path")));
			if (req.method === "POST" && sub === "pdf-ink") {
				const limit = 8 * 1024 * 1024;
				const tooLarge = () => new CodeError(413, tr("檔案太大(上限 {mb} MB)", { mb: 8 }));
				const declaredTooLarge = Number(req.headers["content-length"]) > limit;
				const chunks: Buffer[] = [];
				let size = 0;
				// 太大的本文照樣讀完但不留，客戶端才收得到 413
				for await (const chunk of req) {
					size += chunk.length;
					if (!declaredTooLarge && size <= limit) chunks.push(chunk);
				}
				if (declaredTooLarge || size > limit) throw tooLarge();
				let input;
				try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
				catch { return send(res, 400, { error: "bad request" }); }
				if (!input || !Array.isArray(input.items)) return send(res, 400, { error: "bad request" });
				return send(res, 200, await vectorizePdfInk(p, q("path"), q("baseHash"), input.items));
			}
			// ---------- Notebook 執行(Jupyter kernel) ----------
			if (sub.startsWith("nb/")) {
				const op = sub.slice(3);
				if (req.method === "GET" && op === "events") return subscribeKernel(p, q("path"), res);
				if (req.method === "GET" && op === "pythons") return send(res, 200, { envs: await pythonEnvs(p, q("path"), { refresh: q("refresh") === "1" }), kernel: kernelInfo(p, q("path")) });
				if (req.method === "POST") {
					const b = await body(req);
					// 手動環境路徑不是 notebook 路徑;仍在原本的登入與外掛 guard 內。
					if (op === "add-python" || op === "remove-python") {
						if (typeof b.path !== "string" || !isAbsolute(b.path)) return send(res, 400, { error: tr("請提供 Python 的絕對路徑") });
						const python = b.path;
						let pythons = settings().plugins.notebook.pythons;
						if (op === "add-python") {
							if (!/^python(\d+(\.\d+)*)?(\.exe)?$/i.test(basename(python))) return send(res, 400, { error: tr("檔名必須是 Python 直譯器（例如 python3 或 python.exe）") });
							let file = false;
							try { file = statSync(python).isFile(); } catch { /* 不存在或無法讀取 */ }
							if (!file) return send(res, 400, { error: tr("找不到這個 Python 檔案") });
							const result = await checkPython(python);
							if (!result.version) return send(res, 400, { error: result.why ?? tr("無法確認 Python 版本") });
							// 檢查期間可能有另一個新增請求完成,存檔前重讀清單。
							pythons = [...new Set([...settings().plugins.notebook.pythons, python])];
						} else pythons = pythons.filter((path) => path !== python);
						try { updateSettings({ plugins: { notebook: { pythons } } }); }
						catch (e) { return send(res, 400, { error: (e as Error).message }); }
						return send(res, 200, { envs: await pythonEnvs(p, q("path") || ""), ...(op === "add-python" ? { id: pyId(python) } : {}) });
					}
					const rel = String(b.path ?? "");
					if (!/\.ipynb$/i.test(rel)) return send(res, 400, { error: tr("只能執行 .ipynb") });
					// 只從伺服器偵測結果取完整環境,不接受客戶端的 bridge/specDir 或任意路徑。
					const pick = async () => (await pythonEnvs(p, rel)).find((e) => b.id !== undefined ? e.id === b.id : e.python === String(b.python ?? ""));
					if (op === "install") {
						const env = await pick();
						if (!env) return send(res, 400, { error: tr("找不到這個 Python 環境") });
						try {
							const python = await installKernel(env.python, env.kind === "kernelspec" || !!env.own);
							return send(res, 200, { id: env.kind === "kernelspec" ? env.id : pyId(python), python });
						}
						catch (e) { return send(res, 500, { error: tr("安裝失敗:{error}", { error: (e as Error).message }) }); }
					}
					if (op === "start") {
						const env = await pick();
						if (!env) return send(res, 400, { error: tr("找不到這個 Python 環境") });
						if (!env.ready) return send(res, 400, { error: env.why ?? tr("這個核心環境還不能使用") });
						return send(res, 200, startKernel(p, rel, env));
					}
					if (op === "exec") return sendKernel(p, rel, { op: "execute", id: String(b.id ?? ""), code: String(b.code ?? "") }) ? send(res, 200, { ok: true }) : send(res, 409, { error: tr("kernel 沒有在跑") });
					if (op === "interrupt" || op === "restart") return sendKernel(p, rel, { op }) ? send(res, 200, { ok: true }) : send(res, 409, { error: tr("kernel 沒有在跑") });
					if (op === "stop") { stopKernelFor(p, rel); return send(res, 200, { ok: true }); }
				}
				return send(res, 404, { error: "not found" });
			}
			if (req.method === "GET" && sub === "session") return send(res, 200, getSession(p.id) ?? {});
			if (req.method === "PUT" && sub === "session") {
				const b = await body(req);
				return send(res, 200, putSession(p.id, b.layout));
			}
			if (req.method === "GET" && sub === "git/status") return send(res, 200, await statusIn(p, repo));
			if (req.method === "GET" && sub === "git/diff") return send(res, 200, await diffIn(p, repo, q("path"), (q("which") || "unstaged") as never, q("commit") || undefined));
			if (req.method === "POST" && sub === "git/commitmsg") {
				const diff = String(await gitActionIn(p, repo, "diffText", {}));
				if (!diff.trim()) return send(res, 400, { error: tr("沒有變更") });
				const log = ((await gitActionIn(p, repo, "log", {})) as { subject: string }[]).slice(0, 8).map((c) => `- ${c.subject}`).join("\n");
				let msg: string;
				try {
					// 隱私專案的 diff 只送隱私路由的模型;沒設定就回清楚的錯誤
					msg = await steward.oneShot("你是 git 提交訊息產生器。根據 diff 寫一則提交訊息:第一行 50 字以內的摘要,必要時空一行後用條列補充重點。只輸出提交訊息本身,不要加說明、不要用 markdown 程式碼框。語言跟著專案既有的提交習慣;看不出來就用繁體中文。", `專案:${p.name}\n最近的提交:\n${log}\n\n變更:\n${diff}`, "commitmsg", { private: p.private });
				} catch (e) {
					if (e instanceof NoModelError) return send(res, 400, { error: e.message });
					throw e;
				}
				return send(res, 200, { message: msg.replace(/^```\w*\n?|```$/g, "").trim() });
			}
			const ga = sub.match(/^git\/(\w+)$/);
			if (req.method === "POST" && ga) {
				const b = await body(req);
				const out = await gitActionIn(p, repo, ga[1], b);
				if (ga[1] === "commit") {
					// 提交後讓管家記一筆(用本地模型整理,不等它)
					const headHash = ((await gitActionIn(p, repo, "log", {})) as { hash: string }[])[0]?.hash ?? "";
					const head = (await gitActionIn(p, repo, "show", { commit: headHash })) as { hash: string; body?: string; files: { code: string; path: string }[] };
					void steward
						.send(p, `【回報】agent=使用者(網頁) 來源=git 提交${repo ? ` repo=${repo}` : ""}\n提交 ${head.hash.slice(0, 7)}:${head.body ?? ""}\n改了 ${head.files.length} 個檔案:\n${head.files.slice(0, 40).map((f) => `${f.code} ${f.path}`).join("\n")}`, { role: "digest" })
						.catch(() => undefined);
				}
				return send(res, 200, { ok: true, out });
			}
			return send(res, 404, { error: "not found" });
		} catch (e) {
			const err = e as CodeError & { disk?: unknown; exists?: boolean; outside?: string[] };
			if (err instanceof CodeError) return send(res, err.status, { error: err.message, ...(err.disk ? { disk: err.disk } : {}), ...(err.exists ? { exists: true } : {}), ...(err.outside ? { outside: err.outside } : {}) });
			if (e instanceof WorktreesError) return send(res, e.status, { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.detail ? { detail: e.detail } : {}) });
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return send(res, 404, { error: tr("檔案不存在") });
			throw e;
		}
	};

	const pairing = new PairingCodes();

	const lanIps = () => Object.values(networkInterfaces()).flat().filter((n) => n && n.family === "IPv4" && !n.internal && !n.address.startsWith("100.")).map((n) => n!.address);
	const hostname = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, "");
	/** Host 與 Origin 的允許清單;WebAuthn 端點也用它確認請求確實來自同源。 */
	const allowedTargets = () => {
		const s = settings();
		const originHosts = new Set(["127.0.0.1", "localhost", ...s.server.hosts.map(hostname), ...(s.access.lan.enabled ? lanIps() : [])]);
		const hosts = new Set(["::1", ...originHosts]);
		const origins = new Set<string>();
		for (const host of originHosts) {
			try { origins.add(new URL(`http://${host.includes(":") ? `[${host}]` : host}:${PORT}`).origin); } catch { /* 忽略無效的監聽位址 */ }
		}
		try {
			const url = new URL(publicUrl());
			hosts.add(hostname(url.hostname));
			origins.add(url.origin);
		} catch { /* 沒有有效的對外網址 */ }
		return { hosts, origins };
	};
	const originAllowed = (origin: string | undefined): boolean => origin !== undefined && allowedTargets().origins.has(origin);
	const requestError = (req: IncomingMessage, websocket = false): { status: 403 | 421; error: string } | undefined => {
		const { hosts, origins } = allowedTargets();
		const host = header(req, "host") ?? "";
		try {
			if (!host || /[\s/\\?#@]/.test(host) || !hosts.has(hostname(new URL(`http://${host}`).hostname))) return { status: 421, error: tr("不允許這個主機名稱") };
		} catch { return { status: 421, error: tr("不允許這個主機名稱") }; }
		const origin = header(req, "origin");
		if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method ?? "") || (websocket && origin !== undefined)) {
			if (origin !== undefined) {
				if (!origins.has(origin)) return { status: 403, error: tr("不允許跨站請求") };
			} else {
				// 沒有 Origin:瀏覽器跨站送出時一定會帶 Origin,所以這裡是原生 App 或 CLI;只擋標明跨站的請求,登入與解鎖照常檢查
				const site = header(req, "sec-fetch-site");
				if (site && site !== "same-origin" && site !== "none" && !hasLocalToken(req) && !hasDesktopToken(req)) return { status: 403, error: tr("不允許跨站請求") };
			}
		}
	};

	/** 從 Host 取網域名稱當 WebAuthn 的 rpId(requestError 已擋掉不認得的主機)。 */
	const hostRpId = (req: IncomingMessage): string | undefined => {
		try { return hostname(new URL(`http://${header(req, "host") ?? ""}`).hostname); } catch { return; }
	};
	/** passkey 端點需要的 rpId 與 origin;主機名是 IP 時瀏覽器不能用 WebAuthn。 */
	const webauthnContext = (req: IncomingMessage): { rpId: string; origin: string } | { status: number; error: string } => {
		const rpId = hostRpId(req);
		if (!rpId) return { status: 421, error: tr("不允許這個主機名稱") };
		if (hostIsIp(rpId)) return { status: 400, error: tr("這個網址不能用 Touch ID,請改用 localhost 或 Tailscale 網址") };
		const origin = header(req, "origin");
		if (!origin || !originAllowed(origin)) return { status: 403, error: tr("不允許跨站請求") };
		return { rpId, origin };
	};
	/** /api/auth/ 下需要「已登入且已解鎖」的端點用這個;不合格時已自行回覆。 */
	const requireUnlocked = async (req: IncomingMessage, res: ServerResponse) => {
		const a = await authorize(req);
		if (!a.ok) {
			send(res, a.status, { error: a.reason, login: a.login });
			return;
		}
		if (!a.unlocked) {
			send(res, 401, { error: tr("已鎖定,請解鎖"), locked: true });
			return;
		}
		return a;
	};

	const handler = async (req: IncomingMessage, res: ServerResponse) => {
		// 解析不了的網址(例如掃描工具送的 //host%2f..)直接回 400,不讓整個服務當掉
		let url: URL;
		try {
			url = new URL(req.url ?? "/", "http://x");
		} catch {
			return send(res, 400, { error: "bad request" });
		}
		const path = url.pathname;
		try {
			// ---------- 用 Office 編輯(WebDAV):Office 拿不到瀏覽器登入,只靠專用連結 ----------
			if (path.startsWith("/dav/")) {
				if (!pluginEnabled("office")) { res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }); res.end(tr("Office 編輯外掛沒有開啟")); return; }
				if (await handleDav(req, res, store)) return;
			}
			const invalid = requestError(req);
			if (invalid) return send(res, invalid.status, { error: invalid.error });
			// ---------- 登入 ----------
			if (path.startsWith("/api/auth/")) {
				if (req.method === "GET" && path === "/api/auth/status") {
					const a = await authorize(req);
					const rpId = hostRpId(req);
					const webauthnOk = !!rpId && !hostIsIp(rpId);
					return send(res, 200, { authed: a.ok, unlocked: a.ok && a.unlocked, how: a.ok ? a.how : undefined, user: a.ok ? a.user : undefined, hasPassword: hasPassword(), local: isPureLocal(req), reason: a.ok ? undefined : a.reason, hasPasskey: webauthnOk && hasCredentialFor(rpId!), webauthn: webauthnOk, needsLocalProof: !a.ok && !hasPassword() && isPureLocal(req) });
				}
				if (req.method === "POST" && path === "/api/auth/ticket") {
					const r = issueLocalTicket(req);
					return r.ok ? send(res, 200, { ticket: r.ticket }) : send(res, r.status, { error: r.error });
				}
				if (req.method === "POST" && path === "/api/auth/ticket/redeem") {
					const b = await body(req);
					const r = redeemLocalTicket(req, { ticket: String(b?.ticket ?? ""), setupCode: String(b?.setupCode ?? "") });
					if (!r.ok) return send(res, r.status, { error: r.error });
					res.writeHead(200, { "content-type": "application/json; charset=utf-8", "set-cookie": r.cookie, "cache-control": "no-store" });
					return res.end(JSON.stringify({ ok: true }));
				}
				if (req.method === "POST" && path === "/api/auth/login") {
					const r = login(req, String((await body(req)).password ?? ""));
					if (!r.ok) return send(res, r.status, { error: r.error });
					res.writeHead(200, { "content-type": "application/json; charset=utf-8", "set-cookie": r.cookie, "cache-control": "no-store" });
					return res.end(JSON.stringify({ ok: true }));
				}
				if (req.method === "POST" && path === "/api/auth/logout") {
					res.writeHead(200, { "content-type": "application/json; charset=utf-8", "set-cookie": logout(req), "cache-control": "no-store" });
					void reapMosh();
					return res.end(JSON.stringify({ ok: true }));
				}
				if (req.method === "POST" && (path === "/api/auth/unlock" || path === "/api/auth/lock")) {
					const r = path === "/api/auth/unlock" ? unlock(req, String((await body(req)).password ?? "")) : lock(req);
					return r.ok ? send(res, 200, { ok: true }) : send(res, r.status, { error: r.error, login: r.login });
				}
				if (req.method === "POST" && path === "/api/auth/pair") {
					if (!hasLocalToken(req) && !(await requireUnlocked(req, res))) return;
					const s = settings();
					const urls = {
						...(s.access.tailscale.enabled && s.server.publicUrl ? { tailscale: s.server.publicUrl } : {}),
						...(s.access.lan.enabled ? { lan: lanIps().map((ip) => `http://${ip}:${PORT}/`) } : {}),
					};
					const targets = [...(urls.tailscale ? [urls.tailscale] : []), ...(urls.lan ?? [])];
					if (!targets.length) return send(res, 409, { error: tr("請先開啟 Tailscale 或區網存取,再新增手機或平板"), needs: "remote-access" });
					const p = pairing.generate();
					const query = new URLSearchParams({ c: p.code });
					for (const target of targets) query.append("u", target);
					console.log(`[pair] ${p.code.slice(0, 2)} created`);
					return send(res, 200, { ...p, urls, link: `agentsteward://pair?${query}` });
				}
				if (req.method === "GET" && path === "/api/auth/pair/status") {
					if (!hasLocalToken(req) && !(await requireUnlocked(req, res))) return;
					return send(res, 200, pairing.status());
				}
				if (req.method === "POST" && path === "/api/auth/pair/redeem") {
					const denied = authAllowed(req);
					if (denied) return send(res, denied.status, { error: denied.error });
					const b = await body(req);
					const code = String(b?.code ?? "");
					const device = [...String(b?.device ?? "").trim()].slice(0, 40).join("") || tr("裝置");
					const prefix = normalizePairingCode(code).replace(/[^0-9A-Z]/g, "").slice(0, 2);
					if (!pairing.redeem(code, device)) {
						recordAuthFailure(req);
						console.log(`[pair] ${prefix} failed`);
						return send(res, 401, { error: tr("配對碼不正確或已失效,請重新產生配對碼") });
					}
					const r = issueSession(req, "pairing", device);
					console.log(`[pair] ${prefix} paired`);
					res.writeHead(200, { "content-type": "application/json; charset=utf-8", "set-cookie": r.cookie, "cache-control": "no-store" });
					return res.end(JSON.stringify({ ok: true }));
				}
				if (req.method === "POST" && path === "/api/auth/device/register") {
					if (!(await requireUnlocked(req, res))) return;
					const b = await body(req);
					const name = String(b?.name ?? "").trim().slice(0, 40) || tr("裝置");
					const r = addDeviceKey(b?.publicKey, name);
					return r.ok ? send(res, 200, { id: r.id }) : send(res, 400, { error: r.error });
				}
				if (req.method === "POST" && path === "/api/auth/device/challenge") {
					const b = await body(req);
					if (!hasDeviceKey(b?.id)) return send(res, 404, { error: tr("找不到這把裝置金鑰") });
					const a = await authorize(req);
					return send(res, 200, { challenge: newChallenge("device", a.ok ? a.session : undefined) });
				}
				if (req.method === "POST" && path === "/api/auth/device/login") {
					const denied = authAllowed(req);
					if (denied) return send(res, denied.status, { error: denied.error });
					const b = await body(req);
					const a = await authorize(req);
					const currentSession = a.ok ? a.session : undefined;
					const r = verifyDeviceLogin(b ?? {}, currentSession);
					if (!r.ok) {
						recordAuthFailure(req);
						return send(res, 401, { error: r.error });
					}
					if (currentSession) {
						unlockSession(req);
						return send(res, 200, { ok: true });
					}
					const s = issueSession(req, "device");
					res.writeHead(200, { "content-type": "application/json; charset=utf-8", "set-cookie": s.cookie, "cache-control": "no-store" });
					return res.end(JSON.stringify({ ok: true }));
				}
				if (req.method === "POST" && path === "/api/auth/webauthn/register/options") {
					if (!(await requireUnlocked(req, res))) return;
					const ctx = webauthnContext(req);
					if ("error" in ctx) return send(res, ctx.status, { error: ctx.error });
					return send(res, 200, {
						challenge: newChallenge("register"),
						rp: { id: ctx.rpId, name: tr("專案管家") },
						user: { id: webauthnUserId(), name: "steward", displayName: tr("專案管家") },
						pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
						timeout: 120_000,
						attestation: "none",
						authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
						excludeCredentials: listCredentials(ctx.rpId).map((c) => ({ type: "public-key", id: c.id })),
					});
				}
				if (req.method === "POST" && path === "/api/auth/webauthn/register") {
					if (!(await requireUnlocked(req, res))) return;
					const ctx = webauthnContext(req);
					if ("error" in ctx) return send(res, ctx.status, { error: ctx.error });
					const b = await body(req);
					const r = verifyRegistration(b, { origin: ctx.origin, rpId: ctx.rpId, challengeKind: "register" });
					if (!r.ok) return send(res, 400, { error: r.error });
					const name = String(b.name ?? "").trim().slice(0, 40) || "passkey";
					const added = addCredential({ id: r.id, publicKey: r.publicKey, alg: r.alg, rpId: ctx.rpId, signCount: r.signCount, name });
					if (!added.ok) return send(res, 400, { error: added.error });
					return send(res, 200, { ok: true, id: r.id, name });
				}
				if (req.method === "POST" && path === "/api/auth/webauthn/login/options") {
					const ctx = webauthnContext(req);
					if ("error" in ctx) return send(res, ctx.status, { error: ctx.error });
					// 已有 session 時把 challenge 綁在同一個 session,避免拿別人的 challenge 解鎖
					const a = await authorize(req);
					return send(res, 200, { challenge: newChallenge("login", a.ok ? a.session : undefined), rpId: ctx.rpId, timeout: 120_000, userVerification: "required", allowCredentials: listCredentials(ctx.rpId).map((c) => ({ type: "public-key", id: c.id })) });
				}
				if (req.method === "POST" && path === "/api/auth/webauthn/login") {
					const ctx = webauthnContext(req);
					if ("error" in ctx) return send(res, ctx.status, { error: ctx.error });
					const denied = authAllowed(req);
					if (denied) return send(res, denied.status, { error: denied.error });
					const b = await body(req);
					const a = await authorize(req);
					const currentSession = a.ok ? a.session : undefined;
					const r = verifyLogin(b, { origin: ctx.origin, rpId: ctx.rpId, challengeKind: "login", sessionId: currentSession });
					if (!r.ok) {
						recordAuthFailure(req);
						return send(res, 401, { error: r.error });
					}
					if (currentSession) {
						unlockSession(req);
						return send(res, 200, { ok: true });
					}
					if (a.ok) return send(res, 200, { ok: true }); // 桌面權杖沒有 cookie 要發。
					const s = issueSession(req, "passkey");
					res.writeHead(200, { "content-type": "application/json; charset=utf-8", "set-cookie": s.cookie, "cache-control": "no-store" });
					return res.end(JSON.stringify({ ok: true }));
				}
				const credMatch = path.match(/^\/api\/auth\/credentials(?:\/([A-Za-z0-9_-]{1,255}))?$/);
				if (credMatch && !credMatch[1] && req.method === "GET") {
					if (!(await requireUnlocked(req, res))) return;
					return send(res, 200, {
						credentials: listCredentials().map(({ id, name, rpId, alg, createdAt, lastUsedAt }) => ({ id, name, rpId, alg, createdAt, lastUsedAt })),
						devices: listDeviceKeys().map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt })),
					});
				}
				if (credMatch && credMatch[1] && req.method === "DELETE") {
					if (!(await requireUnlocked(req, res))) return;
					return removeCredential(credMatch[1]) || removeDeviceKey(credMatch[1]) ? send(res, 200, { ok: true }) : send(res, 404, { error: tr("找不到這組憑證") });
				}
				if (req.method === "GET" && path === "/api/auth/sessions") {
					if (!(await requireUnlocked(req, res))) return;
					return send(res, 200, { sessions: listSessions(req) });
				}
				const sessMatch = path.match(/^\/api\/auth\/sessions\/([a-f0-9]{16})$/);
				if (sessMatch && req.method === "DELETE") {
					if (!(await requireUnlocked(req, res))) return;
					if (!revokeSession(sessMatch[1]).revoked) return send(res, 404, { error: tr("找不到這個登入工作階段") });
					void reapMosh();
					return send(res, 200, { ok: true });
				}
				if (req.method === "POST" && path === "/api/auth/sessions/revoke-others") {
					if (!(await requireUnlocked(req, res))) return;
					const r = revokeOthers(req);
					void reapMosh();
					return send(res, 200, { ...r });
				}
				if (req.method === "POST" && path === "/api/auth/password") {
					const b = await body(req);
					if (!hasPassword()) {
						const a = await authorize(req);
						if (!hasLocalToken(req) && !(a.ok && a.how === "local")) {
							// 設定碼只有 8 位數,和密碼共用失敗次數限制,免得被逐一猜中
							const denied = authAllowed(req);
							if (denied) return send(res, denied.status, { error: denied.error });
							if (!hasSetupCode(String(b.setupCode ?? ""))) {
								if (b.setupCode) recordAuthFailure(req);
								return send(res, 403, { error: tr("首次設定密碼需要本機權杖、設定碼或本機登入") });
							}
						}
					} else {
						const a = await authorize(req);
						if (!a.ok) return send(res, a.status, { error: a.reason, login: a.login });
					}
					const r = setPassword(String(b.current ?? ""), String(b.next ?? ""));
					if (!r.ok) return send(res, 400, { error: r.error });
					// 改完密碼:這個瀏覽器直接登入
					const l = login(req, String(b.next));
					res.writeHead(200, { "content-type": "application/json; charset=utf-8", ...(l.ok ? { "set-cookie": l.cookie } : {}), "cache-control": "no-store" });
					return res.end(JSON.stringify({ ok: true }));
				}
				return send(res, 404, { error: "not found" });
			}
			if (path === "/api/desktop/update" && process.env.STEWARD_DESKTOP !== "1") return send(res, 404, { error: "not found" });
			// 所有 /api 都要登入;例外:健康檢查、網頁回報錯誤、本機 agent 整合(開工簡報、提問、回報)
			const OPEN = new Set(["/api/health", "/api/clientlog"]);
			const LOCAL_INTEGRATION = new Set(["/api/brief", "/api/ask", "/api/report", "/api/projects", "/api/patrol/run"]);
			// 支線也給本機的 steward 指令用(只限本機直連,和 ask/report 一樣)
			const localApi = LOCAL_INTEGRATION.has(path) || path === "/api/branch" || path.startsWith("/api/branch/");
			if (path.startsWith("/api/") && !OPEN.has(path) && !(localApi && hasLocalToken(req))) {
				const a = await authorize(req, { active: path !== "/api/events" });
				if (!a.ok) return send(res, a.status, { error: a.reason, login: a.login });
				if (!a.unlocked) return send(res, 401, { error: tr("已鎖定,請解鎖"), locked: true });
			}
			// ---------- App 的 mosh 終端機:沿用 WebSocket 的登入與解鎖檢查 ----------
			if (path.startsWith("/api/mosh/")) {
				const auth = await authorizeTerminal(req);
				if (!auth.ok) return send(res, auth.status, { error: auth.reason, login: auth.login });
				if (!auth.unlocked) return send(res, 401, { error: tr("已鎖定,請解鎖"), locked: true });
				const owner = auth.session ?? auth.user;
				try {
					if (req.method === "GET" && path === "/api/mosh/status") return send(res, 200, { ...await moshStatus(), host: await tailnetIPv4() ?? null });
					if (req.method === "GET" && path === "/api/mosh/update") return send(res, 200, await checkMoshUpdate(url.searchParams.get("force") === "1"));
					if (req.method === "POST" && path === "/api/mosh/upgrade") {
						if (!await requireUnlocked(req, res)) return;
						const input = await body(req).catch(() => null);
						if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) return send(res, 400, { error: tr("mosh 更新不接受參數") });
						const result = await upgradeMosh();
						return send(res, result.ok ? 200 : 409, result);
					}
					if (req.method === "POST" && path === "/api/mosh/session") return send(res, 200, await startMoshSession(owner));
					if (req.method === "POST" && path === "/api/mosh/session/close") {
						const b = await body(req).catch(() => null);
						if (!b || !Number.isInteger(b.port) || b.port < 1 || b.port > 65535) return send(res, 400, { error: "Invalid mosh port" });
						return send(res, 200, { ok: await closeMoshSession(owner, b.port) });
					}
					return send(res, 404, { error: "not found" });
				} catch (error) {
					if (error instanceof MoshError && (error.reason === "unsupported" || error.reason === "missing")) return send(res, 501, { error: error.message, reason: error.reason });
					if (error instanceof MoshError && error.reason === "no-tailnet") return send(res, 503, { error: error.message, reason: error.reason });
					return send(res, 500, { error: "Unable to start or close mosh-server" });
				}
			}
			// ---------- 程式碼模式(檔案 + git):會讀寫專案,套用和終端機一樣的身分檢查 ----------
			const mc = path.match(/^\/api\/code\/([^/]+)\/(.+)$/);
			if (mc) {
				const auth = await authorizeTerminal(req);
				if (!auth.ok) {
					const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
					res.writeHead(auth.status, headers);
					res.end(JSON.stringify({ error: auth.reason }));
					return;
				}
				if (!auth.unlocked) return send(res, 401, { error: tr("已鎖定,請解鎖"), locked: true });
				// 「專案@worktree」= 這次請求看那個 worktree 的檔案(網頁版用;和 ?wt= 一樣)
				const [pid, wtId] = decodeURIComponent(mc[1]).split("@");
				const p = store.project(pid);
				if (!p || p.kind !== "project") return send(res, 404, { error: tr("找不到專案") });
				if (wtId && !url.searchParams.has("wt")) url.searchParams.set("wt", wtId);
				return await codeRoute(p, mc[2], req, res, url);
			}
			// ---------- 設定頁:讀寫設定(要登入,和終端機同一套身分檢查) ----------
			if (path === "/api/settings" || path.startsWith("/api/settings/") || path === "/api/desktop/update") {
				const auth = await authorizeTerminal(req);
				if (!auth.ok) {
					const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
					res.writeHead(auth.status, headers);
					res.end(JSON.stringify({ error: auth.reason }));
					return;
				}
				if (!auth.unlocked) return send(res, 401, { error: tr("已鎖定,請解鎖"), locked: true });
				if (req.method === "POST" && path === "/api/desktop/update") {
					let input: unknown;
					try { input = await body(req); } catch { return send(res, 400, { error: tr("App 更新不接受參數") }); }
					if (!input || typeof input !== "object" || Array.isArray(input)
						|| !(Object.keys(input).length === 0 || (Object.keys(input).length === 1 && Object.hasOwn(input, "apply") && (input as { apply: unknown }).apply === true))) {
						return send(res, 400, { error: tr("App 更新不接受參數") });
					}
					desktopSignal(Object.hasOwn(input, "apply") ? { cmd: "update", apply: true } : { cmd: "update" });
					return send(res, 200, { ok: true });
				}
				if (req.method === "GET" && path === "/api/settings") {
					return send(res, 200, { settings: publicSettings(), platform: process.platform, desktop: process.env.STEWARD_DESKTOP === "1", detected: { tailscale: !!findTailscale(), piPrivacy: existsSync(join(HOME, ".pi", "agent", "privacy-paths.json")), hermes: !!hermesSecret(settings().notify.hermes.route), lanIps: lanIps(), port: PORT } });
				}
				if (req.method === "PUT" && path === "/api/settings") {
					const before = settings();
					const incoming = stripMasked((await body(req)).settings ?? {});
					if (incoming.desktop && Object.hasOwn(incoming.desktop, "autoUpdate") && typeof incoming.desktop.autoUpdate !== "boolean") return send(res, 400, { error: "desktop.autoUpdate must be a boolean" });
					if (incoming.ui?.lang !== undefined && !["", "zh-TW", "en"].includes(incoming.ui.lang)) return send(res, 400, { error: tr("語言設定不對") });
					if (incoming.code) {
						if (incoming.code.autoFetch !== undefined && !["ask", "on", "off"].includes(incoming.code.autoFetch)) return send(res, 400, { error: tr("自動抓取的設定值不對") });
						if (incoming.code.autoFetchMinutes !== undefined) {
							const minutes = Number(incoming.code.autoFetchMinutes);
							incoming.code.autoFetchMinutes = Number.isFinite(minutes) && minutes > 0 ? Math.min(60, Math.max(1, Math.round(minutes))) : 3;
						}
					}
					// agent CLI 不能呼叫管家的工具:整理回報、提案檢查不能用;它也不是本地模型,隱私專案不能用
					{
						const provs: ProviderConfig[] = Array.isArray(incoming.providers) ? incoming.providers : before.providers;
						const cliIds = new Set(provs.filter((p) => p.type === "agent-cli").map((p) => p.id));
						const isCli = (ref?: string) => !!ref && cliIds.has(ref.split("/")[0]);
						const r = incoming.routing ?? {};
						for (const [role, label] of [["digest", tr("整理 agent 回報")], ["judge", tr("提案檢查")]] as const) {
							if (isCli(r[role]?.primary) || isCli(r[role]?.fallback)) return send(res, 400, { error: tr("「{label}」需要呼叫管家的工具,不能用電腦上的 agent CLI", { label }) });
						}
						if (isCli(r.privacy)) return send(res, 400, { error: tr("「隱私專案」只能用本地模型,不能用 agent CLI") });
						const embedding = parseRef(r.embedding ?? before.routing.embedding ?? "");
						const embeddingProvider = embedding && provs.find((p) => p.id === embedding.provider);
						if (embeddingProvider?.type === "agent-cli" || embeddingProvider?.type === "builtin") return send(res, 400, { error: tr("記憶搜尋(向量)只支援本地或自架(OpenAI 相容)接口") });
					}
					// 只在使用者改了這一項時檢查:原本選的 agent 後來沒裝了,也不能擋住其他設定的儲存
					if (typeof incoming.cards?.defaultAgent === "string" && incoming.cards.defaultAgent && incoming.cards.defaultAgent !== before.cards.defaultAgent) {
						const id = agentIdOf(incoming.cards.defaultAgent);
						if (!id || !dispatchableAgents().some((a) => a.id === id)) return send(res, 400, { error: tr("「自動提案預設交給」只能選這台電腦裝好、能派工的 agent") });
						incoming.cards.defaultAgent = id;
					}
					if (incoming.access) delete incoming.access.passwordHash; // 密碼只能用 /api/auth/password 改
					// 接口清單整份取代(刪除才會生效);被遮罩的金鑰沿用原本的
					if (Array.isArray(incoming.providers)) {
						const err = checkProviders(incoming.providers);
						if (err) return send(res, 400, { error: err });
						incoming.providers = incoming.providers.map((p: ProviderConfig) => {
							const previous = before.providers.find((o) => o.id === p.id);
							return { ...p, name: previous && p.name === providerLabel(previous) ? previous.name : p.name, apiKey: p.apiKey ?? previous?.apiKey };
						});
						updateSettings({ providers: [] }); // 先清空,避免合併時留下已刪除的
					}
					// OpenAI 相容接口還沒有模型清單:先抓一次(抓不到就算了,「測試連線」會說原因)
					for (const p of (incoming.providers ?? []) as ProviderConfig[]) {
						if (p.type === "openai-compatible" && p.baseUrl && !p.models?.length) p.models = await fetchCompatModels(p).catch(() => []);
					}
					let next = updateSettings(incoming);
					await syncProviders();
					if (fillEmptyRouting()) next = settings();
					steward.resetModels();
					if (process.env.STEWARD_DESKTOP === "1") {
						if (next.desktop.autostart !== before.desktop.autostart) desktopSignal({ cmd: "autostart", on: next.desktop.autostart });
						if (next.ui.lang !== before.ui.lang) desktopSignal({ cmd: "lang", lang: next.ui.lang });
						if (next.desktop.herdrCli !== before.desktop.herdrCli || next.desktop.herdrConfig !== before.desktop.herdrConfig) runDesktopSetup();
					}
					const restart = next.server.port !== before.server.port || next.server.terminalPort !== before.server.terminalPort || next.access.lan.enabled !== before.access.lan.enabled || next.server.hosts.some((host) => !before.server.hosts.includes(host));
					return send(res, 200, { settings: publicSettings(next), restartNeeded: restart });
				}
				// 內建外掛:列表、開關(還沒裝就在背景安裝)、移除下載的檔案
				if (req.method === "GET" && path === "/api/settings/plugins") return send(res, 200, { plugins: pluginList() });
				const mpl = path.match(/^\/api\/settings\/plugins\/(latex|notebook|office)(\/remove)?$/);
				if (req.method === "POST" && mpl) {
					try {
						if (mpl[2]) { removePluginFiles(mpl[1] as never); return send(res, 200, { plugins: pluginList() }); }
						const r = togglePlugin(mpl[1] as never, !!(await body(req)).enable);
						return send(res, 200, { ...r, plugins: pluginList() });
					} catch (e) { return send(res, 400, { error: (e as Error).message }); }
				}
				// 訂閱登入(ChatGPT / Claude):在伺服器跑登入流程,網頁輪詢進度
				if (req.method === "POST" && path === "/api/settings/login") {
					const id = String((await body(req)).provider ?? "");
					const label = (LOGIN_PROVIDERS as Record<string, string>)[id];
					if (!label) return send(res, 400, { error: tr("這個服務不支援訂閱登入") });
					// 先把接口切成「在專案管家登入」;登入失敗或取消就還原
					const before = settings().providers;
					const prev = before.find((p) => p.id === id);
					const next = prev
						? before.map((p) => (p.id === id ? { ...p, auth: "login" as const, name: label } : p))
						: [...before, { id, type: "builtin" as const, builtin: id as ProviderConfig["builtin"], auth: "login" as const, name: label }];
					updateSettings({ providers: [] });
					updateSettings({ providers: next });
					await syncProviders();
					const s = startLogin(id, async (ok) => {
						if (ok) { fillEmptyRouting(); steward.resetModels(); return; }
						if (stewardAuth.has(id)) return; // 之前登入過的保留
						updateSettings({ providers: [] });
						updateSettings({ providers: before });
						await syncProviders();
					});
					return send(res, 200, { session: s.id });
				}
				const ml = path.match(/^\/api\/settings\/login\/([0-9a-f]{24})(\/code|\/cancel)?$/);
				if (ml) {
					if (req.method === "GET" && !ml[2]) { const st = loginStatus(ml[1]); return st ? send(res, 200, st) : send(res, 404, { error: tr("登入流程已經結束,請重新開始") }); }
					if (req.method === "POST" && ml[2] === "/code") return submitCode(ml[1], String((await body(req)).code ?? "")) ? send(res, 200, { ok: true }) : send(res, 409, { error: tr("現在不需要貼網址") });
					if (req.method === "POST" && ml[2] === "/cancel") { cancelLogin(ml[1]); return send(res, 200, { ok: true }); }
				}
				if (req.method === "POST" && path === "/api/settings/logout-provider") {
					const id = String((await body(req)).provider ?? "");
					await stewardAuth.delete(id);
					steward.resetModels();
					return send(res, 200, { ok: true });
				}
				// 檢查 GitHub 上的最新版本
				if (req.method === "GET" && path === "/api/settings/update") {
					const manifest = JSON.parse(readFileSync(new URL("../components.json", import.meta.url), "utf8")) as { components: { id: string; name: Record<string, string>; version?: string; tag?: string; packages?: Record<string, string>; license: string; home: string }[] };
					const lang = settings().ui.lang || "zh-TW";
					const components = manifest.components.filter((c) => c.id !== "app").map((c) => ({
						id: c.id,
						name: c.name[lang] ?? c.name["zh-TW"],
						version: c.version ?? c.tag ?? Object.entries(c.packages ?? {}).map(([pkg, version]) => `${pkg} ${version}`).join(", "),
						license: c.license,
						home: c.home,
					}));
					return send(res, 200, { ...await checkUpdate(url.searchParams.has("force")), components });
				}
				// 舊版手機 App 還會送一鍵更新的請求,回一段看得懂的錯誤
				if (req.method === "POST" && path === "/api/settings/update") return send(res, 400, { error: tr("這個安裝方式不支援自動更新，請改裝桌面 App") });
				// Agent:偵測與接上 / 拿掉專案管家
				if (req.method === "GET" && path === "/api/settings/agents") return send(res, 200, { agents: listAgents() });
				const ma = path.match(/^\/api\/settings\/agents\/([a-z0-9-]+)$/);
				if (req.method === "POST" && ma) {
					try {
						const r = setAgent(ma[1], !!(await body(req)).enable);
						return send(res, 200, r);
					} catch (e) {
						return send(res, 400, { error: String((e as Error).message ?? e) });
					}
				}
				// 路由下拉選單用:每個接口有哪些模型
				if (req.method === "GET" && path === "/api/settings/models") {
					return send(res, 200, {
						providers: settings().providers.map((c) => ({ id: c.id, name: providerLabel(c), type: c.type, local: !!c.local || (c.type !== "builtin" && c.type !== "agent-cli"), models: modelIds(c), signedIn: signedIn(c), cli: c.type === "agent-cli" ? c.cli : undefined })),
						loginProviders: Object.fromEntries(Object.entries(LOGIN_PROVIDERS).map(([id, label]) => [id, tr(label)])),
						cliProviders: detectCliProviders().map((c) => ({ ...c, name: providerLabel(c) })),
						cliNotes: Object.fromEntries(Object.entries(CLI_KINDS).map(([k, v]) => [k, v.note ?? ""])),
						piProviders: detectPiProviders().map((c) => ({ ...c, name: providerLabel(c) })),
						builtins: BUILTINS,
					});
				}
				// 測試連線:列出模型(OpenAI 相容的會即時抓 /models),再對一個模型問一句
				if (req.method === "POST" && path === "/api/settings/test-provider") {
					const b = await body(req);
					const c = settings().providers.find((x) => x.id === b.id);
					if (!c) return send(res, 404, { error: tr("找不到這個接口(先儲存)") });
					let list = modelIds(c);
					if (c.type === "openai-compatible" && c.baseUrl) {
						try {
							const ids = await fetchCompatModels(c);
							if (ids.length) {
								updateSettings({ providers: settings().providers.map((x) => (x.id === c.id ? { ...x, models: ids } : x)) });
								await syncProviders();
								list = ids;
							}
						} catch (e) {
							return send(res, 200, { ok: false, error: (e as Error).message });
						}
					}
					const model = b.model && list.includes(b.model) ? b.model : (testModelFor(c) ?? list[0]);
					if (!model) return send(res, 200, { ok: false, models: list, error: tr("這個接口沒有可用的模型") });
					const t0 = Date.now();
					try {
						const reply = await Promise.race([
							steward.oneShotWith("你是連線測試。只回覆「OK」。", "ping", { provider: c.id, modelId: model }, 200),
							new Promise<string>((_, no) => setTimeout(() => no(new Error(tr("60 秒沒有回應"))), 60_000)),
						]);
						return send(res, 200, { ok: true, models: list, model, latencyMs: Date.now() - t0, reply: reply.slice(0, 80) });
					} catch (e) {
						// 向量模型(例如 bge-m3)不能聊天:改用 /embeddings 測,通過就說明它只能用在記憶搜尋
						const info = c.type === "openai-compatible" || c.type === "pi-models" ? compatInfo(c) : undefined;
						if (info?.baseUrl) {
							try {
								const t1 = Date.now();
								const [vec] = await embedTexts({ baseUrl: info.baseUrl, apiKey: info.apiKey, model }, ["ping"]);
								if (vec?.length) return send(res, 200, { ok: true, models: list, model, latencyMs: Date.now() - t1, reply: tr("這是向量模型({n} 維),不能聊天;請到 路由 → 記憶搜尋(向量) 選它", { n: vec.length }) });
							} catch {
								/* 也不是向量模型:回報原本的錯誤 */
							}
						}
						return send(res, 200, { ok: false, models: list, model, error: String((e as Error).message ?? e).slice(0, 300) });
					}
				}
				// Tailscale 遠端存取:開啟時自動設定 https 網址(tailscale serve),關閉時移除
				if (req.method === "POST" && path === "/api/settings/tailscale") {
					if (!findTailscale()) return send(res, 400, { error: tr("這台電腦沒有 Tailscale") });
					const { enable } = await body(req);
					try {
						if (enable) {
							const { url, login } = serveOn(PORT);
							const users = settings().access.tailscaleUsers;
							updateSettings({ server: { publicUrl: url }, access: { tailscale: { enabled: true }, tailscaleUsers: users.length ? users : login ? [login] : [] } });
							return send(res, 200, { ok: true, url, settings: publicSettings() });
						}
						serveOff(PORT);
						updateSettings({ access: { tailscale: { enabled: false } }, server: { publicUrl: "" } });
						return send(res, 200, { ok: true, settings: publicSettings() });
					} catch (e) {
						return send(res, 500, { error: tr("Tailscale 設定失敗:{error}", { error: String((e as { stderr?: string }).stderr || (e as Error).message).slice(0, 300) }) });
					}
				}
				if (req.method === "POST" && path === "/api/settings/test-notify") {
					const ok = await notify(tr("🔔 專案管家測試推播\n設定成功,之後的提案和卡住提醒會從這裡送來。\n{url}", { url: publicUrl() }));
					return send(res, ok ? 200 : 400, ok ? { ok: true } : { error: tr("推播沒有送出去:檢查設定(Hermes 路由、Telegram token / chat ID、webhook 網址)") });
				}
			}
			// ---------- 網頁 ----------
			if (req.method === "GET" && (path === "/" || path === "/index.html")) {
				// 從 http 打開時要轉去的 https 網址(設定檔裡的對外網址)
				const lang = settings().ui.lang;
				const html = readFileSync(join(WEB_DIR, "index.html"), "utf8").replace("__STEWARD_PUBLIC_URL__", JSON.stringify(publicUrl()).slice(1, -1));
				return sendCacheable(req, res, renderIndex(html, lang, lang === "en" ? readEnTable() : null), "text/html; charset=utf-8");
			}
			if (req.method === "GET" && path.startsWith("/web/")) {
				const f = join(WEB_DIR, path.slice(5).replace(/\.\./g, ""));
				if (!existsSync(f)) return send(res, 404, { error: "not found" });
				const type = f.endsWith(".js") ? "text/javascript" : f.endsWith(".css") ? "text/css" : "application/octet-stream";
				return sendCacheable(req, res, readFileSync(f), type);
			}
			if (path === "/api/events") {
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
				res.write(": hi\n\n");
				clients.add(res);
				const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
				req.on("close", () => {
					clearInterval(ping);
					clients.delete(res);
				});
				return;
			}

			// 專案欄徽章:每個專案有幾個相關的 worktree(git 讀起來不便宜,快取 20 秒)
			if (req.method === "GET" && path === "/api/worktree-counts") {
				const ps = store.projects().filter((x) => x.kind === "project" && x.status === "active" && existsSync(x.root));
				return send(res, 200, { counts: await worktreeCounts(store, ps, { panes: listPanes() ?? [] }) });
			}

			// ---------- 給 agent 用 ----------
			// 給 agent 的專案列表(MCP steward_projects):隱私專案只給名稱
			if (req.method === "GET" && path === "/api/projects") {
				const list = store.projects().filter((x) => x.kind === "project" && x.status === "active").map((x) => x.private
					? { name: x.name, private: true }
					: { name: x.name, root: x.root, progress: (x.state?.progress ?? "").replace(/\s+/g, " ").slice(0, 120), lastActivityAt: x.lastActivityAt ?? x.state?.updatedAt });
				return send(res, 200, { projects: list });
			}
			if (req.method === "GET" && path === "/api/brief") {
				// project 參數:用名稱查別的專案(隱私專案不開放給別的專案)
				const want = url.searchParams.get("project");
				if (want) {
					const { p: target, hints } = projectByName(want);
					const from = url.searchParams.get("cwd") ? resolveProject(store, url.searchParams.get("cwd")!, { remember: false }) : undefined;
					const privateCwd = !target?.private ? mentionsPrivate(url.searchParams.get("cwd") ?? "", store.projects()) : undefined;
					const text = !target ? tr("找不到「{name}」這個專案。現有的專案:{projects}", { name: want, projects: hints.join(tr("、")) }) : target.private && target.id !== from?.id ? PRIVATE_NOTE(target) : privateCwd ? PRIVATE_NOTE(privateCwd) : brief(store, target);
					return url.searchParams.get("format") === "json" ? send(res, 200, { project: publicProjectView(target, from), text }) : send(res, 200, text, "text/plain; charset=utf-8");
				}
				const p = projectFrom(url.searchParams, { remember: false }) ?? ensureSpecial(store, MISC_ROOT);
				const privateCwd = !p.private ? mentionsPrivate(url.searchParams.get("cwd") ?? "", store.projects()) : undefined;
				const text = privateCwd ? PRIVATE_NOTE(privateCwd) : brief(store, p);
				if (url.searchParams.get("format") !== "json") return send(res, 200, text, "text/plain; charset=utf-8");
				// 這個專案的 herdr space(給 agent 開新分頁用;HERDR_* 環境變數在窗格搬過 space 後會過期)
				const w = p.kind === "project" ? boundSpace(store, p) : undefined;
				return send(res, 200, { project: displayProject(p), text, space: w ? { id: w.workspace_id, label: w.label ?? "" } : null });
			}
			if (req.method === "POST" && path === "/api/ask") {
				const b = await body(req);
				// 跨專案提問:在 A 的資料夾裡問 B(project 參數)→ 用 B 的資料單次回答,紀錄留在 A
				if (b.project) {
					const { p: target, hints } = projectByName(String(b.project));
					const from = b.cwd ? resolveProject(store, String(b.cwd), { remember: false }) : undefined;
					if (!target) return send(res, 200, { project: null, answer: tr("找不到「{name}」這個專案。現有的專案:{projects}", { name: b.project, projects: hints.join(tr("、")) }) });
					if (!from || from.id !== target.id) {
						if (target.private) return send(res, 200, { project: target.name, answer: PRIVATE_NOTE(target) });
						const question = String(b.question ?? "").trim();
						const mentioned = !from?.private ? mentionsPrivate(question, store.projects()) : undefined;
						if (mentioned) return send(res, 200, { project: target.name, answer: PRIVATE_NOTE(mentioned) });
						let answer: string;
						try { answer = await steward.askAbout(target, question, !!from?.private); }
						catch (e) { answer = tr("管家沒有回答:{why}", { why: String((e as Error).message ?? e).replace(/^(?:管家沒有回答:|The steward did not answer: )/, "") }); }
						if (from) {
							const via = tr("herdr · {agent} 問了「{name}」", { agent: b.agent || "agent", name: target.name });
							appendChat(from.id, { role: "me", text: question, via });
							appendChat(from.id, { role: "bot", text: answer, via: tr("回答「{name}」的問題", { name: target.name }) });
						}
						return send(res, 200, { project: target.name, answer });
					}
				}
				const p = projectFrom(b, { remember: false }) ?? ensureSpecial(store, OVERVIEW_ROOT);
				const mentioned = !p.private ? mentionsPrivate(String(b.question ?? ""), store.projects()) ?? mentionsPrivate(String(b.cwd ?? ""), store.projects()) : undefined;
				if (mentioned) return send(res, 200, { project: displayProject(p).name, answer: PRIVATE_NOTE(mentioned) });
				const who = b.agent ? `(提問者:${b.agent})` : "";
				const answer = await steward.send(p, `【提問】${who}${b.question}`);
				return send(res, 200, { project: displayProject(p).name, answer });
			}
			if (req.method === "POST" && path === "/api/patrol/run") {
				const b = await body(req);
				const p = b.projectId ? store.project(String(b.projectId)) : b.cwd ? resolveProject(store, String(b.cwd), { remember: false }) : ensureSpecial(store, OVERVIEW_ROOT);
				if (!p) return send(res, 404, { error: "unknown project" });
				return send(res, 200, await steward.patrol(p, { force: true }));
			}
			if (req.method === "POST" && path === "/api/report") {
				const b = await body(req);
				const p = projectFrom(b) ?? ensureSpecial(store, MISC_ROOT);
				const answer = await steward.send(p, `【回報】agent=${b.agent ?? "?"} 來源=主動回報\n\n${b.text}`, { role: "digest" });
				return send(res, 200, { project: displayProject(p).name, answer });
			}

			// ---------- 看板 ----------
			if (req.method === "GET" && path === "/api/board") {
				cleanupPendingProjects(store, { throwaway: false });
				// 每個專案附上 space 綁定資訊(名稱、是否不同名、有幾個窗格跑到別的 space)
				const spaces = listWorkspaces();
				const panes = listPanes() ?? [];
				const spaceInfo: Record<string, { label?: string; nameDiffers: boolean; strays: number; panes: number; working: number }> = {};
				for (const p of store.projects()) {
					if (p.kind !== "project" || p.status !== "active") continue;
					const w = boundSpace(store, p, spaces);
					const inside = w ? panes.filter((x) => x.workspace_id === w.workspace_id) : [];
					spaceInfo[p.id] = { label: w?.label, nameDiffers: !!w && (w.label ?? "").trim() !== p.name.trim(), strays: w ? strayPanes(store, p, panes).length : 0, panes: inside.length, working: inside.filter((x) => x.agent && (x.agent_status === "working" || x.agent_status === "blocked")).length };
				}
				if (url.searchParams.get("lite") === "1") {
					const full = url.searchParams.get("full");
					return send(res, 200, { lite: true, projects: store.projects().map((p) => liteProject(displayProject(p), p.id === full)), cards: store.cards().map(liteCard), spaceInfo, attention: watcher.attention(), watcher: watcher.status(), setup: { missing: missingCoreRoutes() } });
				}
				return send(res, 200, { projects: store.projects().map(displayProject), cards: store.cards(), spaceInfo, attention: watcher.attention(), watcher: watcher.status(), setup: { missing: missingCoreRoutes() } });
			}
			// ---------- 建立專案 / space ----------
			if (req.method === "GET" && path === "/api/fs") {
				const root = expandHome(settings().paths.createRoot || "~");
				const start = existsSync(root) ? root : HOME;
				const dir = resolvePath((url.searchParams.get("path") || start).replace(/^~(?=\/|$)/, HOME));
				if (!pathInside(dir, HOME)) return send(res, 400, { error: tr("只能瀏覽家目錄底下的資料夾") });
				let entries: { name: string; path: string; project?: string; git: boolean }[] = [];
				try {
					entries = readdirSync(dir, { withFileTypes: true })
						.filter((d) => d.isDirectory() && !d.name.startsWith(".") && !["node_modules", "__pycache__", "Library"].includes(d.name))
						.map((d) => {
							const full = join(dir, d.name);
							const p = store.projectByRoot(full);
							return { name: d.name, path: full, project: p?.status === "active" ? p.name : undefined, git: existsSync(join(full, ".git")) };
						})
						.sort((a, b) => a.name.localeCompare(b.name));
				} catch (e) {
					return send(res, 400, { error: tr("讀不到這個資料夾:{error}", { error: String(e).slice(0, 120) }) });
				}
				const here = store.projectByRoot(dir);
				return send(res, 200, { path: dir, parent: dir === HOME ? null : dirname(dir), home: HOME, project: here?.status === "active" ? { id: here.id, name: here.name } : null, dirs: entries });
			}
			if (req.method === "POST" && path === "/api/projects/create") {
				const b = await body(req);
				const result = createProject(store, steward, watcher, b);
				return send(res, result.status, result.body);
			}
			if (req.method === "GET" && path === "/api/spaces/plan") return send(res, 200, { rows: tidyPlan(store) });
			if (req.method === "POST" && path === "/api/spaces/tidy") {
				// 只接受使用者勾選的專案;內容一律用剛重算的計畫,不信任前端傳來的搬移清單
				const { accept } = await body(req);
				const fresh = tidyPlan(store).filter((r) => Array.isArray(accept) && accept.includes(r.projectId));
				const log = await runTidy(store, fresh);
				return send(res, 200, { log });
			}
			if (req.method === "POST" && path === "/api/chat") {
				const b = await body(req);
				let p = store.project(b.project);
				// 圈選提問:終端機圈的要找出是哪個窗格(補最近輸出當前後文,也決定是哪個專案的事)
				const snap = parseSnap(b.snap);
				let snapPane: { paneId: string; agent?: string } | undefined;
				if (snap?.kind === "terminal") {
					const pane = findSnapPane(snap.text);
					if (pane) {
						snapPane = { paneId: pane.pane_id, agent: pane.agent };
						snap.context = terminalContext(pane) || snap.context;
						const owner = ownerOf(store, pane.foreground_cwd ?? pane.cwd ?? "");
						if (owner) p = owner;
					}
				}
				if (!p) return send(res, 404, { error: "unknown project" });
				const extra = snap ? { snap: { project: p.id, pane: snapPane } } : {};
				// 「改用備用模型回答這一題」(舊版網頁送 cloud)
				const useFallback = b.fallback === true || b.cloud === true;
				if (useFallback && p.private) return send(res, 400, { error: tr("隱私專案只用指定的模型,沒有備用") });
				const message = String(b.message ?? "").trim() || (snap ? tr("解釋這段內容") : "");
				const q = b.quote && typeof b.quote.text === "string" ? (b.quote as ChatQuote) : undefined;
				const quote = q ? { path: q.path ? String(q.path) : undefined, from: Number(q.from) || undefined, to: Number(q.to) || undefined, text: q.text.slice(0, 20000) } : undefined;
				// 浮動球加進來的檔案:網頁有給內容(編輯器裡還沒存的版本)就用它,否則讀磁碟
				const fileReqs: { path: string; content?: string }[] = (Array.isArray(b.files) ? b.files : []).slice(0, 10).filter((f: { path?: unknown }) => typeof f?.path === "string" && f.path);
				// 圖片:只跟著這一題(最多 4 張);對話紀錄只存網頁做好的縮圖
				let images: { data: string; mimeType: string }[] = (Array.isArray(b.images) ? b.images : []).slice(0, 4)
					.filter((i: { data?: unknown; mimeType?: unknown }) => typeof i?.data === "string" && /^image\/(png|jpeg|gif|webp)$/.test(String(i.mimeType)) && i.data.length < 8_000_000)
					.map((i: { data: string; mimeType: string }) => ({ data: i.data, mimeType: i.mimeType }));
				const thumbs: string[] = (Array.isArray(b.thumbs) ? b.thumbs : []).slice(0, 4).filter((t: unknown) => typeof t === "string" && /^data:image\/(png|jpeg|webp);base64,/.test(t) && t.length < 60_000);
				if (!message && !quote && !fileReqs.length && !images.length) return send(res, 400, { error: tr("請輸入問題") });
				// 圈選一律附截圖;有讀到字、但沒有看得懂圖片的模型時,只用文字回答(不因為附圖整題失敗)
				const imageRef = images.length ? imageRoute(p.private) : undefined;
				if (images.length && !imageRef && snap?.text) images = [];
				// 紀錄裡顯示成一則引用(出處 + 圈到的文字)
				const shown = snap ? { path: snap.path ?? snap.label, from: snap.from, to: snap.to, text: (snap.text || tr("(圈到的是圖片)")).slice(0, 4000) } : quote;
				// 先記下問題(回答還沒回來時重新整理也看得到);「改用雲端重問」不重複記問題
				const mine = b.retry ? null : appendChat(p.id, { role: "me", text: message, quote: shown, ...(snap ? { via: "圈選" } : {}), ...(fileReqs.length ? { files: fileReqs.map((f) => f.path) } : {}), ...(thumbs.length ? { images: thumbs } : {}) });
				let snippet = snap ? snapPrompt(snap, images.length > 0) : quote ? `\n\n檔案 ${quote.path ?? ""}${quote.from ? ` 第 ${quote.from}${quote.to && quote.to !== quote.from ? `–${quote.to}` : ""} 行` : ""}:\n\`\`\`\n${quote.text}\n\`\`\`` : "";
				let budget = 300_000;
				for (const f of fileReqs) {
					let item: { path: string; text?: string; note?: string; converted?: boolean };
					try { item = await fileForChat(p, f.path, typeof f.content === "string" ? f.content : undefined); }
					catch (e) { item = { path: f.path, note: (e as Error).message || tr("讀不到") }; }
					if (item.text && item.text.length > budget) item = { path: item.path, note: tr("這次帶的檔案太多,這個檔案沒有附上內容") };
					if (item.text !== undefined) {
						budget -= item.text.length;
						const title = item.converted ? tr("使用者附上的檔案 {path}（已轉成文字，排版、圖片和公式可能遺失）", { path: item.path }) : tr("使用者附上的檔案 {path}", { path: item.path });
						snippet += `\n\n${title}:\n\`\`\`\n${item.text}\n\`\`\``;
					} else snippet += tr("\n\n（使用者附上的檔案 {path} 沒有附上內容，原因：{note}。回答時請直接把這個原因和建議做法告訴使用者，不要說自己沒有讀檔工具。）", { path: item.path, note: item.note || tr("讀不到") });
				}
				if (images.length) {
					// 有圖片:用看得懂圖片的模型回答這一題(隱私專案只能用隱私模型)
					const ref = imageRef;
					if (!ref) {
						const bot = appendChat(p.id, { role: "bot", text: p.private ? tr("這是隱私專案,只能用「隱私專案」指定的模型,而它看不懂圖片,所以這題沒辦法看圖。可以把圖片內容用文字描述,或到設定 → 路由換一個看得懂圖片的本地模型。") : chatUsesCli() ? tr("聊天室現在用的是電腦上的 agent CLI(例如 Claude Code、Codex),管家沒辦法把圖片交給它看,所以這題沒辦法看圖。要看圖的話,到設定 → AI 接口登入一個看得懂圖片的模型(ChatGPT 或 Claude 訂閱、GitHub Copilot,或 OpenAI、Gemini、OpenRouter 的 API 金鑰),再到路由把它設成聊天室或提案檢查的模型。") : tr("目前路由裡的模型都看不懂圖片(聊天、提案檢查的主要和備用都試過了)。到設定 → 路由選一個看得懂圖片的模型,例如 GPT、Claude 或 Gemini。"), error: true });
						return send(res, 200, { error: bot.text, me: mine, bot, ...extra });
					}
					try {
						const answer = await steward.askWithImages(p, `【提問】(使用者,附了 ${images.length} 張圖片)${message || "請看圖片"}${snippet}${CHAT_FORMAT}`, images, ref);
						let primary = "";
						try { primary = `${routeFor("chat", { private: p.private }).provider}/${routeFor("chat", { private: p.private }).modelId}`; } catch { /* 沒設定 */ }
						const bot = appendChat(p.id, { role: "bot", text: answer, ...(`${ref.provider}/${ref.modelId}` !== primary ? { alt: `看圖改用 ${modelLabel(ref)}` } : {}) });
						return send(res, 200, { answer, me: mine, bot, ...extra });
					} catch (e) {
						const bot = appendChat(p.id, { role: "bot", text: tr("「{model}」看圖失敗:{error}", { model: modelLabel(ref), error: String((e as Error).message ?? e).replace(/^(?:管家沒有回答:|The steward did not answer: )/, "") }), error: true });
						return send(res, 200, { error: bot.text, me: mine, bot, ...extra });
					}
				}
				try {
					// 聊天室用路由「聊天室」的主要模型(純問答,不能開卡);使用者按「改用備用模型」才用備用
					// 前面附圖的問答管家的對話沒看過:補給它(圈選問了第三題,接著用文字問才接得上)
					const unseen = unseenImageTurns(p.id, mine?.id);
					const answer = await steward.send(p, `${unseen.text}【提問】(使用者)${message}${snippet}${CHAT_FORMAT}`, { role: "chat", fallback: useFallback, timeoutMs: 180_000 });
					markShared(p.id, unseen.ids);
					const bot = appendChat(p.id, { role: "bot", text: answer, ...(useFallback ? { alt: modelLabel(routeFor("chat", { fallback: true })) } : {}) });
					void makeSuggestions(p).catch(() => undefined); // 回答完換一組建議問題(背景)
					return send(res, 200, { answer, me: mine, bot, ...extra });
				} catch (e) {
					const why = String((e as Error).message ?? e).replace(/^(?:管家沒有回答:|The steward did not answer: )/, "");
					let who = tr("模型");
					try { who = tr("「{model}」", { model: modelLabel(routeFor("chat", { private: p.private, fallback: useFallback })) }); } catch { /* 沒設定路由 */ }
					const bot = appendChat(p.id, { role: "bot", text: tr("{who}沒有回應:{why}", { who, why }), error: true, retryable: !useFallback && !p.private && hasFallback("chat") });
					return send(res, 200, { error: bot.text, me: mine, bot, ...extra });
				}
			}
			// ---------- 浮動球「開工作卡」:擬草稿、改欄位、放進提案、直接派工 ----------
			const mdraft = path.match(/^\/api\/chat\/([^/]+)\/draft(?:\/([^/]+))?$/);
			if (mdraft && req.method === "POST") {
				const p = store.project(decodeURIComponent(mdraft[1]));
				if (!p) return send(res, 404, { error: "unknown project" });
				if (p.kind !== "project") return send(res, 400, { error: tr("「雜務」和「總覽」不能開工作卡,請先選一個專案") });
				const b = await body(req);
				const agents = dispatchableAgents();
				if (!mdraft[2]) {
					// 擬一張新的(或依意見修改 reviseOf 那張)
					const message = String(b.message ?? "").trim();
					const files: string[] = (Array.isArray(b.files) ? b.files : []).filter((f: unknown) => typeof f === "string").slice(0, 10);
					const prevEntry = b.reviseOf ? readChat(p.id, undefined, 200).items.find((e) => e.id === b.reviseOf && e.draft) : undefined;
					const mine = appendChat(p.id, { role: "me", text: `${prevEntry ? tr("修改工作卡") : tr("開工作卡")}${message ? `:${message}` : ""}`, ...(files.length ? { files } : {}) });
					try {
						const d = await steward.draftCard(p, { instruction: message, files, agents, previous: prevEntry?.draft });
						const bot = appendChat(p.id, { role: "bot", text: tr("工作卡草稿:{title}", { title: d.title }), draft: { ...d, status: "draft" } });
						return send(res, 200, { me: mine, bot });
					} catch (e) {
						const bot = appendChat(p.id, { role: "bot", text: tr("擬工作卡失敗:{error}", { error: String((e as Error).message ?? e).replace(/^(?:管家沒有回答:|The steward did not answer: )/, "") }), error: true });
						return send(res, 200, { error: bot.text, me: mine, bot });
					}
				}
				// 對一張草稿動作:save(只存欄位)/ propose(放進提案)/ dispatch(直接派工)
				const entry = readChat(p.id, undefined, 200).items.find((e) => e.id === mdraft[2] && e.draft);
				if (!entry?.draft) return send(res, 404, { error: tr("找不到這張草稿") });
				if (entry.draft.status !== "draft") return send(res, 409, { error: tr("這張草稿已經處理過了") });
				const f = b.draft ?? {};
				const draft = {
					...entry.draft,
					title: String(f.title ?? entry.draft.title).trim().slice(0, 80),
					agent: agents.some((a) => a.id === agentIdOf(String(f.agent))) ? agentIdOf(String(f.agent))! : (agentIdOf(entry.draft.agent) ?? entry.draft.agent),
					instructions: String(f.instructions ?? entry.draft.instructions).trim(),
					doneCriteria: String(f.doneCriteria ?? entry.draft.doneCriteria).trim(),
				};
				if (!draft.title || !draft.instructions) return send(res, 400, { error: tr("標題和工作說明不能空白") });
				if (b.action === "save") return send(res, 200, { bot: updateChat(p.id, entry.id, { draft }) });
				if (b.action !== "propose" && b.action !== "dispatch") return send(res, 400, { error: "bad action" });
				const card = store.addCard({ projectId: p.id, title: draft.title, agent: draft.agent, instructions: draft.instructions, doneCriteria: draft.doneCriteria || "完成上述要求並說明改了什麼" });
				if (b.action === "dispatch") {
					// 跟看板上「提案 → 已核准」一樣:派工並追蹤
					store.updateCard(card.id, { column: "approved", note: tr("派工中…") });
					void startDispatch(card.id);
				}
				const bot = updateChat(p.id, entry.id, { draft: { ...draft, status: b.action === "dispatch" ? "dispatched" : "proposed", cardId: card.id } });
				return send(res, 200, { bot, card: store.card(card.id) });
			}
			// 建議問題:GET 讀(ensure=1 且還沒有就先產生)、POST 重新產生
			const msug = path.match(/^\/api\/chat\/([^/]+)\/suggest$/);
			if (msug && (req.method === "GET" || req.method === "POST")) {
				const p = store.project(decodeURIComponent(msug[1]));
				if (!p) return send(res, 404, { error: "unknown project" });
				let v = getSuggestions(p.id);
				if (req.method === "POST" || (!v && url.searchParams.get("ensure") === "1")) v = (await makeSuggestions(p).catch(() => null)) ?? v;
				return send(res, 200, { items: v?.items ?? [], at: v?.at ?? null, pending: suggesting.has(p.id) });
			}
			const maway = path.match(/^\/api\/chat\/([^/]+)\/away$/);
			if (maway && (req.method === "POST" || req.method === "DELETE")) {
				const p = store.project(decodeURIComponent(maway[1]));
				if (!p) return send(res, 404, { error: "unknown project" });
				const b = await body(req);
				if (typeof b?.token !== "string" || !b.token.trim()) return send(res, 400, { error: tr("device token 格式不對") });
				const device = listDevices().find((d) => tokenMatches(d, b.token));
				if (!device) return send(res, 404, { error: "unknown device" });
				if (req.method === "POST") markAway(p.id, device.token);
				else clearAway(p.id, device.token);
				return send(res, 200, { ok: true });
			}
			// 對話紀錄:分段讀(往上捲載入更早的)、清除
			const mchat = path.match(/^\/api\/chat\/([^/]+)$/);
			if (mchat && (req.method === "GET" || req.method === "DELETE")) {
				const p = store.project(decodeURIComponent(mchat[1]));
				if (!p) return send(res, 404, { error: "unknown project" });
				if (req.method === "DELETE") { clearChat(p.id); return send(res, 200, { ok: true }); }
				return send(res, 200, readChat(p.id, url.searchParams.get("before") || undefined, Number(url.searchParams.get("limit")) || 30));
			}
			// 登記一個資料夾成獨立專案(拆分用:子資料夾會優先於它所在的 git 根目錄)
			if (req.method === "POST" && path === "/api/projects") {
				const b = await body(req);
				const root = typeof b.root === "string" ? resolvePath(b.root.trim().replace(/^~(?=\/|$)/, HOME)).replace(/\/$/, "") : "";
				if (!root || !existsSync(root) || !statSync(root).isDirectory()) return send(res, 400, { error: tr("資料夾不存在") });
				if (MISC_ROOTS.includes(root)) return send(res, 400, { error: tr("家目錄、桌面、下載這類資料夾不能當專案") });
				const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : basename(root);
				const existing = store.projectByRoot(root);
				const project = existing
					? store.updateProject(existing.id, { status: "active", kind: "project", name })
					: store.addProject({ root, name, kind: "project", status: "active", private: isPrivatePath(root) });
				// 新專案還沒有紀錄:背景從上層專案與開著的 agent 補建
				if (!project.state.updatedAt) watcher.bootstrap(project.id).catch((e) => console.error("[bootstrap]", project.name, e));
				return send(res, 200, project);
			}
			let ms = path.match(/^\/api\/projects\/([^/]+)\/strays$/);
			if (req.method === "POST" && ms) {
				// 把跑到別的 space 的窗格搬回綁定的 space
				const p = store.project(ms[1]);
				if (!p) return send(res, 404, { error: "unknown project" });
				const w = boundSpace(store, p);
				if (!w) return send(res, 409, { error: tr("這個專案還沒有綁定 space") });
				const moved: string[] = [];
				for (const pane of strayPanes(store, p)) moved.push(await movePane(store, pane, w.workspace_id));
				return send(res, 200, { moved: moved.length, space: w.label });
			}
			ms = path.match(/^\/api\/projects\/([^/]+)\/space-name$/);
			if (req.method === "POST" && ms) {
				// space 名稱和專案不同時:use=space 用 space 的名字改專案;use=project 把 space 改回專案名
				const p = store.project(ms[1]);
				const w = p ? boundSpace(store, p) : undefined;
				if (!p || !w) return send(res, 404, { error: tr("沒有綁定的 space") });
				const { use } = await body(req);
				if (use === "space" && w.label) store.updateProject(p.id, { name: w.label });
				else herdrCli(["workspace", "rename", w.workspace_id, p.name]);
				store.updateProject(p.id, { spaceLabel: use === "space" ? w.label : p.name });
				return send(res, 200, store.project(p.id));
			}
			let mb = path.match(/^\/api\/projects\/([^/]+)\/bootstrap$/);
			if (req.method === "POST" && mb) {
				const answer = await watcher.bootstrap(mb[1]);
				return send(res, 200, { answer });
			}
			let m = path.match(/^\/api\/projects\/([^/]+)\/subdirs$/);
			if (req.method === "GET" && m) {
				const p = store.project(m[1]);
				if (!p || p.kind !== "project") return send(res, 404, { error: "unknown project" });
				const dirs = readdirSync(p.root, { withFileTypes: true })
					.filter((d) => d.isDirectory() && !d.name.startsWith(".") && !["node_modules", "__pycache__", "venv", ".venv", "dist", "build"].includes(d.name))
					.map((d) => {
						const full = join(p.root, d.name);
						return { name: d.name, root: full, project: store.projectByRoot(full)?.status === "active" };
					})
					.sort((a, b) => a.name.localeCompare(b.name));
				return send(res, 200, { dirs });
			}
			m = path.match(/^\/api\/projects\/([^/]+)$/);
			if (req.method === "GET" && m) {
				const p = store.project(m[1]);
				return p ? send(res, 200, displayProject(p)) : send(res, 404, { error: "unknown project" });
			}
			if (req.method === "POST" && m) {
				const p = store.project(m[1]);
				if (!p) return send(res, 404, { error: "unknown project" });
				const b = await body(req);
				const patch: Partial<Project> = {};
				if (b.status === "active" || b.status === "ignored") patch.status = b.status;
				if (typeof b.private === "boolean") patch.private = b.private;
				if (typeof b.name === "string" && b.name.trim()) patch.name = b.name.trim();
				// 停止追蹤:解除綁定;closeSpace = 一起關掉 herdr 的 space(使用者在確認框勾選)
				let closedSpace: string | undefined;
				if (patch.status === "ignored") {
					if (b.closeSpace === true && p.kind === "project") {
						const w = boundSpace(store, p);
						if (w) {
							const r = herdrCli(["workspace", "close", w.workspace_id]);
							if (r?.error) return send(res, 502, { error: tr("herdr 的 space 沒關成:{error}", { error: String(r.error.message ?? "").slice(0, 200) }) });
							closedSpace = w.label ?? w.workspace_id;
							for (const c of store.cards(p.id)) if (c.column === "running") store.updateCard(c.id, { column: "blocked", note: tr("停止追蹤時一起關掉了 space「{space}」,agent 已經停止。", { space: closedSpace }) });
						}
					}
					Object.assign(patch, { spaceId: undefined, spaceLabel: undefined, closedAt: undefined });
				}
				if (patch.status === "active") patch.closedAt = undefined;
				const updated = store.updateProject(p.id, patch);
				if (typeof b.goal === "string") store.updateState(p.id, { goal: b.goal });
				if ("private" in patch && updated.conversationId) await steward.syncModel(updated);
				// 改專案名稱時,綁定的 space 跟著改(除非是從 space 同步過來的)
				if (patch.name && !b.fromSpace) {
					const w = boundSpace(store, updated);
					if (w && w.label !== patch.name) {
						herdrCli(["workspace", "rename", w.workspace_id, patch.name]);
						store.updateProject(p.id, { spaceLabel: patch.name });
					}
				}
				return send(res, 200, { ...displayProject(store.project(p.id)!), closedSpace });
			}
			// 使用者自己建的工作卡(例如在編輯器選一段程式碼「建立工作卡」):一律進「提案」,等核准
			if (req.method === "POST" && path === "/api/cards") {
				const b = await body(req);
				const p = store.project(String(b.projectId ?? ""));
				if (!p || p.kind !== "project") return send(res, 404, { error: tr("找不到專案") });
				const title = String(b.title ?? "").trim();
				if (!title) return send(res, 400, { error: tr("請填標題") });
				return send(res, 200, store.addCard({ projectId: p.id, title, agent: chooseCardAgent(typeof b.agent === "string" ? b.agent : undefined, { available: dispatchableAgents(), defaultAgent: settings().cards.defaultAgent }).agent, instructions: String(b.instructions ?? ""), doneCriteria: String(b.doneCriteria ?? "完成上述要求並說明改了什麼") }));
			}
			// 資訊卡「在終端機看這個窗格」:用 terminalId 找(窗格搬過 space 也找得到)
			m = path.match(/^\/api\/cards\/([^/]+)\/focus$/);
			if (req.method === "POST" && m) {
				const card = store.card(m[1]);
				if (!card) return send(res, 404, { error: "unknown card" });
				const panes = listPanes() ?? [];
				const pane = panes.find((x) => card.terminalId && x.terminal_id === card.terminalId) ?? panes.find((x) => x.pane_id === card.paneId);
				if (!pane) return send(res, 404, { error: tr("這張卡的窗格已經不在了") });
				const r = pane.agent ? herdrCli(["agent", "focus", pane.pane_id]) : herdrCli(["tab", "focus", pane.tab_id]);
				if (r?.error) return send(res, 500, { error: String(r.error.message ?? tr("herdr 拒絕切換")) });
				currentCache.clear();
				return send(res, 200, { ok: true, pane: pane.pane_id });
			}
			// 工作卡追問:完成/卡住的卡接著問做這張卡的 agent;進行中的先排隊,這一輪做完再送
			m = path.match(/^\/api\/cards\/([^/]+)\/ask(?:\/([^/]+)\/(cancel|retry))?$/);
			if (req.method === "POST" && m) {
				try {
					const card = m[2]
						? m[3] === "cancel"
							? cancelQuestion(store, m[1], m[2])
							: retryQuestion(store, m[1], m[2])
						: askCard(store, m[1], String((await body(req)).text ?? ""));
					send(res, 200, card);
					// 能送就馬上送(要開新 agent 的話會等一下,先回應再送)
					if (m[3] !== "cancel") setImmediate(() => {
						try {
							watcher.sendFollowUps();
						} catch (e) {
							console.error("[followup] 送出失敗", e);
						}
					});
					return;
				} catch (e) {
					if (e instanceof FollowUpError) return send(res, e.status, { error: e.message });
					throw e;
				}
			}
			m = path.match(/^\/api\/cards\/([^/]+)\/move$/);
			if (req.method === "POST" && m) {
				const card = store.card(m[1]);
				if (!card) return send(res, 404, { error: "unknown card" });
				const { column } = await body(req);
				if (!MOVABLE.includes(column)) return send(res, 400, { error: "bad column" });
				const rule = moveRule(card.column, column);
				if (!rule.ok) return send(res, 409, { error: rule.reason, column: card.column });
				if (rule.action === "dispatch" || rule.action === "redispatch") {
					// 核准(提案→已核准)= 派工;卡住/完成→已核准 = 重新派工,把上次結果附進指示
					const previous = rule.action === "redispatch" ? { column: card.column, note: card.note, paneId: card.paneId } : undefined;
					store.updateCard(card.id, { column: "approved", note: previous ? tr("重新派工中…") : tr("派工中…"), paneId: undefined });
					send(res, 202, store.card(card.id));
					void startDispatch(card.id, previous);
					return;
				}
				const patch: Partial<Card> = { column };
				if (column === "proposed") Object.assign(patch, { paneId: undefined, note: tr("已退回,等待重新考慮") });
				if (column === "rejected") Object.assign(patch, { note: tr("不要了") });
				return send(res, 200, store.updateCard(card.id, patch));
			}
			m = path.match(/^\/api\/cards\/([^/]+)$/);
			if (req.method === "GET" && m) {
				const card = store.card(m[1]);
				return card ? send(res, 200, card) : send(res, 404, { error: "unknown card" });
			}
			if (req.method === "POST" && m) {
				const card = store.card(m[1]);
				if (!card) return send(res, 404, { error: "unknown card" });
				const b = await body(req);
				const patch: Record<string, string> = {};
				if (typeof b.agent === "string") {
					if (card.column === "running" || card.column === "approved") return send(res, 409, { error: tr("派工中或進行中的卡不能換 agent") });
					const id = agentIdOf(b.agent);
					if (!id || !dispatchableAgents().some((a) => a.id === id)) return send(res, 400, { error: tr("這台電腦沒有裝這個 agent") });
					patch.agent = id;
				}
				for (const k of ["title", "instructions", "doneCriteria", "note"]) if (typeof b[k] === "string") patch[k] = b[k];
				return send(res, 200, store.updateCard(card.id, patch));
			}
			// 網頁端診斷記錄(複製流程等),寫到 logs/client.log,上限 2MB
			if (req.method === "POST" && path === "/api/clientlog") {
				const b = await body(req).catch(() => ({}));
				const file = join(DATA_DIR, "logs", "client.log");
				mkdirSync(dirname(file), { recursive: true });
				let size = 0;
				try {
					size = fileStat(file).size;
				} catch {
					/* 還沒有檔案 */
				}
				if (size < 2_000_000) appendFileSync(file, `${new Date().toISOString()} ${req.socket.remoteAddress} ${header(req, "tailscale-user-login") ?? ""} ${JSON.stringify(b).slice(0, 2000)}\n`);
				return send(res, 204, "");
			}
			// 圈選提問「交給這個 agent」:先讓 herdr 切到那個 agent,網頁再把內容貼進終端機(不按 Enter)
			if (req.method === "POST" && path === "/api/snap/agent") {
				const auth = await authorizeTerminal(req);
				if (!auth.ok) return send(res, auth.status, { error: auth.reason });
				if (!auth.unlocked) return send(res, 401, { error: tr("已鎖定,請解鎖"), locked: true });
				const { pane } = await body(req);
				if (typeof pane !== "string" || !/^[\w:-]+$/.test(pane)) return send(res, 400, { error: tr("缺少窗格") });
				const r = herdrCli(["agent", "focus", pane]);
				if (r?.error) return send(res, 409, { error: String(r.error.message ?? tr("那個窗格已經不在了")).slice(0, 200) });
				return send(res, 200, { ok: true });
			}
			// 終端機貼圖片:存成檔案,回傳路徑讓網頁貼進終端機(和終端機同一套身分檢查)
			if (req.method === "POST" && path === "/api/terminal/paste-image") {
				const auth = await authorizeTerminal(req);
				if (!auth.ok) return send(res, auth.status, { error: auth.reason });
				if (!auth.unlocked) return send(res, 401, { error: tr("已鎖定,請解鎖"), locked: true });
				try {
					return send(res, 200, { path: await savePastedImage(req, header(req, "content-type") ?? "") });
				} catch (e) {
					if (e instanceof PasteError) return send(res, e.status, { error: e.message });
					throw e;
				}
			}
			// 終端機:讓 herdr 跳到這個專案所在的 space(沒有就不動)
			if (req.method === "POST" && path === "/api/terminal/focus") {
				const { project, create } = await body(req);
				const p = store.project(project);
				if (!p || p.kind !== "project") return send(res, 404, { error: "unknown project" });
				currentCache.clear(); // 跳完馬上查要拿到新位置
				return send(res, 200, focusProject(store, p, { create: create !== false }));
			}
			// ---------- 支線 ----------
			if (path === "/api/branch" || path.startsWith("/api/branch/")) {
				try {
					// 開支線:指定窗格(指令列帶 HERDR_PANE_ID)或用 herdr 目前焦點的窗格(網頁)
					if (req.method === "POST" && path === "/api/branch") {
						const b = await body(req);
						const panes = listPanes() ?? [];
						let pane: string | undefined = b.pane || undefined;
						let workspace: string | undefined = b.workspace || undefined;
						// 指令列沒指定窗格(用環境變數):先認出真的是從哪個窗格來的;認不出來(窗格搬過 space)就用呼叫的資料夾所屬專案的 space
						if (b.fromEnv) {
							const real = callerPane(store, { pane, session: b.session || undefined, cwd: b.cwd || undefined }, panes);
							pane = real?.pane_id;
							if (real) workspace = real.workspace_id;
							else {
								const p = b.cwd ? resolveProject(store, String(b.cwd)) : undefined;
								workspace = p?.kind === "project" ? boundSpace(store, p)?.workspace_id : undefined;
								if (!workspace) throw new BranchError(tr("認不出你在哪個窗格(窗格可能被搬過 space,herdr 記的位置過期了),請指定窗格 ID:steward branch <窗格>"));
							}
						}
						const main = pickMainPane({ pane, workspace }, panes);
						const branch = openBranch(store, main.pane_id, { here: !!b.here });
						currentCache.clear();
						return send(res, 200, { branch });
					}
					// 這個窗格是不是支線
					if (req.method === "GET" && path === "/api/branch/at") {
						const id = url.searchParams.get("pane") ?? "";
						const panes = listPanes() ?? [];
						// 用環境變數來的(帶了 session / cwd):先認出真的窗格
						const session = url.searchParams.get("session") ?? undefined;
						const cwd = url.searchParams.get("cwd") ?? undefined;
						const pane = session || cwd ? callerPane(store, { pane: id, session, cwd }, panes) : panes.find((x) => x.pane_id === id);
						const branch = pane ? store.branchOfPane(pane) : undefined;
						return branch ? send(res, 200, { branch }) : send(res, 404, { error: tr("這個窗格不是支線") });
					}
					const mb = path.match(/^\/api\/branch\/([0-9a-f]{8})\/(draft|handoff|close)$/);
					if (mb && req.method === "POST") {
						const [, id, action] = mb;
						if (action === "draft") return send(res, 200, { draft: await draftHandoff(store, steward, id) });
						if (action === "handoff") {
							const b = await body(req);
							const text = typeof b.text === "string" ? b.text : (store.branch(id)?.draft ?? "");
							const branch = queueHandoff(store, id, text, (paneId) => watcher.expectWork.add(paneId));
							currentCache.clear();
							return send(res, 200, { branch, status: branch.handoff?.status, note: branch.handoff?.note });
						}
						const cb = await body(req);
						closeBranch(store, id, { removeWorktree: !!cb.removeWorktree });
						currentCache.clear();
						return send(res, 200, { ok: true });
					}
					return send(res, 404, { error: "not found" });
				} catch (e) {
					if (e instanceof BranchError) return send(res, 400, { error: e.message });
					return send(res, 500, { error: String((e as Error).message ?? e).slice(0, 300) });
				}
			}
			// ---------- iPhone app 推播(見 apns.ts) ----------
			if (path.startsWith("/api/push/")) {
				if (req.method === "GET" && path === "/api/push/status") {
					const mode = pushMode();
					return send(res, 200, { mode, configured: mode !== "none", devices: listDevices().map(({ name, platform, env, key, addedAt, token }) => ({ name, platform, env, encrypted: !!key, addedAt, token: `${token.slice(0, 8)}…` })) });
				}
				if (req.method === "POST" && path === "/api/push/register") {
					const b = await body(req);
					const { platform = "ios", key } = b;
					try {
						const d = registerDevice(String(b.token ?? ""), String(b.env ?? ""), b.name ? String(b.name) : undefined, platform, key);
						return send(res, 200, { ok: true, env: d.env, configured: pushMode() !== "none" });
					} catch (e) {
						return send(res, 400, { error: (e as Error).message });
					}
				}
				if (req.method === "POST" && path === "/api/push/unregister") {
					unregisterDevice(String((await body(req)).token ?? ""));
					return send(res, 200, { ok: true });
				}
				if (req.method === "POST" && path === "/api/push/test") {
					if (pushMode() === "none") return send(res, 400, { error: tr("還沒設定推播:沒有推播中繼也沒有 APNs 金鑰") });
					const token = String((await body(req)).token ?? "");
					const ok = await pushAll({ title: tr("🔔 專案管家測試推播"), body: tr("設定成功:提案、工作卡卡住、工作完成會推到這支 iPhone。") }, token || undefined);
					return send(res, ok ? 200 : 502, ok ? { ok: true } : { error: tr("推播沒送出去,看管家的紀錄(steward.log)") });
				}
				return send(res, 404, { error: "not found" });
			}
			if (req.method === "GET" && path === "/api/plugins") return send(res, 200, { latex: pluginEnabled("latex"), notebook: pluginEnabled("notebook"), office: pluginEnabled("office") });
			if (req.method === "GET" && path === "/api/code-prefs") {
				const { autoFetch, autoFetchMinutes } = settings().code;
				return send(res, 200, { autoFetch, autoFetchMinutes });
			}
			if (req.method === "PUT" && path === "/api/code-prefs") {
				const { autoFetch } = await body(req);
				if (!["ask", "on", "off"].includes(autoFetch)) return send(res, 400, { error: tr("自動抓取的設定值不對") });
				const { code } = updateSettings({ code: { autoFetch } });
				return send(res, 200, { autoFetch: code.autoFetch, autoFetchMinutes: code.autoFetchMinutes });
			}
			if (req.method === "GET" && path === "/api/agents") return send(res, 200, { agents: dispatchableAgents() });
			if (req.method === "GET" && path === "/api/connection") return send(res, 200, await connectionStatus(req));
			if (req.method === "GET" && path === "/api/terminal/current") return send(res, 200, terminalCurrent(url.searchParams.get("space") || undefined));
			// 三個頁面共用的「目前專案」
			if (req.method === "GET" && path === "/api/current") return send(res, 200, getCurrent() ?? {});
			if (req.method === "PUT" && path === "/api/current") {
				const b = await body(req);
				const p = store.project(String(b.project ?? ""));
				if (!p) return send(res, 404, { error: "unknown project" });
				return send(res, 200, putCurrent(p.id, String(b.source ?? "")));
			}
			if (req.method === "GET" && path === "/api/health") {
				// 沒登入只回「活著」與執行模式;用量、窗格狀態要登入才看得到
				const mode = process.env.STEWARD_DESKTOP === "1" ? "desktop" : "service";
				if (!(await authorize(req)).ok) return send(res, 200, { ok: true, mode });
				const usage = await steward.usage().catch(() => undefined);
				const watchedCards = await steward.watchedCards().catch(() => undefined);
				const patrol = await steward.patrolStatus().catch(() => undefined);
				return send(res, 200, { ok: true, mode, usage, watchedCards, patrol, watcher: watcher.status(), integrity: integrityStatus() });
			}
			// 手動觸發:立刻整理某個窗格的新內容(除錯、或使用者想馬上更新時用)
			if (req.method === "POST" && path === "/api/ingest") {
				const { pane } = await body(req);
				const target = (listPanes() ?? []).find((p) => p.pane_id === pane);
				if (!target?.agent) return send(res, 404, { error: tr("找不到這個 agent 窗格") });
				const answer = await watcher.report(target);
				return send(res, 200, { answer: answer ?? tr("(沒有新內容)") });
			}
			return send(res, 404, { error: "not found" });
		} catch (e) {
			console.error("[server]", e);
			if (!res.headersSent) send(res, 500, { error: String(e) });
		}
	};

	// HTTP 與 WebSocket 都依 ttyd.json 轉接,只帶轉接層指定的認證標頭。
	// ttyd 的認證值保持簡短,完整身分只寫在管家記錄裡。
	const TTYD_USER_TOKEN = "steward";
	const upstreamHeaders = (req: IncomingMessage, authHeader: string) => {
		const h: Record<string, string | string[] | undefined> = { ...req.headers };
		for (const name of Object.keys(h)) if (name.startsWith("x-steward-") || name === "authorization") delete h[name];
		h[authHeader] = TTYD_USER_TOKEN;
		return h;
	};
	const terminalUnavailable = () => tr("終端機服務沒有在跑({hint})", { hint: process.platform === "win32" ? tr("工作排程器裡的「{name}」", { name: SERVICE.terminal }) : serviceHint("terminal") });
	const proxyHttp = (req: IncomingMessage, res: ServerResponse) => {
		proxyHttpInner(req, res).catch((e) => {
			console.error("[terminal] 轉接失敗", e);
			if (!res.headersSent) send(res, 502, tr("終端機轉接失敗"), "text/plain; charset=utf-8");
			else res.destroy();
		});
	};
	const proxyHttpInner = async (req: IncomingMessage, res: ServerResponse) => {
		const invalid = requestError(req);
		if (invalid) return send(res, invalid.status, { error: invalid.error });
		const auth = await authorizeTerminal(req);
		if (!auth.ok) {
			const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
				res.writeHead(auth.status, headers);
			res.end(auth.reason);
			console.error(new Date().toISOString(), "[terminal] 擋下", req.socket.remoteAddress, auth.reason);
			return;
		}
		if (!auth.unlocked) return send(res, 401, { error: tr("已鎖定,請解鎖"), locked: true });
		const endpoint = terminalEndpoint();
		if (!endpoint) return send(res, 502, terminalUnavailable(), "text/plain; charset=utf-8");
		const target = endpoint.socket ? { socketPath: endpoint.socket } : { host: "127.0.0.1", port: endpoint.port };
		const up = httpRequest({ ...target, method: req.method, path: req.url, headers: upstreamHeaders(req, endpoint.header) }, (r) => {
			res.writeHead(r.statusCode ?? 502, r.headers);
			r.pipe(res);
		});
		up.on("error", () => send(res, 502, terminalUnavailable(), "text/plain; charset=utf-8"));
		req.pipe(up);
	};
	const proxyUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		proxyUpgradeInner(req, socket, head).catch((e) => {
			console.error("[terminal] WebSocket 轉接失敗", e);
			socket.destroy();
		});
	};
	const proxyUpgradeInner = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		if (!req.url?.startsWith("/terminal/")) return socket.destroy();
		const invalid = requestError(req, true);
		if (invalid) return socket.end(`HTTP/1.1 ${invalid.status} ${invalid.status === 421 ? "Misdirected Request" : "Forbidden"}\r\nconnection: close\r\n\r\n`);
		const auth = await authorizeTerminal(req);
		if (!auth.ok) {
			socket.end(`HTTP/1.1 ${auth.status} ${auth.status === 401 ? "Unauthorized" : "Forbidden"}\r\nconnection: close\r\n\r\n`);
			return;
		}
		if (!auth.unlocked) return socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
		const endpoint = terminalEndpoint();
		if (!endpoint) return socket.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n");
		const target = endpoint.socket ? { path: endpoint.socket } : { host: "127.0.0.1", port: endpoint.port! };
		const up = netConnect(target, () => {
			console.log(new Date().toISOString(), "[terminal] 連線", auth.user);
		});
		bridgeTerminalSocket(socket, head, up, req, TTYD_USER_TOKEN, endpoint.header);
	};

	// 區網存取開啟:聽所有網路介面(區網的人要用密碼登入);否則只聽設定的位址(本機 + tailnet IP)
	const lan = settings().access.lan.enabled;
	const hosts = lan && !process.env.STEWARD_HOSTS ? ["0.0.0.0"] : HOSTS;
	const listening = new Map<string, Server>();
	let integrityTimer: ReturnType<typeof setTimeout> | undefined;
	let resolvingPorts = false;
	for (const host of hosts) {
		const server = createServer((req, res) => (req.url === "/terminal" || req.url?.startsWith("/terminal/") ? proxyHttp(req, res) : handler(req, res).catch((e) => {
			// handler 外漏的錯誤只記錄並回 500,服務繼續跑
			console.error("[server]", e);
			if (!res.headersSent) send(res, 500, { error: "internal error" });
			else res.destroy();
		})));
		listening.set(host, server);
		server.on("upgrade", proxyUpgrade);
		server.on("error", async (e) => {
			console.error(`[server] 綁定 ${host}:${PORT} 失敗:${e.message}`);
			if (!("code" in e) || e.code !== "EADDRINUSE" || host !== "127.0.0.1" || process.env.STEWARD_DESKTOP === "1" || process.env.STEWARD_PORT !== undefined || resolvingPorts) return;
			resolvingPorts = true;
			try {
				const result = await resolvePorts();
				if (result.changed) {
					console.error("[server]", tr("埠號已改為 {port},服務將以新埠重新啟動", { port: result.port }));
					if (options.onPortChange) options.onPortChange();
					else process.exit(75);
				} else if (result.conflict !== null) {
					console.error("[server]", tr("埠 {port} 被另一個帳號占用;已啟用遠端存取,不能自動換埠", { port: result.conflict }));
				}
			} catch (error) {
				console.error("[server]", tr("無法檢查替代埠:{error}", { error: error instanceof Error ? error.message : String(error) }));
			}
		});
		server.listen(PORT, host, () => {
			console.log(`[server] http://${host}:${PORT}`);
			if (!integrityTimer) integrityTimer = setTimeout(async () => {
				const result = await checkIntegrity();
				if (result.status === "modified") console.warn(`[integrity] Program files differ: changed=${result.counts.changed}, missing=${result.counts.missing}, added=${result.counts.added}`);
			}, 5000).unref();
		});
	}
	if (!lan && !process.env.STEWARD_HOSTS) onSettingsChange((s) => {
		if (s.access.lan.enabled) return;
		for (const [host, server] of listening) {
			if (host !== "127.0.0.1" && !s.server.hosts.includes(host)) {
				server.close();
				listening.delete(host);
				console.log(`[server] 不再聽 ${host}:${PORT}`);
			}
		}
	});
	return async () => {
		offChatChange();
		offChatAppend();
		clearInterval(moshReaper);
		clearTimeout(integrityTimer);
		for (const client of clients) client.end();
		await Promise.all([...listening.values()].map((server) => new Promise<void>((done) => server.close(() => done()))));
	};
}
