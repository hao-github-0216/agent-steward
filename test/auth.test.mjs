import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "steward-auth-"));
Object.assign(process.env, { HOME, USERPROFILE: HOME, STEWARD_DATA_DIR: HOME, XDG_CONFIG_HOME: HOME, APPDATA: HOME });
after(() => rmSync(HOME, { recursive: true, force: true }));
const { DEFAULTS } = await import("../src/settings.ts");
const { Store } = await import("../src/store.ts");
const PASSWORD = "temporary-test-password";
const salt = randomBytes(16);
const passwordHash = `scrypt$${salt.toString("hex")}$${scryptSync(PASSWORD, salt, 32).toString("hex")}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exec = promisify(execFile);
async function within(promise, ms) {
	let timer;
	try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Child did not exit in time")), ms); })]); }
	finally { clearTimeout(timer); }
}
async function freePort() {
	const server = createServer();
	await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	assert.ok(![8791, 8792, 8793].includes(port));
	return port;
}
async function launch(t, { password = true, requireLocalToken = true, env: overrides = {}, publicUrl = "", hosts = ["127.0.0.1"] } = {}) {
	const home = mkdtempSync(join(HOME, "child-"));
	const data = join(home, "data");
	mkdirSync(data);
	const config = structuredClone(DEFAULTS);
	Object.assign(config, { aiDetected: true, setupDone: true });
	Object.assign(config.server, { tailnetBindReviewed: true, publicUrl, hosts });
	Object.assign(config.access, { passwordHash: password ? passwordHash : "", requireLocalToken, tailscale: { enabled: true }, tailscaleUsers: ["test@example.invalid"] });
	config.patrol.enabled = false;
	config.push.relay = "";
	const privatePath = join(home, "untracked-private");
	config.paths.privacy = [privatePath];
	writeFileSync(join(data, "settings.json"), JSON.stringify(config));
	const store = new Store(join(data, "state.json"));
	const projects = {};
	for (const [key, name, priv] of [["normal", "Public test", false], ["secret", "Private test", true]]) {
		const root = join(home, "projects", key);
		mkdirSync(root, { recursive: true });
		projects[key] = store.addProject({ name, root, kind: "project", status: "active", private: priv });
		store.updateState(projects[key].id, { progress: "fixture progress", updatedAt: new Date().toISOString() });
	}
	const herdr = join(home, process.platform === "win32" ? "herdr.cmd" : "herdr");
	writeFileSync(herdr, process.platform === "win32" ? "@echo off\r\necho {}\r\n" : "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o755 });
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith("STEWARD_") || key.startsWith("HERDR_")) delete env[key];
	const port = await freePort();
	let terminalPort;
	do { terminalPort = await freePort(); } while (terminalPort === port);
	Object.assign(env, { HOME: home, USERPROFILE: home, STEWARD_DATA_DIR: data, XDG_CONFIG_HOME: home, APPDATA: home,
		STEWARD_HOSTS: "127.0.0.1", STEWARD_PORT: String(port), STEWARD_TERMINAL_PORT: String(terminalPort), STEWARD_APP_DIR: ROOT,
		HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(home, "no-herdr.sock"), ...overrides });
	const f = { home, data, env, base: `http://127.0.0.1:${port}`, port, projects, privatePath, cookie: "", output: "" };
	f.request = (path, init = {}) => fetch(f.base + path, { ...init, signal: init.signal ?? AbortSignal.timeout(5000), headers: { connection: "close", ...init.headers } });
	f.post = (path, body = {}, headers = {}) => f.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	f.browser = (path, init = {}) => f.request(path, { ...init, headers: { origin: f.base, cookie: f.cookie, ...init.headers } });
	f.browserPost = (path, body = {}, headers = {}) => f.post(path, body, { origin: f.base, cookie: f.cookie, ...headers });
	f.login = async (headers = {}) => {
		const response = await f.post("/api/auth/login", { password: PASSWORD }, { origin: f.base, ...headers });
		assert.equal(response.status, 200, await response.text());
		f.cookie = response.headers.get("set-cookie").split(";")[0];
		return f.cookie;
	};
	f.start = async () => {
		f.child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src/main.ts")], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
		f.child.stdout.on("data", (chunk) => { f.output += chunk; });
		f.child.stderr.on("data", (chunk) => { f.output += chunk; });
		f.exited = new Promise((resolve, reject) => { f.child.once("error", reject); f.child.once("close", (code, signal) => resolve({ code, signal })); });
		for (const until = Date.now() + 15000; Date.now() < until;) {
			if (f.child.exitCode !== null || f.child.signalCode !== null) throw new Error(f.output);
			try { if ((await f.request("/api/health", { signal: AbortSignal.timeout(500) })).ok) return; } catch {}
			await sleep(40);
		}
		throw new Error("Test server did not start: " + f.output);
	};
	f.stop = async () => {
		if (f.child.exitCode === null && f.child.signalCode === null) f.child.kill("SIGTERM");
		try { await within(f.exited, 4500); } catch { f.child.kill("SIGKILL"); await within(f.exited, 2000); }
	};
	f.restart = async () => { await f.stop(); await f.start(); };
	t.after(() => f.stop());
	await f.start();
	f.token = readFileSync(join(data, "local-token"), "utf8").trim();
	return f;
}
const askPrivate = (f) => ({ cwd: f.projects.normal.root, question: `${f.projects.secret.root} 做到哪了` });
async function locked(response) {
	assert.equal(response.status, 401);
	assert.equal((await response.json()).locked, true);
}
async function upgrade(f, headers = {}) {
	return within(new Promise((resolve, reject) => {
		const socket = connect(f.port, "127.0.0.1", () => {
			const h = { host: `127.0.0.1:${f.port}`, connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": randomBytes(16).toString("base64"), "sec-websocket-version": "13", ...headers };
			socket.end("GET /terminal/ws HTTP/1.1\r\n" + Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n\r\n");
		});
		let data = "";
		socket.setTimeout(2000, () => socket.destroy(new Error("Upgrade timed out")));
		socket.on("data", (chunk) => { data += chunk; });
		socket.on("end", () => { socket.destroy(); resolve(Number(data.match(/^HTTP\/1\.1 (\d+)/)?.[1])); });
		socket.on("error", reject);
	}), 3000);
}

async function raw(f, path, headers, body) {
	return new Promise((resolve, reject) => {
		const req = httpRequest(f.base + path, { method: body === undefined ? "GET" : "POST", headers: { connection: "close", "content-type": "application/json", ...headers } }, (res) => {
			res.resume();
			res.on("end", () => resolve(res.statusCode));
		});
		req.setTimeout(5000, () => req.destroy(new Error("HTTP request timed out")));
		req.on("error", reject);
		req.end(body === undefined ? undefined : JSON.stringify(body));
	});
}

test("本機權杖採 0600、重啟不變;嚴格模式擋無權杖與錯誤權杖", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	assert.match(f.token, /^[a-f0-9]{64}$/);
	if (process.platform !== "win32") assert.equal(statSync(join(f.data, "local-token")).mode & 0o777, 0o600);
	for (const token of [undefined, "short", f.token + "0", randomBytes(32).toString("hex")]) {
		const response = await f.post("/api/ask", askPrivate(f), { origin: f.base, ...(token ? { "x-steward-local": token } : {}) });
		assert.equal(response.status, 401);
		assert.equal((await response.json()).login, true);
	}
	assert.equal((await f.post("/api/ask", askPrivate(f), { "x-steward-local": f.token })).status, 200);
	await f.restart();
	assert.equal(readFileSync(join(f.data, "local-token"), "utf8").trim(), f.token);
	const code = `import assert from "node:assert/strict"; import { hasLocalToken } from ${JSON.stringify(new URL("../src/terminal-auth.ts", import.meta.url).href)}; assert.equal(hasLocalToken({ headers: { "x-steward-local": process.env.TEST_TOKEN }, socket: { remoteAddress: "192.0.2.1" } }), false);`;
	await exec(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", code], { env: { ...f.env, TEST_TOKEN: f.token }, timeout: 5000 });
});

test("過渡期保留本機整合(舊版 CLI 沒帶 Origin 也可用),同一路徑只警告一次", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { requireLocalToken: false });
	for (let n = 0; n < 2; n++) assert.equal((await f.post("/api/ask", askPrivate(f), { origin: f.base })).status, 200);
	for (let n = 0; n < 2; n++) assert.equal((await f.request("/api/projects")).status, 200);
	assert.equal((await f.post("/api/ask", askPrivate(f))).status, 200);
	assert.equal((await f.post("/api/ask", askPrivate(f), { "sec-fetch-site": "cross-site" })).status, 403);
	assert.equal(f.output.split("/api/ask: 本機請求沒帶權杖").length - 1, 1);
	assert.equal(f.output.split("/api/projects: 本機請求沒帶權杖").length - 1, 1);
});

