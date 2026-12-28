// 網頁終端機由 /terminal/ 轉接;Unix 只聽私人 socket,Windows 使用每次啟動產生的秘密標頭。
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { tr } from "./i18n.ts";
import { herdrBin, ttydBin } from "./platform.ts";
import { DATA_DIR, settings } from "./settings.ts";

const windows = process.platform === "win32";
const port = Number(process.env.STEWARD_TERMINAL_PORT ?? settings().server.terminalPort);
const runDir = join(DATA_DIR, "run");
mkdirSync(runDir, { recursive: true, mode: 0o700 });
if (!windows) chmodSync(runDir, 0o700);
let temporaryDir: string | undefined;
let socket = join(runDir, "ttyd.sock");
if (!windows && Buffer.byteLength(socket) > 100) {
	temporaryDir = mkdtempSync(join(tmpdir(), "st-"));
	chmodSync(temporaryDir, 0o700);
	socket = join(temporaryDir, "ttyd.sock");
}
if (!windows) rmSync(socket, { force: true });
const authHeader = windows ? `X-Steward-${randomBytes(16).toString("hex")}` : "X-Steward-User";
const endpoint = windows ? { port, header: authHeader } : { socket };
const infoFile = join(runDir, "ttyd.json");
const pidFile = join(runDir, "ttyd.pid");
const infoTmp = `${infoFile}.${process.pid}.tmp`;
const env: NodeJS.ProcessEnv = { ...process.env, COLORTERM: "truecolor" };
// 從 herdr 裡啟動時會帶 HERDR_* 變數,herdr 會以為自己被巢狀執行而拒絕啟動
for (const k of Object.keys(env)) if (k.startsWith("HERDR_")) delete env[k];
// herdr 預設把複製的文字寫到「主機」的剪貼簿;網頁版要改用 OSC 52 交給瀏覽器(看板網頁會接住)。
// herdr 只在 SSH / VS Code 遠端時改用 OSC 52,這個變數只影響那個判斷,而且只設在 herdr 畫面這個程序。
env.VSCODE_IPC_HOOK_CLI = "steward-web-terminal";

const args = [
	...(windows ? ["--interface", "127.0.0.1", "--port", String(port)] : ["--interface", socket]),
	"--base-path", "/terminal", "--writable", "--auth-header", authHeader,
	"--client-option", "fontSize=15",
	"--client-option", process.platform === "win32" ? "fontFamily=Cascadia Mono, Consolas, monospace" : "fontFamily=Menlo, monospace",
	"--client-option", "lineHeight=1.15",
	"--client-option", "disableLeaveAlert=true",
	"--client-option", "macOptionClickForcesSelection=true",
	"--client-option", "titleFixed=herdr",
	"--client-option", 'theme={"background":"#1d2021","foreground":"#ebdbb2","cursor":"#ebdbb2"}',
	herdrBin(),
];
const exe = ttydBin();
const child = spawn(exe, args, { env, stdio: windows ? ["ignore", "pipe", "pipe"] : "inherit" });
if (windows) {
	// 逐行移除認證標頭,跨輸出區塊的秘密也不會進入紀錄。
	for (const [input, output] of [[child.stdout!, process.stdout], [child.stderr!, process.stderr]] as const) {
		createInterface({ input }).on("line", (line) => output.write(line.replace(new RegExp(authHeader, "gi"), "X-Steward-***") + "\n"));
	}
}
let desktopShutdown = false;
let killTimer: ReturnType<typeof setTimeout> | undefined;
process.on("exit", () => {
	for (const file of [pidFile, infoFile, infoTmp, ...(!windows ? [socket] : [])]) {
		try { rmSync(file, { force: true }); } catch { /* 已移除或無法存取 */ }
	}
	if (temporaryDir) { try { rmSync(temporaryDir, { recursive: true, force: true }); } catch { /* 已移除或無法存取 */ } }
});
child.once("spawn", () => {
	try {
		writeFileSync(pidFile, JSON.stringify({ pid: child.pid, exe }) + "\n", { mode: 0o600 });
		writeFileSync(infoTmp, JSON.stringify(endpoint) + "\n", { mode: 0o600 });
		renameSync(infoTmp, infoFile);
		if (!windows) chmodSync(infoFile, 0o600);
	} catch {
		console.error("[terminal]", tr("無法寫入終端機連線資訊"));
		child.kill("SIGTERM");
		process.exit(1);
	}
});
child.on("error", () => { console.error("[terminal]", tr("ttyd 啟動失敗")); process.exit(1); });
child.on("exit", (code) => {
	clearTimeout(killTimer);
	process.exit(desktopShutdown ? 0 : (code ?? 1));
});
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => child.kill(sig));
if (process.env.STEWARD_DESKTOP === "1") {
	const shutdown = () => {
		if (desktopShutdown) return;
		desktopShutdown = true;
		child.kill("SIGTERM");
		killTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
	};
	process.stdin.once("end", shutdown);
	process.stdin.once("close", shutdown);
	process.stdin.resume();
}
