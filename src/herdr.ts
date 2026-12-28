// herdr 的薄包裝:用 CLI(HERDR_BIN_PATH 或 PATH 上的 herdr)。
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { herdrBin, outliveService } from "./platform.ts";

const BIN = herdrBin();

export function herdrCli(args: string[], timeoutMs = 8000): any {
	try {
		const out = execFileSync(BIN, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
		try {
			return JSON.parse(out);
		} catch {
			return out;
		}
	} catch (e: any) {
		// herdr 失敗時有時把 JSON 錯誤寫在 stderr
		const out = e?.stdout?.toString?.().trim() || e?.stderr?.toString?.().trim();
		try {
			return out ? JSON.parse(out) : { error: { message: String(e?.message ?? e) } };
		} catch {
			return { error: { message: String(e?.message ?? e) } };
		}
	}
}

/** 啟動 herdr server 要用的指令與環境變數(server 開的每個窗格都會繼承這些變數) */
export function herdrServerLaunch(source: NodeJS.ProcessEnv = process.env, platform: string = process.platform): { cmd: string; args: string[]; env: NodeJS.ProcessEnv } {
	const env: NodeJS.ProcessEnv = { ...source, COLORTERM: "truecolor" };
	for (const key of Object.keys(env)) {
		// 窗格編號這類變數會讓 herdr 以為自己被巢狀執行;連線點要留著,才會開在剛才檢查的那個位置
		if (key.startsWith("HERDR_") && key !== "HERDR_SOCKET_PATH") delete env[key];
	}
	// 桌面 App 的登入 token 只給管家用,不能流到窗格裡
	delete env.STEWARD_DESKTOP;
	delete env.STEWARD_DESKTOP_TOKEN;
	return { ...outliveService(BIN, ["server"], source, platform), env };
}

/**
 * herdr server 沒開就在背景啟動它,回傳這次有沒有去啟動。管家結束後 server 會繼續跑。
 * 只有 herdr 明確回報「沒有 server」才啟動;同時有別人啟動也沒關係,第二個 server 會自己退出。
 */
export function startHerdrServer(): boolean {
	if (herdrCli(["workspace", "list"])?.error?.code !== "server_not_running") return false;
	const { cmd, args, env } = herdrServerLaunch();
	const child = spawn(cmd, args, { env, cwd: homedir(), detached: true, stdio: "ignore", windowsHide: true });
	child.once("error", (error) => console.error("[herdr] server 啟動失敗", error));
	child.once("exit", (code) => { if (code) console.error(`[herdr] server 已結束,代碼 ${code}`); });
	child.unref();
	return true;
}

/** 要用 space 之前呼叫:server 沒開就啟動,並等到它能回應(最多 5 秒;它會先還原上次的 space) */
export function ensureHerdrServer(): void {
	if (!startHerdrServer()) return;
	const end = Date.now() + 5000;
	while (Date.now() < end) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		if (!herdrCli(["workspace", "list"], 2000)?.error) return;
	}
}

export interface HerdrPane {
	pane_id: string;
	terminal_id?: string;
	tab_id: string;
	workspace_id: string;
	cwd?: string;
	foreground_cwd?: string;
	agent?: string;
	agent_status?: string;
	agent_session?: { agent: string; kind?: string; value?: string } | null;
	focused?: boolean;
}

export function listPanes(): HerdrPane[] | undefined {
	const res = herdrCli(["pane", "list"]);
	return res?.result?.panes;
}

export interface HerdrWorkspace {
	workspace_id: string;
	label?: string;
	/** 「最近有操作的那個畫面」正在看這個 workspace(herdr 0.9 起每個畫面各看各的) */
	focused?: boolean;
	active_tab_id?: string;
}

export function listWorkspaces(): HerdrWorkspace[] {
	return herdrCli(["workspace", "list"])?.result?.workspaces ?? [];
}