test("Tailscale 帳號標頭與舊允許清單不再免密碼", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { requireLocalToken: false });
	const headers = { "tailscale-user-login": "test@example.invalid", "x-forwarded-for": "100.64.1.2" };
	assert.equal((await f.request("/api/board", { headers })).status, 401);
	assert.equal((await f.post("/api/ask", askPrivate(f), { origin: f.base, ...headers })).status, 401);
	assert.equal((await (await f.request("/api/auth/status", { headers })).json()).authed, false);
});

test("密碼登入立即解鎖;背景請求不續期,鎖定時擋 API、SSE、程式碼與終端機", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { env: { STEWARD_UNLOCK_MS: "500" } });
	await f.login();
	assert.equal((await f.browser("/api/board")).status, 200);
	await sleep(250);
	assert.equal((await f.browser("/api/auth/status")).status, 200);
	await sleep(350);
	for (const path of ["/api/board", "/api/events", "/api/settings", "/api/code/unknown/tree", "/terminal/"]) await locked(await f.browser(path));
	const status = await (await f.browser("/api/auth/status")).json();
	assert.equal(status.authed, true);
	assert.equal(status.unlocked, false);
	assert.equal(await upgrade(f, { cookie: f.cookie, origin: f.base }), 401);
	assert.equal((await f.request("/api/health")).status, 200);
	assert.equal((await f.post("/api/clientlog", { event: "test" }, { origin: f.base })).status, 204);
	assert.equal((await f.post("/api/ask", askPrivate(f), { "x-steward-local": f.token })).status, 200);
	assert.equal((await f.browserPost("/api/auth/unlock", { password: PASSWORD })).status, 200);
	assert.equal((await f.browser("/api/board")).status, 200);
	assert.equal((await f.browserPost("/api/auth/lock")).status, 200);
	await locked(await f.browser("/api/board", { headers: { "x-steward-active": "1" } }));
});

