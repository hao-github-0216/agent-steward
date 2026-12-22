import { execFile, spawn } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { herdrBin } from "./platform.ts";
import { DATA_DIR, findTailscale } from "./settings.ts";

type Session = { pid: number; port: number; owner: string; createdAt: number };
type MoshReason = "unsupported" | "missing" | "no-tailnet" | "start-failed";
export class MoshError extends Error {
	readonly reason: MoshReason;
	constructor(reason: MoshReason) {
		super(reason === "unsupported" ? "mosh-server is not supported on this platform"
			: reason === "missing" ? "mosh-server is not installed"
			: reason === "no-tailnet" ? "No Tailscale IPv4 address is available" : "Unable to start or close mosh-server");
		this.reason = reason;
	}
}

const runDir = join(DATA_DIR, "run");
const sessionFile = join(runDir, "mosh-sessions.json");
let sessions: Session[] = [];
let operations: Promise<unknown> = Promise.resolve();

function saveSessions(): void {
	mkdirSync(runDir, { recursive: true, mode: 0o700 });
	const tmp = `${sessionFile}.tmp`;
	writeFileSync(tmp, JSON.stringify(sessions) + "\n", { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, sessionFile);
	chmodSync(sessionFile, 0o600);
}
function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
function pruneSessions(): void {
	const live = sessions.filter((s) => alive(s.pid));
	if (live.length === sessions.length) return;
	sessions = live;
	saveSessions();
}
function exclusive<T>(work: () => Promise<T>): Promise<T> {
	const next = operations.then(work);
	operations = next.catch(() => undefined);
	return next;
}

try {
	const saved: unknown = JSON.parse(readFileSync(sessionFile, "utf8"));
	if (Array.isArray(saved)) {
		sessions = saved.filter((s) => s && Number.isSafeInteger(s.pid) && s.pid > 1
			&& Number.isInteger(s.port) && s.port > 0 && s.port <= 65535
			&& typeof s.owner === "string" && Number.isFinite(s.createdAt) && s.createdAt > 0)
			.map(({ pid, port, owner, createdAt }) => ({ pid, port, owner, createdAt }));
		pruneSessions();
		saveSessions();
	}
} catch { /* 第一次啟動或沒有可讀取的工作階段清單。 */ }

export function moshServerPath(): string | undefined {
	if (process.platform === "win32") return undefined;
	const override = process.env.STEWARD_MOSH_SERVER;
	const paths = override !== undefined ? [override]
		: ["/opt/homebrew/bin/mosh-server", "/usr/local/bin/mosh-server", "/usr/bin/mosh-server"];
	return paths.find((path) => {
		try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
		catch { return false; }
	});
}
export function moshStatus(): { available: boolean; platform: "unsupported" | "missing" | "ok"; path?: string } {
	pruneSessions();
	if (process.platform === "win32") return { available: false, platform: "unsupported" };
	const path = moshServerPath();
	return path ? { available: true, platform: "ok", path } : { available: false, platform: "missing" };
}

function isTailnet(ip: string): boolean {
	if (!isIPv4(ip)) return false;
	const [first, second] = ip.split(".").map(Number);
	return first === 100 && second >= 64 && second <= 127;
}
let hostCache: { until: number; host: string | undefined } | undefined;
let hostQuery: Promise<string | undefined> | undefined;
export async function tailnetIPv4(): Promise<string | undefined> {
	const override = process.env.STEWARD_MOSH_BIND;
	if (override !== undefined) return override === "127.0.0.1" || isTailnet(override) ? override : undefined;
	if (hostCache && hostCache.until > Date.now()) return hostCache.host;
	if (hostQuery) return hostQuery;
	hostQuery = new Promise<string | undefined>((resolve) => {
		const bin = findTailscale();
		if (!bin) return resolve(undefined);
		execFile(bin, ["ip", "-4"], { encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
			resolve(error ? undefined : stdout.trim().split(/\s+/).find(isTailnet));
		});
	}).then((host) => {
		hostCache = { until: Date.now() + 60_000, host };
		return host;
	}).finally(() => { hostQuery = undefined; });
	return hostQuery;
}

async function stopPid(pid: number): Promise<void> {
	const command = await new Promise<string>((resolve) => {
		execFile("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024 }, (error, stdout) => resolve(error ? "" : stdout.trim()));
	});
	if (!/^(?:\S*\/)?mosh-server(?:\s|$)/.test(command)) return;
	try { process.kill(pid, "SIGTERM"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw new MoshError("start-failed"); }
}
// 先把紀錄存掉再送 SIGTERM:程序一結束，紀錄檔就已經沒有它;停不掉時把紀錄加回去
async function forgetThenStop(s: Session): Promise<void> {
	sessions = sessions.filter((session) => session !== s);
	saveSessions();
	try { await stopPid(s.pid); }
	catch (error) {
		sessions.push(s);
		saveSessions();
		throw error;
	}
}
function logSession(action: string, s: Session): void {
	console.log(`[mosh] ${action} owner=${s.owner.slice(0, 8)} port=${s.port} pid=${s.pid}`);
}

async function launch(path: string, host: string): Promise<{ pid: number; port: number; key: string }> {
	const env: NodeJS.ProcessEnv = { ...process.env, COLORTERM: "truecolor", VSCODE_IPC_HOOK_CLI: "steward-web-terminal",
		MOSH_SERVER_NETWORK_TMOUT: "604800", MOSH_SERVER_SIGNAL_TMOUT: "60" };
	for (const name of Object.keys(env)) if (name.startsWith("HERDR_")) delete env[name];
	const child = spawn(path, ["new", "-c", "256", "-l", "LANG=en_US.UTF-8", "-i", host, "--", herdrBin()], { env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "", stderr = "", pid: number | undefined;
	try {
		return await new Promise((resolve, reject) => {
			let done = false;
			const finish = (result?: { pid: number; port: number; key: string }) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				stdout = "";
				stderr = "";
				if (result) resolve(result); else reject(new MoshError("start-failed"));
			};
			const timer = setTimeout(() => finish(), 10_000);
			child.stdout.on("data", (data: Buffer) => {
				if (done) return;
				stdout += data.toString("utf8");
				if (stdout.length > 64 * 1024) finish();
			});
			child.stderr.on("data", (data: Buffer) => {
				if (done) return;
				stderr += data.toString("utf8");
				const match = /detached, pid = (\d+)/.exec(stderr);
				if (match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) > 1) pid = Number(match[1]);
				if (stderr.length > 64 * 1024) finish();
			});
			child.once("error", () => finish());
			child.once("close", (code) => {
				const match = /^MOSH CONNECT (\d{1,5}) ([A-Za-z0-9+/]{22})\r?$/m.exec(stdout);
				const port = Number(match?.[1]);
				finish(code === 0 && match && pid && port > 0 && port <= 65535 ? { pid, port, key: match[2] } : undefined);
			});
		});
	} catch {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		if (pid) await stopPid(pid);
		throw new MoshError("start-failed");
	}
}

export function startMoshSession(owner: string): Promise<{ host: string; port: number; key: string }> {
	return exclusive(async () => {
		pruneSessions();
		const status = moshStatus();
		if (!status.available) throw new MoshError(status.platform === "unsupported" ? "unsupported" : "missing");
		const host = await tailnetIPv4();
		if (!host) throw new MoshError("no-tailnet");
		const result = await launch(status.path!, host);
		const session: Session = { pid: result.pid, port: result.port, owner, createdAt: Date.now() };
		sessions.push(session);
		try {
			saveSessions();
			const owned = sessions.filter((s) => s.owner === owner).sort((a, b) => a.createdAt - b.createdAt);
			while (owned.length > 3) {
				const oldest = owned.shift()!;
				await stopPid(oldest.pid);
				sessions = sessions.filter((s) => s !== oldest);
				logSession("limit", oldest);
			}
			saveSessions();
		} catch {
			sessions = sessions.filter((s) => s !== session);
			await stopPid(session.pid);
			try { saveSessions(); } catch { /* 清單下次啟動時會移除已結束的程序。 */ }
			throw new MoshError("start-failed");
		}
		logSession("start", session);
		return { host, port: result.port, key: result.key };
	});
}

export function closeMoshSessionsWhere(dead: (owner: string) => boolean): Promise<number> {
	return exclusive(async () => {
		let closed = 0;
		for (const s of sessions.filter((s) => dead(s.owner))) {
			await forgetThenStop(s);
			logSession("revoke", s);
			closed++;
		}
		return closed;
	});
}

export function closeMoshSession(owner: string, port: number): Promise<boolean> {
	return exclusive(async () => {
		pruneSessions();
		const session = sessions.find((s) => s.owner === owner && s.port === port);
		if (!session) return false;
		await forgetThenStop(session);
		logSession("close", session);
		return true;
	});
}
