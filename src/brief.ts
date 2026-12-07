// 開場簡報:直接從狀態檔組出來,不呼叫模型,所以 hook 裡也能瞬間回應。
import { tr } from "./i18n.ts";
import { displayProject } from "./projects.ts";
import { settings } from "./settings.ts";
import type { Project, Store } from "./store.ts";

export const ago = (iso?: string) => {
	if (!iso) return "";
	const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
	if (m < 60) return tr("{n} 分鐘前", { n: m });
	if (m < 60 * 24) return tr("{n} 小時前", { n: Math.round(m / 60) });
	return tr("{n} 天前", { n: Math.round(m / 1440) });
};

export function brief(store: Store, p: Project, opts: { recent?: number } = {}): string {
	const s = p.state;
	const cards = store.cards(p.id).filter((c) => ["proposed", "approved", "running", "blocked"].includes(c.column));
	const lines: string[] = [];
	lines.push(tr("# 專案管家簡報:{name}{root}", { name: displayProject(p).name, root: p.kind === "project" ? `(${p.root})` : "" }));
	if (!s.updatedAt && !cards.length) {
		lines.push(tr("管家還沒有這個專案的紀錄。收工後它會自動從對話記錄整理進度。"));
		return lines.join("\n");
	}
	if (s.goal) lines.push(tr("**目標**:{goal}", { goal: s.goal }));
	if (s.progress) lines.push(tr("**目前進度**(更新於 {time}):{progress}", { time: ago(s.updatedAt), progress: s.progress }));
	const list = (title: string, items: string[]) => {
		if (items.length) lines.push(`**${title}**\n${items.map((i) => `- ${i}`).join("\n")}`);
	};
	list(tr("下一步"), s.nextSteps);
	list(tr("卡住的地方"), s.blockers);
	list(tr("重要決定"), s.decisions.slice(-8));
	if (settings().verification.rules && p.kind === "project") {
		lines.push([
			`**${tr("驗證規則")}**`,
			`- ${tr("改完程式要拿出證據再說完成:能做端對端測試(真的啟動程式,用真實請求或操作跑一次)就做,單元測試不能取代它。")}`,
			`- ${tr("不可以為了過關而刪測試、放寬斷言或加 skip;時好時壞的測試不准用重跑或 sleep 處理。")}`,
			`- ${tr("同一個問題修三輪沒過就停下來,回報錯誤輸出、試過的修法和需要人決定的事。")}`,
			`- ${tr("commit 訊息最後加一行 `Verified-by:`,寫怎麼驗證的(例如 `Verified-by: e2e(實際跑過登入流程) + unit`);沒驗證就寫 `Verified-by: none(原因)`。")}`,
		].join("\n"));
	}
	if (settings().verification.track && p.verify && p.verify.total > 0) {
		lines.push(tr("最近 {total} 個 commit:{verified} 個附了驗證證據,{none} 個標明沒驗證,{missing} 個沒標註。", { total: p.verify.total, verified: p.verify.verified, none: p.verify.none, missing: p.verify.missing }));
	}
	if (cards.length) {
		const col: Record<string, string> = { proposed: tr("待核准"), approved: tr("已核准"), running: tr("進行中"), blocked: tr("卡住") };
		lines.push(tr("**工作卡**\n{cards}", { cards: cards.map((c) => `- [${c.id}] ${col[c.column]}:${c.title}(${c.agent}${c.paneId ? ` @ ${c.paneId}` : ""})${c.note ? `|${c.note}` : ""}`).join("\n") }));
	}
	const recent = s.recent.slice(0, opts.recent ?? 4);
	if (recent.length) lines.push(tr("**最近的工作**\n{recent}", { recent: recent.map((r) => `- ${ago(r.at)} ${r.agent}:${r.summary}`).join("\n") }));
	lines.push(tr("(要問細節可用 `steward ask \"…\"`;做完一段落管家會自動記錄,不必手動回報。)"));
	return lines.join("\n\n");
}