test("期限內的 X-Steward-Active: 1 會續期,一般請求不會", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { env: { STEWARD_UNLOCK_MS: "500" } });
	await f.login();
	await sleep(250);
	assert.equal((await f.browser("/api/board", { headers: { "x-steward-active": "1" } })).status, 200);
	await sleep(300);
	assert.equal((await f.browser("/api/board")).status, 200);
	await sleep(300);
	await locked(await f.browser("/api/board"));
});

test("SSE 即使帶 Active 也不續期", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { env: { STEWARD_UNLOCK_MS: "500" } });
	await f.login();
	await sleep(250);
	const response = await f.browser("/api/events", { headers: { "x-steward-active": "1" } });
	assert.equal(response.status, 200);
	await response.body.cancel();
	await sleep(350);
	await locked(await f.browser("/api/board"));
});

test("閒置期限過後要重新登入,不是只要求解鎖", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { env: { STEWARD_IDLE_MS: "500", STEWARD_UNLOCK_MS: "10000" } });
	await f.login();
	await sleep(600);
	const response = await f.browser("/api/board");
	assert.equal(response.status, 401);
	assert.equal((await response.json()).login, true);
	assert.equal((await (await f.browser("/api/auth/status")).json()).authed, false);
});

test("session 只存雜湊與新欄位,一般請求不立刻寫檔,鎖定立即寫檔且重啟保留", { timeout: 20000 }, async (t) => {
	const f = await launch(t);
	await f.login({ "tailscale-user-login": "test@example.invalid", "user-agent": "auth-test", "x-forwarded-for": "100.64.1.2" });
	const file = join(f.data, "sessions.json");
	const token = f.cookie.split("=")[1];
	const id = createHash("sha256").update(token).digest("hex");
	const initial = readFileSync(file, "utf8");
	assert.ok(!initial.includes(token));
	const record = JSON.parse(initial)[id];
	assert.deepEqual(Object.keys(record).sort(), ["who", "how", "device", "ua", "createdAt", "lastUsedAt", "until", "unlockedUntil"].sort());
	assert.equal(record.how, "password");
	assert.equal(record.device, "test@example.invalid");
	assert.equal(record.ua, "auth-test");
	assert.equal(record.until - record.createdAt, 30 * 24 * 3600_000);
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
	await f.browser("/api/auth/status");
	assert.equal(readFileSync(file, "utf8"), initial);
	await f.browserPost("/api/auth/lock");
	assert.equal(JSON.parse(readFileSync(file, "utf8"))[id].unlockedUntil, 0);
	await f.restart();
	await locked(await f.browser("/api/board"));
	assert.equal((await f.browserPost("/api/auth/unlock", { password: PASSWORD })).status, 200);
	await f.restart();
	assert.equal((await f.browser("/api/board")).status, 200);
});

