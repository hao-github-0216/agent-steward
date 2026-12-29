// 檢查 GitHub 上的最新版本
import { tr } from "./i18n.ts";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { APP_DIR } from "./agents.ts";
import { integrityStatus } from "./integrity.ts";
import { DATA_DIR } from "./settings.ts";
import { pathInside } from "./platform.ts";

export const REPO = process.env.STEWARD_REPO ?? "hao-github-0216/agent-steward";

/** 目前裝的版本:release 標籤(v1.2.3)、main,或開發版的 commit */
export function currentVersion(): string {
	try { return readFileSync(join(APP_DIR, "REVISION"), "utf8").trim(); } catch { return "dev"; }
}
const isRelease = (v: string) => /^v\d+(\.\d+)*/.test(v);
function newer(a: string, b: string): boolean {
	const p = (v: string) => v.replace(/^v/, "").split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
	const x = p(a), y = p(b);
	for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
	return false;
}

let cache: { at: number; latest: string; url: string; notes: string } | undefined;
export type DesktopUpdate = { state: "idle" | "downloading" | "ready"; version?: string };
export interface UpdateInfo { current: string; latest?: string; hasUpdate: boolean; dev: boolean; url?: string; notes?: string; error?: string; desktop: boolean; desktopUpdate?: DesktopUpdate; downloadUrl: string; releaseUrl: string; integrity: ReturnType<typeof integrityStatus> }

/** 從桌面狀態讀取下載進度,只接受資料目錄內的更新檔。 */
function desktopUpdateInfo(): { desktopUpdate: DesktopUpdate; notes?: string } {
	try {
		const state = JSON.parse(readFileSync(join(DATA_DIR, "desktop-state.json"), "utf8"));
		const pending = state?.pendingUpdate;
		if (pending && typeof pending.version === "string" && pending.version && typeof pending.file === "string" && pending.file
			&& !isAbsolute(pending.file) && !win32.isAbsolute(pending.file) && !pending.file.split(/[\\/]/).includes("..")) {
			try {
				const file = resolve(DATA_DIR, pending.file);
				if (pathInside(file, DATA_DIR) && pathInside(realpathSync(file), realpathSync(DATA_DIR)) && statSync(file).isFile()) {
					return { desktopUpdate: { state: "ready", version: pending.version }, notes: typeof pending.notes === "string" ? pending.notes.slice(0, 4000) : "" };
				}
			} catch { /* 更新檔不存在時繼續檢查下載進度。 */ }
		}
		const downloading = state?.updateDownloading;
		const now = Date.now() / 1000;
		if (downloading && typeof downloading.version === "string" && downloading.version && typeof downloading.startedAt === "number"
			&& downloading.startedAt <= now && now - downloading.startedAt < 30 * 60) {
			return { desktopUpdate: { state: "downloading", version: downloading.version } };
		}
	} catch { /* 無法讀取桌面狀態時視為閒置。 */ }
	return { desktopUpdate: { state: "idle" } };
}

export async function checkUpdate(force = false): Promise<UpdateInfo> {
	const current = currentVersion();
	const dev = !isRelease(current);
	const mode = () => ({ desktop: process.env.STEWARD_DESKTOP === "1", downloadUrl: `https://github.com/${REPO}/releases/latest`, releaseUrl: current.startsWith("v") ? `https://github.com/${REPO}/releases/tag/${encodeURIComponent(current)}` : `https://github.com/${REPO}/releases/latest`, integrity: integrityStatus(), ...(process.env.STEWARD_DESKTOP === "1" ? desktopUpdateInfo() : {}) });
	try {
		if (force || !cache || Date.now() - cache.at > 3600_000) {
			const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: "application/vnd.github+json", "user-agent": "agent-steward" }, signal: AbortSignal.timeout(10_000) });
			if (r.status === 404) return { ...mode(), current, dev, hasUpdate: false, error: tr("還沒有發布任何版本") };
			if (!r.ok) throw new Error(tr("GitHub 回應 {status}", { status: r.status }));
			const j = (await r.json()) as { tag_name: string; html_url: string; body?: string };
			cache = { at: Date.now(), latest: j.tag_name, url: j.html_url, notes: (j.body ?? "").slice(0, 2000) };
		}
		return { current, dev, latest: cache.latest, url: cache.url, notes: cache.notes, hasUpdate: !dev && newer(cache.latest, current), ...mode() };
	} catch (e) {
		return { ...mode(), current, dev, hasUpdate: false, error: tr("查不到最新版本:{error}", { error: (e as Error).message }) };
	}
}
