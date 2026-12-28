// 管家啟動時 herdr server 沒開就把它開起來:真的啟動 main.ts,搭配假的 herdr
import "./helpers/data-dir.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS } from "../src/settings.ts";
import { herdrServerLaunch } from "../src/herdr.ts";

const ROOT = join(import.meta.dirname, "..");
const noShebang = { skip: process.platform === "win32" && "假 herdr 是 shebang 腳本,Windows 跑不了", timeout: 30_000 };

// 假 herdr:server 會記下環境變數並持續執行;server 開著時才回工作區清單
const FAKE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const pidFile = path.join(dir, "server.pid");
const [a, b] = process.argv.slice(2);
if (a === "server" && !b) {
  fs.appendFileSync(path.join(dir, "starts"), "x");
  fs.writeFileSync(path.join(dir, "env.json"), JSON.stringify(process.env));
  fs.writeFileSync(pidFile, String(process.pid));
  setInterval(() => {}, 1000);
} else if (fs.existsSync(pidFile)) {
  const workspace = { workspace_id: "w1", label: "demo" };
  process.stdout.write(JSON.stringify({ result: { workspaces: [], panes: [], workspace, root_pane: { pane_id: "w1:p1" } } }));
} else {
  process.stderr.write(JSON.stringify({ error: { code: "server_not_running", message: "no herdr server" } }));
  process.exitCode = 1;
}
`;

async function unusedPort() {
	const server = createServer();
	await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
	const { port } = server.address();
	await new Promise((ok) => server.close(ok));
	return port;
}
async function waitFor(check) {
	const end = Date.now() + 10_000;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error("等太久");
		await new Promise((ok) => setTimeout(ok, 50));
	}
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function launchSteward(t, running) {
	const home = mkdtempSync(join(tmpdir(), "herdr-server-"));
	const data = join(home, "data");
	mkdirSync(data);
	writeFileSync(join(data, "settings.json"), JSON.stringify({ ...structuredClone(DEFAULTS), aiDetected: true, setupDone: true }));
	const herdr = join(home, "herdr");
	writeFileSync(herdr, FAKE, { mode: 0o755 });
	const pidFile = join(home, "server.pid");
	if (running) writeFileSync(pidFile, "0");
	const port = await unusedPort();
	const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, STEWARD_DATA_DIR: data, STEWARD_APP_DIR: ROOT,
		STEWARD_PORT: String(port), STEWARD_HOSTS: "127.0.0.1", STEWARD_PUBLIC_URL: "",
		STEWARD_DESKTOP: "1", STEWARD_DESKTOP_TOKEN: "secret-token",
		HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(home, "no-herdr.sock"), HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" };
	delete env.INVOCATION_ID;
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src/main.ts")], { cwd: ROOT, env, stdio: ["pipe", "ignore", "pipe"] });
	let errors = "";
	child.stderr.on("data", (chunk) => { errors += chunk; });
	const exited = new Promise((ok) => child.once("close", ok));
	t.after(async () => {
		child.kill("SIGKILL");
		await exited;
		const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
		if (pid && alive(pid)) process.kill(pid, "SIGKILL");
		rmSync(home, { recursive: true, force: true });
	});
	await waitFor(async () => {
		if (child.exitCode !== null) throw new Error(errors);
		return fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false);
	});
	return { home, data, port, pidFile, child, exited };
}

test("herdr server 沒開:管家啟動時開起來,管家結束後 server 還在", noShebang, async (t) => {
	const s = await launchSteward(t, false);
	const pid = await waitFor(() => existsSync(s.pidFile) && Number(readFileSync(s.pidFile, "utf8")));
	const env = JSON.parse(readFileSync(join(s.home, "env.json"), "utf8"));
	assert.equal(env.HERDR_SOCKET_PATH, join(s.home, "no-herdr.sock"));
	for (const key of ["HERDR_ENV", "HERDR_PANE_ID", "STEWARD_DESKTOP", "STEWARD_DESKTOP_TOKEN"]) assert.equal(env[key], undefined, key);
	s.child.stdin.end();
	await s.exited;
	assert.ok(alive(pid));
	assert.equal(readFileSync(join(s.home, "starts"), "utf8"), "x");
});

test("herdr server 中途被關掉:建立專案時重新開起來", noShebang, async (t) => {
	const s = await launchSteward(t, true);
	rmSync(s.pidFile); // server 不見了
	const folder = join(s.home, "demo");
	mkdirSync(folder);
	const base = `http://127.0.0.1:${s.port}`;
	const { localSession } = await import("./helpers/local-session.mjs");
	const cookie = await localSession(base, s.data);
	const response = await fetch(`${base}/api/projects/create`, { method: "POST", body: JSON.stringify({ path: folder }),
		headers: { origin: base, cookie, "content-type": "application/json", "x-steward-local": readFileSync(join(s.data, "local-token"), "utf8").trim() } });
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	assert.equal(body.project.spaceId, "w1");
	assert.equal(readFileSync(join(s.home, "starts"), "utf8"), "x");
});

test("herdr server 已經開著:不會再啟動一個", noShebang, async (t) => {
	const s = await launchSteward(t, true);
	assert.equal(existsSync(join(s.home, "starts")), false);
});

test("Linux 由 systemd 啟動時,herdr 放進獨立的 scope", () => {
	const linux = herdrServerLaunch({ INVOCATION_ID: "abc" }, "linux");
	assert.equal(linux.cmd, "systemd-run");
	assert.ok(linux.args.includes("--scope"));
	assert.equal(linux.args.at(-1), "server");
	assert.deepEqual(herdrServerLaunch({}, "linux").args, ["server"]);
	assert.deepEqual(herdrServerLaunch({ INVOCATION_ID: "abc" }, "darwin").args, ["server"]);
});