test("舊格式 session 與絕對過期的紀錄在啟動時丟棄", { timeout: 20000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const file = join(f.data, "sessions.json");
	const records = JSON.parse(readFileSync(file, "utf8"));
	Object.values(records)[0].until = Date.now() - 1;
	records["legacy-raw-token"] = { who: "local", until: Date.now() + 60000 };
	await f.stop();
	writeFileSync(file, JSON.stringify(records));
	await f.start();
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {});
	const response = await f.browser("/api/board");
	assert.equal(response.status, 401);
	assert.equal((await response.json()).login, true);
});

test("跨站 Origin、標明跨站的寫入與惡意 Host 都被擋;原生 App 沒帶 Origin 照常檢查登入", { timeout: 20000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	for (const origin of ["https://evil.example", "null"]) assert.equal((await f.post("/api/ask", askPrivate(f), { origin, "x-steward-local": f.token })).status, 403);
	assert.equal((await f.post("/api/ask", askPrivate(f), { cookie: f.cookie, "sec-fetch-site": "cross-site" })).status, 403);
	assert.equal((await f.post("/api/ask", askPrivate(f), { cookie: f.cookie })).status, 200);
	assert.equal((await f.post("/api/ask", askPrivate(f), { cookie: "steward_session=forged" })).status, 401);
	assert.equal(await raw(f, "/api/board", { host: "evil.example", cookie: f.cookie }), 421);
	assert.equal(await raw(f, "/api/health", { host: "evil.example@localhost" }), 421);
	assert.equal((await f.browserPost("/api/ask", askPrivate(f), { origin: `http://localhost:${f.port}` })).status, 200);
	assert.equal(await upgrade(f, { cookie: f.cookie, origin: "https://evil.example" }), 403);
	assert.equal(await upgrade(f, { cookie: f.cookie, host: "evil.example" }), 421);
});

test("publicUrl 的 Tailscale Host 與 Origin、設定的 host 都可通過", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { publicUrl: "https://test-box.example.ts.net:9443/", hosts: ["127.0.0.1", "192.0.2.55"] });
	assert.equal(await raw(f, "/api/auth/login", { host: "test-box.example.ts.net:9443", origin: "https://test-box.example.ts.net:9443" }, { password: PASSWORD }), 200);
	assert.equal(await raw(f, "/api/auth/login", { host: `192.0.2.55:${f.port}`, origin: `http://192.0.2.55:${f.port}` }, { password: PASSWORD }), 200);
});

test("首次設定密碼需要權杖或正確設定碼,設定完成後刪掉設定碼", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { password: false });
	const file = join(f.data, "setup-code");
	const code = readFileSync(file, "utf8").trim();
	assert.match(code, /^\d{8}$/);
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(f.output.split("首次設定碼:").length - 1, 1);
	assert.equal((await f.post("/api/auth/password", { next: PASSWORD }, { origin: f.base })).status, 403);
	assert.equal((await f.post("/api/auth/password", { next: PASSWORD, setupCode: "incorrect" }, { origin: f.base })).status, 403);
	assert.equal((await f.post("/api/auth/password", { next: PASSWORD, setupCode: code }, { "sec-fetch-site": "cross-site" })).status, 403);
	assert.equal((await f.post("/api/auth/password", { next: PASSWORD, setupCode: code }, { origin: f.base })).status, 200);
	assert.equal(existsSync(file), false);
	await f.login();
	assert.equal((await f.browser("/api/board")).status, 200);
});

test("首次設定可用本機權杖、不需要 Origin;改密碼清掉既有 session", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { password: false });
	assert.equal((await f.post("/api/auth/password", { next: PASSWORD }, { "x-steward-local": f.token })).status, 200);
	assert.equal(existsSync(join(f.data, "setup-code")), false);
	const first = await f.login();
	const second = await f.login();
	const response = await f.browserPost("/api/auth/password", { current: PASSWORD, next: "replacement-test-password" });
	assert.equal(response.status, 200);
	for (const cookie of [first, second]) assert.equal((await f.request("/api/board", { headers: { cookie } })).status, 401);
	assert.match(JSON.parse(readFileSync(join(f.data, "settings.json"), "utf8")).access.passwordHash, /^scrypt\$/);
});

