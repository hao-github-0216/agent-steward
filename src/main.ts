// 管家常駐程式進入點(launchd 啟動)。
import { tr } from "./i18n.ts";
import { chmodSync } from "node:fs";
import { DATA_DIR, STORE_PATH } from "./config.ts";
import { justAnswered } from "./followup.ts";
import { startHerdrServer } from "./herdr.ts";
import { notify } from "./notify.ts";
import { pushText } from "./privacy.ts";
import { cleanupPendingProjects, ensureSpecial, MISC_ROOT, OVERVIEW_ROOT } from "./projects.ts";
import { startServer } from "./server.ts";
import { Steward } from "./steward.ts";
import { Store } from "./store.ts";
import { Watcher } from "./watcher.ts";
import { setBadgeSource } from "./apns.ts";
import { publicUrl } from "./config.ts";
import { settings } from "./settings.ts";

// 第一次執行時建立設定檔(從這台電腦偵測 Tailscale、pi、Hermes)
settings();
// 專案資料、對話與紀錄只給本人看,同一台電腦的其他帳號不能直接讀檔
if (process.platform !== "win32") chmodSync(DATA_DIR, 0o700);

// 診斷:記錄模型請求在網路層失敗的真正原因(OpenAI SDK 只回 "Connection error.")
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
	try {
		return await realFetch(input, init);
	} catch (e) {
		const err = e as { message?: string; cause?: { code?: string; message?: string } };
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		console.error(new Date().toISOString(), "[fetch] 失敗", url.slice(0, 80), err.message, "|", err.cause?.code, err.cause?.message);
		throw e;
	}
}) as typeof fetch;

// 建立專案、派工都要靠 herdr server:沒開就先啟動
if (startHerdrServer()) console.log("[herdr] server started");

const store = new Store(STORE_PATH);
cleanupPendingProjects(store);
ensureSpecial(store, MISC_ROOT);
ensureSpecial(store, OVERVIEW_ROOT);

// 推播裡附的看板網址(設定頁可改;Tailscale serve 的 https 網址會自動偵測)
const boardUrl = () => publicUrl();

const steward = new Steward({
	store,
	onCardProposed: (card, project) => {
		// 隱私專案本來就不能提案;這裡再擋一次,萬一哪天開放了也不會把內容推出去
		void notify(pushText(project, tr("🗂 專案管家提案({project})\n{title}\n→ 交給 {agent}\n完成標準:{criteria}\n\n到看板核准:{url}", { project: project.name, title: card.title, agent: card.agent, criteria: card.doneCriteria, url: boardUrl() }), tr("🔒 有一個隱私專案的提案等你核准\n\n{url}", { url: boardUrl() })), { projectId: project.id, category: "proposal", cardId: card.id });
	},
});
await steward.open();

// 卡片被標成卡住時推播;派出去的工作做完了只推 iPhone app(其他管道維持原本的量)
// 隱私專案只推通用文字,不帶專案名、卡片標題、說明或回覆
const idsIn = (col: string) => new Set(store.cards().filter((c) => c.column === col).map((c) => c.id));
let lastBlocked = idsIn("blocked");
let lastDone = idsIn("done");
store.onChange((what) => {
	if (what !== "cards") return;
	const now = idsIn("blocked");
	for (const id of now) {
		if (lastBlocked.has(id)) continue;
		const c = store.card(id)!;
		const p = store.project(c.projectId);
		void notify(pushText(p, tr("⚠️ 工作卡卡住({project})\n{title}\n{note}\n\n{url}", { project: p?.name ?? "?", title: c.title, note: c.note ?? "", url: boardUrl() }), tr("🔒 有一個隱私專案的工作卡卡住,請到看板查看\n\n{url}", { url: boardUrl() })), { projectId: c.projectId, category: "blocked", cardId: c.id });
	}
	lastBlocked = now;
	const done = idsIn("done");
	for (const id of done) {
		if (lastDone.has(id)) continue;
		const c = store.card(id)!;
		if (!c.paneId) continue; // 沒派出去過(例如直接拖到完成)就不吵
		const p = store.project(c.projectId);
		// 追問有回覆:推回覆的開頭
		const reply = justAnswered(c) ? c.thread!.at(-1)!.text : undefined;
		void notify(reply ? pushText(p, tr("💬 追問有回覆({project})\n{title}\n{reply}", { project: p?.name ?? "?", title: c.title, reply: reply.slice(0, 300) }), tr("🔒 有一個隱私專案的追問有回覆")) : pushText(p, tr("✅ 工作完成({project})\n{title}\n{note}", { project: p?.name ?? "?", title: c.title, note: (c.note ?? "").slice(0, 300) }), tr("🔒 有一個隱私專案的工作完成了")), { projectId: c.projectId, cardId: c.id, openPane: true, iphoneOnly: true });
	}
	lastDone = done;
});

