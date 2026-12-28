import "./helpers/git-isolation.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "steward-mosh-"));
const UNIT_DATA = join(HOME, "unit-data");
Object.assign(process.env, { HOME, USERPROFILE: HOME, STEWARD_DATA_DIR: UNIT_DATA, XDG_CONFIG_HOME: HOME, APPDATA: HOME,
	STEWARD_MOSH_BIND: "127.0.0.1" });
after(() => rmSync(HOME, { recursive: true, force: true }));
const { DEFAULTS } = await import("../src/settings.ts");
const { closeMoshSession, moshServerPath, moshStatus, startMoshSession, tailnetIPv4 } = await import("../src/mosh.ts");
const FAKE_KEY = "FAKEKEYFAKEKEYFAKEKEYA";
const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
const stateFile = (data) => join(data, "run", "mosh-sessions.json");
const records = (data = UNIT_DATA) => existsSync(stateFile(data)) ? JSON.parse(readFileSync(stateFile(data), "utf8")) : [];
function alive(pid) {
	try { process.kill(pid, 0); return true; } catch { return false; }
}
async function within(promise, ms, message) {
	let timer;
	try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]); }
	finally { clearTimeout(timer); }
}
async function waitFor(check, ms, message) {
	const until = Date.now() + ms;
	while (!check()) {
		if (Date.now() >= until) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
async function commandOf(pid) {
	return new Promise((resolve) => execFile("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }, (error, stdout) => resolve(error ? "" : stdout.trim())));
}

function fakeServer(t, { plainSleep = false, failure = false, timeout = false } = {}) {
	const dir = mkdtempSync(join(HOME, "fake-"));
	const sleeper = join(dir, "mosh-server");
	const path = join(dir, "launch.sh");
	const counter = join(dir, "counter"), pids = join(dir, "pids");
	writeFileSync(path, `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
printf '%s\\n' 'mosh-server (mosh 1.4.0) [build mosh 1.4.0]'
exit 0
fi
n=0
if test -f ${quote(counter)}; then read -r n < ${quote(counter)}; fi
port=$((60123+n))
printf '%s\\n' "$((n+1))" > ${quote(counter)}
printf '%s\\n' "$@" > ${quote(join(dir, "args"))}
printf '%s\\n' "$COLORTERM" "$VSCODE_IPC_HOOK_CLI" "$MOSH_SERVER_NETWORK_TMOUT" "$MOSH_SERVER_SIGNAL_TMOUT" > ${quote(join(dir, "env"))}
if env | grep -q '^HERDR_'; then printf 'nested\\n' >> ${quote(join(dir, "env"))}; fi
${plainSleep ? "/bin/sleep 120" : `/bin/bash -c 'exec -a "$1" /bin/sleep 120' fake-sleep ${quote(sleeper)}`} </dev/null >/dev/null 2>&1 &
pid=$!
printf '%s\\n' "$pid" >> ${quote(pids)}
while :; do
command=$(ps -o command= -p "$pid") || exit 1
if test "$command" = ${quote(`${plainSleep ? "/bin/sleep" : sleeper} 120`)}; then break; fi
done
printf '[mosh-server detached, pid = %s]\\n' "$pid" >&2
${timeout ? "exec /bin/sleep 30" : `printf 'MOSH CONNECT %s ${FAKE_KEY}\\n' "$port"`}
${failure ? `printf 'startup failed ${FAKE_KEY}\\n' >&2\nexit 7` : ""}
`, { mode: 0o755 });
	t.after(async () => {
		if (!existsSync(pids)) return;
		for (const pid of readFileSync(pids, "utf8").trim().split(/\s+/).map(Number)) {
			const command = await commandOf(pid);
			if (command === `${sleeper} 120` || command === "/bin/sleep 120") {
				process.kill(pid, "SIGTERM");
				await waitFor(() => !alive(pid), 3000, "Fake mosh process did not exit during cleanup");
			}
		}
		moshStatus();
	});
	return { path, dir };
}
function useFake(t, opts) {
	const fixture = fakeServer(t, opts);
	process.env.STEWARD_MOSH_SERVER = fixture.path;
	return fixture;
}

// 假 mosh-server 是 shebang 腳本,而且 mosh 不支援 Windows;Windows 只跑最後的「不支援」測試
const unix = { skip: process.platform === "win32" && "假 mosh-server 是 shebang 腳本,Windows 不支援 mosh" };

test("Windows reports mosh as unsupported", { skip: process.platform !== "win32" && "只在 Windows 檢查" }, () => {
	assert.deepEqual(moshStatus(), { available: false, platform: "unsupported" });
});

test("mosh executable override and Windows unsupported status", unix, async (t) => {
	const { path } = useFake(t);
	assert.equal(moshServerPath(), path);
	assert.deepEqual(await moshStatus(), { available: true, platform: "ok", path, version: "1.4.0", source: "other" });
	process.env.STEWARD_MOSH_SERVER = join(HOME, "missing-server");
	assert.equal(moshServerPath(), undefined);
	assert.deepEqual(moshStatus(), { available: false, platform: "missing" });
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	try {
		Object.defineProperty(process, "platform", { value: "win32" });
		process.env.STEWARD_MOSH_SERVER = path;
		assert.equal(moshServerPath(), undefined);
		assert.deepEqual(moshStatus(), { available: false, platform: "unsupported" });
	} finally { Object.defineProperty(process, "platform", platform); }
});

test("bind override accepts only tailnet IPv4 or the loopback test address", async () => {
	try {
		for (const ip of ["127.0.0.1", "100.64.0.1", "100.127.255.254"]) {
			process.env.STEWARD_MOSH_BIND = ip;
			assert.equal(await tailnetIPv4(), ip);
		}
		for (const ip of ["0.0.0.0", "100.63.255.255", "100.128.0.1", "192.168.1.1", "::1", "not-an-ip"]) {
			process.env.STEWARD_MOSH_BIND = ip;
			assert.equal(await tailnetIPv4(), undefined);
		}
	} finally { process.env.STEWARD_MOSH_BIND = "127.0.0.1"; }
});

test("parses the handshake and detached PID, strips HERDR variables, and persists no key", unix, async (t) => {
	const { path, dir } = useFake(t);
	process.env.HERDR_BIN_PATH = join(HOME, "test-herdr");
	process.env.HERDR_TEST_NESTED = "yes";
	const result = await startMoshSession("parse-owner-long-id");
	assert.equal(result.host, "127.0.0.1");
	assert.equal(result.port, 60123);
	assert.ok(result.key === FAKE_KEY, "Handshake key should be parsed without being displayed");
	assert.deepEqual(readFileSync(join(dir, "args"), "utf8").trim().split("\n"), ["new", "-c", "256", "-l", "LANG=en_US.UTF-8", "-i", "127.0.0.1", "--", process.env.HERDR_BIN_PATH]);
	assert.deepEqual(readFileSync(join(dir, "env"), "utf8").trim().split("\n"), ["truecolor", "steward-web-terminal", "604800", "60"]);
	delete process.env.HERDR_TEST_NESTED;
	assert.equal(moshServerPath(), path);
	const [stored] = records();
	assert.ok(alive(stored.pid));
	const groupOf = (pid) => execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();
	assert.notEqual(groupOf(stored.pid), groupOf(process.pid), "Restarting steward must not take mosh-server down with it");
	assert.equal(stored.port, result.port);
	assert.equal(stored.owner, "parse-owner-long-id");
	assert.ok(Number.isFinite(stored.createdAt));
	assert.deepEqual(Object.keys(stored).sort(), ["createdAt", "owner", "pid", "port"]);
	assert.equal(statSync(stateFile(UNIT_DATA)).mode & 0o777, 0o600);
	assert.ok(!readFileSync(stateFile(UNIT_DATA), "utf8").includes(FAKE_KEY), "Session file must not contain a key");
	assert.equal(await closeMoshSession(stored.owner, stored.port), true);
	await waitFor(() => !alive(stored.pid), 3000, "Closed mosh process did not exit");
});

test("four concurrent sessions keep only the newest three for that owner", unix, async (t) => {
	useFake(t);
	await startMoshSession("other-owner");
	const other = records().find((s) => s.owner === "other-owner");
	const started = await Promise.all(Array.from({ length: 4 }, () => startMoshSession("limited-owner")));
	const remaining = records().filter((s) => s.owner === "limited-owner");
	assert.equal(remaining.length, 3);
	assert.deepEqual(remaining.map((s) => s.port), started.slice(1).map((s) => s.port));
	assert.ok(alive(other.pid), "Other owners must not be evicted");
	const allPids = readFileSync(join(process.env.STEWARD_MOSH_SERVER, "..", "pids"), "utf8").trim().split(/\s+/).map(Number);
	await waitFor(() => !alive(allPids[1]), 3000, "The oldest mosh process was not terminated");
	assert.ok(remaining.every((s) => alive(s.pid)));
});

test("close requires the same owner", unix, async (t) => {
	useFake(t);
	const result = await startMoshSession("close-owner");
	const stored = records().find((s) => s.owner === "close-owner");
	assert.equal(await closeMoshSession("different-owner", result.port), false);
	assert.ok(alive(stored.pid));
	assert.equal(await closeMoshSession(stored.owner, result.port), true);
	await waitFor(() => !alive(stored.pid), 3000, "Owner's process did not exit");
	assert.equal(await closeMoshSession(stored.owner, result.port), false);
});

test("close and the owner limit never kill a PID whose command is not mosh-server", unix, async (t) => {
	const { dir } = useFake(t, { plainSleep: true });
	for (let i = 0; i < 4; i++) await startMoshSession("wrong-command");
	const pids = readFileSync(join(dir, "pids"), "utf8").trim().split(/\s+/).map(Number);
	assert.equal(records().filter((s) => s.owner === "wrong-command").length, 3);
	assert.ok(alive(pids[0]), "Eviction must leave unrelated commands alive");
	const stored = records().find((s) => s.owner === "wrong-command");
	assert.equal(await closeMoshSession(stored.owner, stored.port), true);
	assert.ok(alive(stored.pid), "Close must leave unrelated commands alive");
	assert.ok(!records().some((s) => s.pid === stored.pid));
});

test("each status call prunes exited processes", unix, async (t) => {
	useFake(t);
	await startMoshSession("dead-owner");
	const stored = records().find((s) => s.owner === "dead-owner");
	process.kill(stored.pid, "SIGTERM");
	await waitFor(() => !alive(stored.pid), 3000, "Fixture process did not exit");
	moshStatus();
	assert.ok(!records().some((s) => s.pid === stored.pid));
});

test("startup reloads live records and removes dead PIDs", unix, async (t) => {
	const data = mkdtempSync(join(HOME, "reload-"));
	const sleeper = spawn("/bin/sleep", ["120"], { stdio: "ignore" });
	const exited = new Promise((resolve) => sleeper.once("close", resolve));
	t.after(async () => { sleeper.kill("SIGTERM"); await exited; });
	const short = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	await new Promise((resolve) => short.once("close", resolve));
	mkdirSync(join(data, "run"));
	writeFileSync(stateFile(data), JSON.stringify([
		{ pid: short.pid, port: 60120, owner: "dead", createdAt: 1 },
		{ pid: sleeper.pid, port: 60121, owner: "live", createdAt: 2 },
	]));
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", `await import(${JSON.stringify(new URL("../src/mosh.ts", import.meta.url).href)})`], {
		env: { ...process.env, STEWARD_DATA_DIR: data }, stdio: "ignore",
	});
	const code = await new Promise((resolve) => child.once("close", resolve));
	assert.equal(code, 0);
	assert.deepEqual(records(data), [{ pid: sleeper.pid, port: 60121, owner: "live", createdAt: 2 }]);
	assert.equal(statSync(stateFile(data)).mode & 0o777, 0o600);
});

test("startup failure and the ten-second handshake timeout never expose output", { ...unix, timeout: 18000 }, async (t) => {
	useFake(t, { failure: true });
	await assert.rejects(startMoshSession("failed-owner"), (error) => error.reason === "start-failed" && !error.message.includes(FAKE_KEY));
	useFake(t, { timeout: true });
	await assert.rejects(startMoshSession("timeout-owner"), (error) => error.reason === "start-failed" && !error.message.includes(FAKE_KEY));
});

async function freePort() {
	const server = createServer();
	await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	assert.ok(![8791, 8792, 8793].includes(port));
	return port;
}
async function launch(t, serverPath, extraEnv = {}) {
	const home = mkdtempSync(join(HOME, "api-")), data = join(home, "data");
	mkdirSync(data);
	const config = structuredClone(DEFAULTS);
	config.aiDetected = true;
	config.setupDone = true;
	config.server.tailnetBindReviewed = true;
	config.access.lan.enabled = false;
	const password = "mosh-api-test", salt = randomBytes(16);
	config.access.passwordHash = ["scrypt", salt.toString("hex"), scryptSync(password, salt, 32).toString("hex")].join("$");
	writeFileSync(join(data, "settings.json"), JSON.stringify(config));
	const herdr = join(home, "herdr");
	writeFileSync(herdr, "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o755 });
	const port = await freePort();
	const env = { ...process.env, HOME: home, USERPROFILE: home, STEWARD_DATA_DIR: data, XDG_CONFIG_HOME: home, APPDATA: home,
		STEWARD_HOSTS: "127.0.0.1", STEWARD_PORT: String(port), STEWARD_TERMINAL_PORT: String(await freePort()),
		STEWARD_DESKTOP: "1", STEWARD_APP_DIR: ROOT, HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(home, "no-herdr.sock"),
		STEWARD_MOSH_SERVER: serverPath, STEWARD_MOSH_BIND: "127.0.0.1", ...extraEnv };
	delete env.STEWARD_DESKTOP_TOKEN;
	for (const key of Object.keys(env)) if (key.startsWith("HERDR_") && !["HERDR_BIN_PATH", "HERDR_SOCKET_PATH"].includes(key)) delete env[key];
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src/main.ts")], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", (d) => { output += d; });
	child.stderr.on("data", (d) => { output += d; });
	const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
	t.after(async () => {
		for (const session of records(data)) {
			const command = await commandOf(session.pid);
			if (/^(?:\S*\/)?mosh-server(?:\s|$)/.test(command)) {
				process.kill(session.pid, "SIGTERM");
				await waitFor(() => !alive(session.pid), 3000, "Isolated mosh-server did not exit during cleanup");
			}
		}
		if (child.exitCode === null && child.signalCode === null) {
			child.stdin.end();
			try { await within(exited, 4500, "Isolated steward did not exit"); } catch { child.kill("SIGKILL"); }
		}
		await within(exited, 2000, "Isolated steward did not close its pipes");
	});
	const base = `http://127.0.0.1:${port}`;
	let ready = false;
	for (const until = Date.now() + 15000; Date.now() < until;) {
		if (child.exitCode !== null || child.signalCode !== null) throw new Error("Isolated steward exited before becoming ready");
		try { if ((await fetch(base + "/api/health", { headers: { connection: "close" }, signal: AbortSignal.timeout(500) })).ok) { ready = true; break; } } catch {}
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	assert.ok(ready, "Isolated steward did not become ready");
	async function request(path, { method = "GET", cookie, body } = {}) {
		return fetch(base + path, { method, headers: { connection: "close", origin: base, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(14000) });
	}
	async function login() {
		const r = await request("/api/auth/login", { method: "POST", body: { password } });
		assert.equal(r.status, 200);
		await r.arrayBuffer();
		return r.headers.get("set-cookie").split(";")[0];
	}
	return { data, request, login, output: () => output };
}

test("API requires sign-in and unlock, returns status/session, and enforces session ownership", { ...unix, timeout: 30000 }, async (t) => {
	const fake = fakeServer(t);
	const api = await launch(t, fake.path);
	for (const [path, method] of [["/api/mosh/status", "GET"], ["/api/mosh/session", "POST"], ["/api/mosh/session/close", "POST"]]) {
		const r = await api.request(path, { method, ...(method === "POST" ? { body: { port: 60123 } } : {}) });
		assert.equal(r.status, 401);
		await r.arrayBuffer();
	}
	const cookie = await api.login();
	let r = await api.request("/api/mosh/status", { cookie });
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("cache-control"), "no-store");
	assert.deepEqual(await r.json(), { available: true, platform: "ok", path: fake.path, version: "1.4.0", source: "other", host: "127.0.0.1" });
	r = await api.request("/api/mosh/session", { method: "POST", cookie, body: {} });
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("cache-control"), "no-store");
	const session = await r.json();
	assert.equal(session.host, "127.0.0.1");
	assert.equal(session.port, 60123);
	assert.ok(session.key === FAKE_KEY, "API should return the parsed key without displaying it");
	const [stored] = records(api.data);
	assert.match(stored.owner, /^[a-f0-9]{64}$/);
	const otherCookie = await api.login();
	r = await api.request("/api/mosh/session/close", { method: "POST", cookie: otherCookie, body: { port: session.port } });
	assert.deepEqual(await r.json(), { ok: false });
	assert.ok(alive(stored.pid));
	r = await api.request("/api/auth/lock", { method: "POST", cookie, body: {} });
	assert.equal(r.status, 200);
	await r.arrayBuffer();
	for (const [path, method] of [["/api/mosh/status", "GET"], ["/api/mosh/session", "POST"], ["/api/mosh/session/close", "POST"]]) {
		r = await api.request(path, { cookie, method, ...(method === "POST" ? { body: { port: session.port } } : {}) });
		assert.equal(r.status, 401);
		assert.equal((await r.json()).locked, true);
	}
	r = await api.request("/api/auth/unlock", { method: "POST", cookie, body: { password: "mosh-api-test" } });
	assert.equal(r.status, 200);
	await r.arrayBuffer();
	r = await api.request("/api/mosh/session/close", { method: "POST", cookie, body: { port: "60123" } });
	assert.equal(r.status, 400);
	await r.arrayBuffer();
	r = await api.request("/api/mosh/session/close", { method: "POST", cookie, body: { port: session.port } });
	assert.equal(r.status, 200);
	assert.deepEqual(await r.json(), { ok: true });
	await waitFor(() => !alive(stored.pid), 3000, "API close did not terminate mosh-server");
	assert.ok(!api.output().includes(FAKE_KEY), "Steward logs must not contain the key");
	assert.ok(!api.output().includes(stored.owner), "Logs must not contain the full owner id");
});

test("API returns 501 missing when the configured mosh-server does not exist", { ...unix, timeout: 25000 }, async (t) => {
	const api = await launch(t, join(HOME, "does-not-exist"));
	const cookie = await api.login();
	let r = await api.request("/api/mosh/status", { cookie });
	assert.equal(r.status, 200);
	assert.deepEqual(await r.json(), { available: false, platform: "missing", host: "127.0.0.1" });
	r = await api.request("/api/mosh/session", { method: "POST", cookie, body: {} });
	assert.equal(r.status, 501);
	assert.equal((await r.json()).reason, "missing");
});

test("API returns 503 with a null host when no permitted bind address is available", { ...unix, timeout: 25000 }, async (t) => {
	const fake = fakeServer(t);
	const api = await launch(t, fake.path, { STEWARD_MOSH_BIND: "0.0.0.0" });
	const cookie = await api.login();
	let r = await api.request("/api/mosh/status", { cookie });
	assert.equal((await r.json()).host, null);
	r = await api.request("/api/mosh/session", { method: "POST", cookie, body: {} });
	assert.equal(r.status, 503);
	assert.equal((await r.json()).reason, "no-tailnet");
});

test("API startup errors contain no child output or key", { ...unix, timeout: 25000 }, async (t) => {
	const fake = fakeServer(t, { failure: true });
	const api = await launch(t, fake.path);
	const cookie = await api.login();
	const r = await api.request("/api/mosh/session", { method: "POST", cookie, body: {} });
	assert.equal(r.status, 500);
	assert.ok(!(await r.text()).includes(FAKE_KEY), "Error response must not contain the key");
	assert.ok(!api.output().includes(FAKE_KEY), "Error logs must not contain the key");
});

const REAL_SERVER = "/opt/homebrew/bin/mosh-server", REAL_CLIENT = "/opt/homebrew/bin/mosh-client";
test("real mosh E2E: API -> PTY client -> P1_42 -> close terminates server", { ...unix, timeout: 35000 }, async (t) => {
	if (!existsSync(REAL_SERVER) || !existsSync(REAL_CLIENT)) return t.skip("Homebrew mosh-server and mosh-client are not installed");
	const herdr = join(HOME, "mosh-herdr");
	writeFileSync(herdr, "#!/bin/sh\nexec /bin/bash --norc --noprofile\n", { mode: 0o755 });
	const api = await launch(t, REAL_SERVER, { HERDR_BIN_PATH: herdr });
	const cookie = await api.login();
	const r = await api.request("/api/mosh/session", { method: "POST", cookie, body: {} });
	assert.equal(r.status, 200, "Real mosh-server should start through the API");
	const session = await r.json();
	assert.equal(session.host, "127.0.0.1");
	assert.ok(Number.isInteger(session.port));
	assert.ok(typeof session.key === "string" && /^[A-Za-z0-9+/]{22}$/.test(session.key), "API should return a valid key without displaying it");
	const [stored] = records(api.data);
	assert.ok(alive(stored.pid));
	assert.ok(!readFileSync(stateFile(api.data), "utf8").includes(session.key), "Session file must not contain the real key");
	const client = spawn("/bin/sh", ["-c", `cat | /usr/bin/script -q /dev/null /bin/sh -c ${quote(`stty rows 24 cols 80; exec ${quote(REAL_CLIENT)} 127.0.0.1 ${session.port}`)}`], {
		env: { ...process.env, MOSH_KEY: session.key, TERM: "xterm-256color", MOSH_PREDICTION_DISPLAY: "never" }, stdio: ["pipe", "pipe", "pipe"], detached: true,
	});
	const exited = new Promise((resolve, reject) => { client.once("error", reject); client.once("close", resolve); });
	t.after(async () => {
		if (client.exitCode === null && client.signalCode === null) {
			client.stdin.write("\x1e.");
			client.stdin.end();
			try { await within(exited, 2000, "Mosh client did not exit"); }
			catch { try { process.kill(-client.pid, "SIGTERM"); } catch {} }
		}
		await within(exited, 2000, "Mosh client did not close its PTY");
	});
	let output = "", sent = false;
	const marker = new Promise((resolve, reject) => {
		const onData = (data) => {
			output += data.toString("utf8");
			const screen = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
			if (!sent && /bash-[\d.]+[$#] /.test(screen)) { sent = true; client.stdin.write("echo P1_$((40+2))\r"); }
			if (sent && screen.includes("P1_42")) resolve();
		};
		client.stdout.on("data", onData);
		client.stderr.on("data", onData);
		client.once("error", () => reject(new Error("Mosh PTY client failed to start")));
		client.once("close", () => reject(new Error("Mosh PTY client exited before receiving P1_42")));
	});
	await within(marker, 15000, "Real mosh terminal did not produce P1_42 within 15 seconds");
	const closed = await api.request("/api/mosh/session/close", { method: "POST", cookie, body: { port: session.port } });
	assert.equal(closed.status, 200);
	assert.deepEqual(await closed.json(), { ok: true });
	await waitFor(() => !alive(stored.pid), 3000, "Real mosh-server PID survived close");
	assert.ok(!api.output().includes(session.key), "Steward logs must not contain the real key");
});

test("closeMoshSessionsWhere closes only matching owners and preserves other sessions", unix, async (t) => {
	const { closeMoshSessionsWhere } = await import("../src/mosh.ts");
	useFake(t);
	for (const owner of ["revoked-owner", "live-owner", "revoked-owner", "desktop", "local"]) await startMoshSession(owner);
	const before = records();
	assert.equal(before.length, 5);
	assert.ok(before.every((s) => alive(s.pid)));
	const removed = before.filter((s) => s.owner === "revoked-owner");
	const kept = before.filter((s) => s.owner !== "revoked-owner");
	assert.equal(await closeMoshSessionsWhere(() => false), 0);
	assert.deepEqual(records(), before);
	assert.equal(await closeMoshSessionsWhere((owner) => owner === "revoked-owner"), 2);
	await waitFor(() => removed.every((s) => !alive(s.pid)), 3000, "Matching mosh processes did not exit");
	assert.deepEqual(records(), kept);
	assert.ok(kept.every((s) => alive(s.pid)), "Nonmatching owners must stay alive");
	assert.equal(await closeMoshSessionsWhere((owner) => owner === "revoked-owner"), 0);
});

for (const action of ["revoke-session", "revoke-others", "logout"]) {
	test(`real mosh revocation E2E: ${action} terminates B within 3s and preserves A`, { ...unix, timeout: 30000 }, async (t) => {
		if (!existsSync(REAL_SERVER)) return t.skip("Homebrew mosh-server is not installed");
		const herdr = join(HOME, `${action}-herdr`);
		writeFileSync(herdr, "#!/bin/sh\nexec /bin/bash --norc --noprofile\n", { mode: 0o755 });
		const api = await launch(t, REAL_SERVER, { HERDR_BIN_PATH: herdr });
		const cookieA = await api.login(), cookieB = await api.login();
		const started = [];
		t.after(async () => {
			for (const s of started) {
				if (!/^(?:\S*\/)?mosh-server(?:\s|$)/.test(await commandOf(s.pid))) continue;
				process.kill(s.pid, "SIGTERM");
				await waitFor(() => !alive(s.pid), 3000, "Revocation fixture mosh-server did not exit during cleanup");
			}
		});
		for (const cookie of [cookieA, cookieB]) {
			const response = await api.request("/api/mosh/session", { method: "POST", cookie, body: {} });
			assert.equal(response.status, 200, "Each login should start a real mosh-server");
			const session = await response.json();
			const stored = records(api.data).find((s) => s.port === session.port);
			assert.ok(stored, "Started mosh-server must be recorded");
			started.push(stored);
			assert.match(stored.owner, /^[a-f0-9]{64}$/);
			assert.ok(alive(stored.pid));
			assert.match(await commandOf(stored.pid), /^(?:\S*\/)?mosh-server(?:\s|$)/);
		}
		const [a, b] = started;
		assert.notEqual(a.owner, b.owner, "A and B must be separate sign-ins");
		assert.notEqual(a.pid, b.pid, "A and B must own separate mosh-server processes");
		let path, method, cookie;
		if (action === "revoke-session") {
			const response = await api.request("/api/auth/sessions", { cookie: cookieA });
			assert.equal(response.status, 200);
			const { sessions } = await response.json();
			const other = sessions.find((s) => s.id === b.owner.slice(0, 16));
			assert.ok(other && !other.current, "A must see B as another sign-in");
			path = `/api/auth/sessions/${other.id}`;
			method = "DELETE";
			cookie = cookieA;
		} else {
			path = action === "revoke-others" ? "/api/auth/sessions/revoke-others" : "/api/auth/logout";
			method = "POST";
			cookie = action === "logout" ? cookieB : cookieA;
		}
		const revokedAt = Date.now();
		const response = await api.request(path, { method, cookie, body: {} });
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), action === "revoke-others" ? { ok: true, revoked: 1 } : { ok: true });
		await waitFor(() => !alive(b.pid), 3000, "B's real mosh-server survived sign-in revocation");
		const elapsed = Date.now() - revokedAt;
		assert.ok(elapsed <= 3000, "B's real mosh-server must exit within 3 seconds of revocation");
		assert.ok(alive(a.pid), "A's mosh-server must survive B's revocation");
		assert.deepEqual(records(api.data), [a]);
		const statusB = await api.request("/api/auth/status", { cookie: cookieB });
		assert.equal((await statusB.json()).authed, false);
		const statusA = await api.request("/api/mosh/status", { cookie: cookieA });
		assert.equal(statusA.status, 200, "A's sign-in must remain usable");
		await statusA.arrayBuffer();
		t.diagnostic(`${action}: started real mosh-server A pid=${a.pid}, B pid=${b.pid}; B exited in ${elapsed}ms; A remains alive`);
	});
}