test("來源錯五次鎖定、重啟保留、第二次加倍,24 小時無失敗才歸零", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { env: { STEWARD_LOCK_MS: "1500" } });
	const file = join(f.data, "auth-fails.json");
	const failFive = async () => {
		for (let n = 0; n < 5; n++) assert.equal((await f.post("/api/auth/login", { password: "wrong" }, { origin: f.base })).status, 401);
		assert.equal((await f.post("/api/auth/login", { password: PASSWORD }, { origin: f.base })).status, 403);
		return JSON.parse(readFileSync(file, "utf8")).sources.local;
	};
	const first = await failFive();
	assert.equal(first.until - first.lastFailureAt, 1500);
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
	await f.restart();
	assert.equal((await f.post("/api/auth/login", { password: PASSWORD }, { origin: f.base })).status, 403);
	await sleep(Math.max(0, first.until - Date.now()) + 50);
	const second = await failFive();
	assert.equal(second.until - second.lastFailureAt, 3000);
	await f.stop();
	const state = JSON.parse(readFileSync(file, "utf8"));
	state.sources.local.lastFailureAt = Date.now() - 25 * 3600_000;
	writeFileSync(file, JSON.stringify(state));
	await f.start();
	const reset = await failFive();
	assert.equal(reset.until - reset.lastFailureAt, 1500);
});

test("所有來源合計錯二十次會全域暫停登入與解鎖,重啟不歸零", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	for (let n = 0; n < 20; n++) assert.equal((await f.post("/api/auth/login", { password: "wrong" }, { origin: f.base, "x-forwarded-for": `192.0.2.${Math.floor(n / 4) + 1}` })).status, 401);
	const file = join(f.data, "auth-fails.json");
	const state = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(state.recent.length, 20);
	assert.equal(state.until - state.recent.at(-1), 15 * 60000);
	assert.equal((await f.browserPost("/api/auth/unlock", { password: PASSWORD })).status, 403);
	await f.restart();
	const response = await f.post("/api/auth/login", { password: PASSWORD }, { origin: f.base, "x-forwarded-for": "192.0.2.99" });
	assert.equal(response.status, 403);
	assert.match((await response.json()).error, /暫停 15 分鐘/);
	assert.equal(f.output.split("有人一直輸錯管家密碼,密碼登入暫停 15 分鐘").length - 1, 1);
});

test("用路徑問隱私專案或未追蹤隱私路徑會回 PRIVATE_NOTE,不呼叫模型", { timeout: 20000 }, async (t) => {
	const f = await launch(t);
	const headers = { "x-steward-local": f.token };
	for (const question of [`${f.projects.secret.root}/ 做到哪了`, "~/projects/secret 做到哪了", `${f.privatePath}/notes 做到哪了`, `看看 ${f.privatePath}?`]) {
		const response = await f.post("/api/ask", { cwd: f.projects.normal.root, question }, headers);
		assert.equal(response.status, 200);
		const data = await response.json();
		assert.match(data.answer, /是隱私專案,內容不對其他專案開放/);
		assert.doesNotMatch(data.answer, /管家沒有回答|undefined/);
	}
	const cross = await f.post("/api/ask", { cwd: f.home, project: f.projects.normal.name, question: `${f.projects.secret.root} 做到哪了` }, headers);
	assert.match((await cross.json()).answer, /是隱私專案/);
	const cwd = join(f.privatePath, "not-a-project");
	const fromPath = await f.post("/api/ask", { cwd, question: "做到哪了" }, headers);
	assert.match((await fromPath.json()).answer, /是隱私專案/);
	for (const project of [undefined, f.projects.normal.name]) {
		const query = new URLSearchParams({ cwd, format: "json", ...(project ? { project } : {}) });
		const response = await f.request("/api/brief?" + query, { headers });
		assert.equal(response.status, 200);
		assert.match((await response.json()).text, /是隱私專案/);
	}
});