// 總覽:跨專案提醒(規則判斷,不呼叫模型),一天最多推一次
// 隱私專案的卡片和卡點不逐條列出,只合計一行
const DAY = 86_400_000;
let lastDigestDay = "";
function digest(): void {
	const today = new Date().toISOString().slice(0, 10);
	if (today === lastDigestDay) return;
	const now = Date.now();
	const age = (iso?: string) => (iso ? now - Date.parse(iso) : Infinity);
	const lines: string[] = [];
	let hidden = 0;
	const add = (priv: boolean | undefined, line: string) => { if (priv) hidden++; else lines.push(line); };
	for (const c of store.cards()) {
		const proj = store.project(c.projectId);
		const p = proj?.name ?? "?";
		if (c.column === "blocked" && age(c.updatedAt) > DAY) add(proj?.private, tr("⚠️ {project}:「{title}」卡住 {days} 天", { project: p, title: c.title, days: Math.floor(age(c.updatedAt) / DAY) }));
		if (c.column === "proposed" && age(c.createdAt) > 2 * DAY) add(proj?.private, tr("🗂 {project}:提案「{title}」等核准 {days} 天", { project: p, title: c.title, days: Math.floor(age(c.createdAt) / DAY) }));
	}
	for (const p of store.projects()) {
		if (p.kind !== "project" || p.status !== "active" || !p.state.blockers.length) continue;
		const idle = age(p.lastActivityAt ?? p.state.updatedAt);
		if (idle > 3 * DAY && idle < 30 * DAY) add(p.private, tr("⏸ {project}:{days} 天沒進展,卡在「{blocker}」", { project: p.name, days: Math.floor(idle / DAY), blocker: p.state.blockers[0] }));
	}
	if (!lines.length && !hidden) return;
	lastDigestDay = today;
	const shown = lines.slice(0, 12);
	if (hidden) shown.push(tr("🔒 隱私專案有 {n} 項待處理", { n: hidden }));
	void notify(tr("📋 專案管家每日提醒\n{items}\n\n{url}", { items: shown.join("\n"), url: boardUrl() }));
}
setInterval(digest, 6 * 3_600_000);
setTimeout(digest, 60_000);

const watcher = new Watcher(store, steward);
setBadgeSource(() => {
	const a = watcher.attention();
	return a.waiting + a.blocked;
});
watcher.start();
const stopServer = startServer(store, steward, watcher, { onPortChange: () => { void shutdown(75); } });

const desktop = process.env.STEWARD_DESKTOP === "1";
let shuttingDown = false;
const shutdown = async (exitCode = 0) => {
	if (shuttingDown) return;
	shuttingDown = true;
	if (desktop || exitCode === 75) setTimeout(() => process.exit(exitCode), 3000);
	watcher.stop();
	await Promise.all([desktop || exitCode === 75 ? stopServer() : undefined, steward.close().catch(() => undefined)]);
	process.exit(exitCode);
};
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
if (desktop) {
	process.stdin.once("end", () => { void shutdown(); });
	process.stdin.once("close", () => { void shutdown(); });
	process.stdin.resume();
}