test("解鎖與登入共用來源失敗次數,登出立即移除 session", { timeout: 20000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	for (let n = 0; n < 2; n++) assert.equal((await f.browserPost("/api/auth/unlock", { password: "wrong" })).status, 401);
	for (let n = 0; n < 3; n++) assert.equal((await f.browserPost("/api/auth/login", { password: "wrong" })).status, 401);
	assert.equal((await f.browserPost("/api/auth/unlock", { password: PASSWORD })).status, 403);
	assert.equal((await f.browserPost("/api/auth/logout")).status, 200);
	assert.deepEqual(JSON.parse(readFileSync(join(f.data, "sessions.json"), "utf8")), {});
	assert.equal((await f.browser("/api/board")).status, 401);
});

test("ttyd 轉接在解鎖時可用;WebDAV 不受 Origin、Host 與解鎖閘門影響", { timeout: 20000 }, async (t) => {
	const f = await launch(t);
	let forwarded;
	const upstream = createHttpServer((req, res) => { forwarded = req.headers; res.end("terminal fixture"); });
	let wsHeaders;
	upstream.on("upgrade", (req, socket) => {
		wsHeaders = req.headers;
		socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
	});
	await new Promise((resolve, reject) => { upstream.once("error", reject); upstream.listen(Number(f.env.STEWARD_TERMINAL_PORT), "127.0.0.1", resolve); });
	t.after(() => new Promise((resolve) => upstream.close(resolve)));
	await f.login();
	const response = await f.browser("/terminal/", { headers: { "x-steward-user": "forged", "x-steward-local": f.token, authorization: "forged" } });
	assert.equal(response.status, 200);
	assert.equal(await response.text(), "terminal fixture");
	assert.equal(forwarded["x-steward-user"], "steward");
	assert.equal(forwarded["x-steward-local"], undefined);
	assert.equal(forwarded.authorization, undefined);
	assert.equal(await upgrade(f, { cookie: f.cookie, origin: f.base, "x-steward-user": "forged", "x-steward-local": f.token }), 101);
	assert.equal(wsHeaders["x-steward-user"], "steward");
	assert.equal(wsHeaders["x-steward-local"], undefined);
	writeFileSync(join(f.projects.normal.root, "example.docx"), "Office fixture");
	const linkResponse = await f.browserPost(`/api/code/${f.projects.normal.id}/office/link`, { path: "example.docx" });
	assert.equal(linkResponse.status, 200);
	const { token } = await linkResponse.json();
	await f.browserPost("/api/auth/lock");
	assert.equal(await raw(f, `/dav/${token}/example.docx`, { host: "office.example" }), 200);
	const write = await f.request(`/dav/${token}/example.docx`, { method: "PUT", body: "updated Office fixture" });
	assert.equal(write.status, 204);
	await locked(await f.browser("/terminal/"));
});

test("CLI、MCP 與 pi 簡報都會使用 STEWARD_DATA_DIR 的本機權杖", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	const env = { ...f.env, STEWARD_URL: f.base };
	const cli = await exec(process.execPath, [join(ROOT, "bin/steward.mjs"), "projects"], { env, timeout: 5000 });
	assert.match(cli.stdout, /Public test/);
	mkdirSync(join(f.home, ".agent-steward"));
	writeFileSync(join(f.home, ".agent-steward", "local-token"), f.token, { mode: 0o600 });
	const defaultEnv = { ...env };
	delete defaultEnv.STEWARD_DATA_DIR;
	assert.match((await exec(process.execPath, [join(ROOT, "bin/steward.mjs"), "projects"], { env: defaultEnv, timeout: 5000 })).stdout, /Public test/);
	const child = spawn(process.execPath, [join(ROOT, "bin/steward.mjs"), "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", (chunk) => { output += chunk; });
	child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "steward_ask", arguments: askPrivate(f) } }) + "\n");
	const code = await within(new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }), 5000).finally(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
	assert.equal(code, 0);
	assert.match(JSON.parse(output).result.content[0].text, /是隱私專案/);
	assert.equal(JSON.parse(output).result.isError, undefined);
	const script = `
		import assert from "node:assert/strict";
		import extension from ${JSON.stringify(new URL("../integrations/pi/steward-brief.ts", import.meta.url).href)};
		const handlers = new Map(); extension({ on: (name, fn) => handlers.set(name, fn) });
		const r = await handlers.get("before_agent_start")({ messageType: "user" }, { cwd: ${JSON.stringify(f.projects.normal.root)} });
		assert.match(r.message.content, /fixture progress/);
	`;
	await exec(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { env, timeout: 5000 });
});
