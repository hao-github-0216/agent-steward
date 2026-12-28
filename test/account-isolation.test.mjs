import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { localSession } from "./helpers/local-session.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
const PASSWORD = "account-isolation-test-password";
const TTYD = spawnSync(process.platform === "win32" ? "where" : "which", ["ttyd"], { encoding: "utf8" }).stdout?.trim().split(/\r?\n/)[0];

async function within(promise, ms = 5000) {
	let timer;
	try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("隔離測試逾時")), ms); })]); }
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
async function fixture(t, { desktop = false, longPath = false, terminal = false, fakeTerminal = false, platform = process.platform } = {}) {
	const home = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "steward-account-"));
	const data = join(home, longPath ? "long-data-directory-".repeat(8) : "data");
	mkdirSync(data, { recursive: true });
	const port = await freePort();
	let terminalPort;
	do { terminalPort = await freePort(); } while (terminalPort === port);
	writeFileSync(join(data, "settings.json"), JSON.stringify({ server: { port, terminalPort, hosts: ["127.0.0.1"], tailnetBindReviewed: true, publicUrl: "" }, access: { passwordHash: "", requireLocalToken: false }, aiDetected: true, setupDone: true, patrol: { enabled: false }, push: { relay: "" }, notify: { kind: "none" } }));
	const herdr = join(home, process.platform === "win32" ? "herdr.cmd" : "herdr");
	writeFileSync(herdr, process.platform === "win32" ? '@echo off\r\nif not "%~1"=="" (echo {}& exit /b)\r\necho ACCOUNT_TERMINAL_READY\r\nmore\r\n' : '#!/bin/sh\nif [ "$#" -gt 0 ]; then printf \'{"result":{"panes":[],"workspaces":[]}}\\n\'; exit 0; fi\nprintf "ACCOUNT_TERMINAL_READY\\n"\nwhile IFS= read -r line; do printf "%s\\n" "$line"; done\n', { mode: 0o755 });
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith("STEWARD_") || key.startsWith("HERDR_")) delete env[key];
	Object.assign(env, { HOME: home, USERPROFILE: home, STEWARD_DATA_DIR: data, STEWARD_HOSTS: "127.0.0.1", STEWARD_PORT: String(port), STEWARD_TERMINAL_PORT: String(terminalPort), STEWARD_APP_DIR: ROOT, XDG_CONFIG_HOME: home, APPDATA: home, HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(home, "fake-herdr.sock") });
	if (desktop) Object.assign(env, { STEWARD_DESKTOP: "1", STEWARD_DESKTOP_TOKEN: randomBytes(32).toString("hex") });
	if (platform !== process.platform) {
		const preload = join(home, "platform.mjs");
		writeFileSync(preload, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`);
		env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`;
	}
	const f = { home, data, env, port, terminalPort, base: `http://127.0.0.1:${port}`, children: [], output: "" };
	f.request = (path, init = {}) => fetch(f.base + path, { ...init, signal: init.signal ?? AbortSignal.timeout(5000), headers: { connection: "close", ...init.headers } });
	f.post = (path, body = {}, headers = {}) => f.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	f.start = (entry, ready) => new Promise((resolve, reject) => {
		// Windows 的 kill 是強制結束,終端機來不及收掉 ttyd;改成和桌面 App 一樣用關閉 stdin 通知它結束
		const byStdin = process.platform === "win32" && entry === "terminal-runner.ts";
		const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", entry)], { cwd: ROOT, env: byStdin ? { ...env, STEWARD_DESKTOP: "1" } : env, stdio: [desktop || byStdin ? "pipe" : "ignore", "pipe", "pipe"] });
		const closed = new Promise((done) => child.once("close", done));
		const stop = () => { if (byStdin) child.stdin.end(); else child.kill("SIGTERM"); };
		f.children.push({ child, closed, stop });
		let output = "";
		const timer = setTimeout(() => reject(new Error(`${entry} 未就緒`)), 15000);
		const collect = (chunk) => { output += chunk; f.output += chunk; if (ready(output)) { clearTimeout(timer); resolve(child); } };
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		child.once("error", (error) => { clearTimeout(timer); reject(error); });
		child.once("close", () => { clearTimeout(timer); reject(new Error(`${entry} 提前結束`)); });
	});
	t.after(async () => {
		// 先關程式再刪資料夾:Windows 不能刪除使用中的檔案
		try {
			for (const { child, closed, stop } of f.children.toReversed()) {
				if (child.exitCode === null && child.signalCode === null) stop();
				try { await within(closed, 4500); } catch { child.kill("SIGKILL"); await within(closed, 2000); }
			}
		} finally { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
	});
	await f.start("main.ts", (output) => output.includes(`[server] ${f.base}`));
	f.token = readFileSync(join(data, "local-token"), "utf8").trim();
	f.ticket = async (headers = { "x-steward-local": f.token }) => {
		const response = await f.post("/api/auth/ticket", {}, headers);
		assert.equal(response.status, 200);
		return (await response.json()).ticket;
	};
	if (terminal) {
		const run = join(data, "run");
		mkdirSync(run, { recursive: true });
		if (process.platform !== "win32") chmodSync(run, 0o777);
		if (!TTYD || fakeTerminal) {
			const fake = join(home, "fake-ttyd.mjs");
			writeFileSync(fake, `
				import { createServer } from "node:http";
				import { createHash } from "node:crypto";
				const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
				const header = option("--auth-header").toLowerCase();
				const server = createServer((req, res) => { res.statusCode = req.headers[header] === "steward" ? 200 : 407; res.end("ttyd fixture"); });
				server.on("upgrade", (req, socket) => {
					if (req.headers[header] !== "steward") return socket.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
					const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
					socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\nSec-WebSocket-Protocol: tty\\r\\n\\r\\n");
					socket.on("error", () => {});
					socket.once("data", () => { const out = Buffer.from("0ACCOUNT_TERMINAL_READY"); socket.write(Buffer.concat([Buffer.from([130, out.length]), out])); });
				});
				const ready = () => console.log("Listening on test endpoint");
				if (process.platform === "win32") server.listen(Number(option("--port")), "127.0.0.1", ready);
				else server.listen(option("--interface"), ready);
				process.on("SIGTERM", () => { server.close(); process.exit(0); });
			`);
			const preload = join(home, "fake-ttyd-loader.mjs");
			writeFileSync(preload, `import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module"; const original = cp.spawn; cp.spawn = (exe, args, options) => original(exe, exe === process.execPath ? [${JSON.stringify(fake)}, ...args] : args, options); syncBuiltinESMExports();`);
			env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`;
		}
		env.STEWARD_TTYD_BIN = fakeTerminal ? process.execPath : TTYD || process.execPath;
		await f.start("terminal-runner.ts", (output) => /Listening on|Listening at/.test(output));
		f.endpoint = JSON.parse(readFileSync(join(data, "run", "ttyd.json"), "utf8"));
	}
	return f;
}
function upgrade(f, headers = {}) {
	return within(new Promise((resolve, reject) => {
		const socket = connect(f.port, "127.0.0.1");
		let buffer = "";
		socket.on("error", reject);
		socket.once("connect", () => socket.write(["GET /terminal/ws HTTP/1.1", `Host: 127.0.0.1:${f.port}`, "Connection: Upgrade", "Upgrade: websocket", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "Sec-WebSocket-Protocol: tty", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n")));
		socket.on("data", (chunk) => { buffer += chunk.toString(); if (buffer.includes("\r\n\r\n")) { socket.destroy(); resolve(Number(buffer.match(/^HTTP\/1\.1 (\d+)/)?.[1])); } });
		socket.once("close", () => { if (!buffer) reject(new Error("WebSocket 未回應")); });
	}));
}

for (const desktop of [false, true]) test(`本機無證明的 agent 與網頁請求全被擋(desktop=${desktop})`, async (t) => {
	const f = await fixture(t, { desktop });
	for (const [method, path] of [["GET", "/api/brief"], ["POST", "/api/ask"], ["POST", "/api/report"], ["GET", "/api/projects"], ["POST", "/api/patrol/run"], ["GET", "/api/branch"], ["GET", "/api/settings"], ["GET", "/api/code/unknown/tree"], ["GET", "/terminal/"]]) {
		const response = await f.request(path, { method });
		assert.ok([401, 403].includes(response.status), `${method} ${path} 必須拒絕未登入請求`);
	}
	assert.ok([401, 403].includes(await upgrade(f, { "x-steward-user": "steward" })));
	const status = await (await f.request("/api/auth/status")).json();
	assert.equal(status.authed, false);
	assert.equal(status.needsLocalProof, true);
	assert.equal(Object.hasOwn(status, "setupCode"), false);
});

test("票券需要正確的本機或桌面權杖,限本機且只能兌換一次", async (t) => {
	const f = await fixture(t, { desktop: true });
	for (const headers of [{}, { "x-steward-local": "wrong" }, { "x-steward-desktop": "wrong" }, { "x-steward-local": f.token, "x-forwarded-for": "192.0.2.3" }]) assert.equal((await f.post("/api/auth/ticket", {}, headers)).status, 403);
	const ticket = await f.ticket({ "x-steward-desktop": f.env.STEWARD_DESKTOP_TOKEN });
	assert.ok(/^[a-f0-9]{64}$/.test(ticket), "票券格式正確");
	assert.equal((await f.post("/api/auth/ticket/redeem", { ticket }, { "x-forwarded-for": "100.64.1.2" })).status, 403);
	const redeemed = await f.post("/api/auth/ticket/redeem", { ticket });
	assert.equal(redeemed.status, 200);
	const cookie = redeemed.headers.get("set-cookie").split(";")[0];
	assert.equal((await f.post("/api/auth/ticket/redeem", { ticket })).status, 401);
	const status = await (await f.request("/api/auth/status", { headers: { cookie } })).json();
	assert.equal(status.how, "local");
	assert.equal(status.unlocked, true);
	assert.equal((await f.request("/api/settings", { headers: { cookie } })).status, 200);
	assert.equal((await f.request("/api/settings", { headers: { cookie, "x-forwarded-for": "192.0.2.3" } })).status, 403);
	assert.equal((await f.request("/api/settings", { headers: { cookie, "tailscale-user-login": "user@example.invalid" } })).status, 403);
	const sessions = readFileSync(join(f.data, "sessions.json"), "utf8");
	assert.equal(sessions.includes(ticket), false);
	assert.equal(f.output.includes(ticket), false);
	assert.equal(f.output.includes(f.token), false);
	assert.equal(f.output.includes(readFileSync(join(f.data, "setup-code"), "utf8").trim()), false);
});

test("設定碼也可建立 local session,失敗次數與密碼共用", async (t) => {
	const f = await fixture(t);
	const setupCode = readFileSync(join(f.data, "setup-code"), "utf8").trim();
	const response = await f.post("/api/auth/ticket/redeem", { setupCode });
	assert.equal(response.status, 200);
	const cookie = response.headers.get("set-cookie").split(";")[0];
	assert.equal((await f.request("/api/settings", { headers: { cookie } })).status, 200);
	for (let i = 0; i < 5; i++) assert.equal((await f.post("/api/auth/ticket/redeem", { setupCode: "wrong" })).status, 401);
	assert.equal((await f.post("/api/auth/ticket/redeem", { setupCode })).status, 403);
	assert.equal(JSON.parse(readFileSync(join(f.data, "auth-fails.json"), "utf8")).sources.local.locks, 1);
	// 別的帳號把設定碼試到鎖住,本人仍能用票券登入
	await localSession(f.base, f.data);
});

test("首次設密碼的設定碼不能無限次猜", async (t) => {
	const f = await fixture(t);
	const setupCode = readFileSync(join(f.data, "setup-code"), "utf8").trim();
	for (let i = 0; i < 5; i++) assert.equal((await f.post("/api/auth/password", { next: PASSWORD, setupCode: "wrong" })).status, 403);
	assert.equal((await f.post("/api/auth/password", { next: PASSWORD, setupCode })).status, 403);
	assert.equal((await (await f.request("/api/auth/status")).json()).hasPassword, false);
	assert.equal((await f.post("/api/auth/password", { next: PASSWORD }, { "x-steward-local": f.token })).status, 200);
});

test("資料目錄啟動後只有本人能進入", { skip: process.platform === "win32" && "Windows 由使用者資料夾的權限保護" }, async (t) => {
	const f = await fixture(t);
	assert.equal(statSync(f.data).mode & 0o777, 0o700);
});

test("local session 永遠解鎖、重啟後仍可用,設密碼後舊 cookie 與票券失效", async (t) => {
	const f = await fixture(t);
	const cookie = await localSession(f.base, f.data);
	assert.equal((await f.post("/api/auth/lock", {}, { cookie })).status, 200);
	assert.equal((await f.request("/api/settings", { headers: { cookie } })).status, 200);
	const { child, closed } = f.children[0];
	child.kill("SIGTERM");
	await within(closed);
	await f.start("main.ts", (output) => output.includes(`[server] ${f.base}`));
	assert.equal((await f.request("/api/settings", { headers: { cookie } })).status, 200);
	const ticket = await f.ticket();
	assert.equal((await f.post("/api/auth/password", { next: PASSWORD }, { cookie })).status, 200);
	assert.equal((await f.request("/api/settings", { headers: { cookie } })).status, 401);
	assert.equal(await f.ticket(), null);
	assert.equal((await f.post("/api/auth/ticket/redeem", { ticket })).status, 403);
});

test("票券 60 秒後過期且不落地保存", { timeout: 75000 }, async (t) => {
	const f = await fixture(t);
	const ticket = await f.ticket();
	const issued = Date.now();
	await new Promise((resolve) => setTimeout(resolve, 60100));
	assert.ok(Date.now() - issued >= 60000);
	assert.equal((await f.post("/api/auth/ticket/redeem", { ticket })).status, 401);
	assert.equal(existsSync(join(f.data, "tickets.json")), false);
});

for (const longPath of [false, true]) test(`${TTYD ? "真 ttyd" : "ttyd fixture"} 只聽受保護的 socket,登入後 HTTP 與 WebSocket 可用(longPath=${longPath})`, { timeout: 25000 }, async (t) => {
	const f = await fixture(t, { terminal: true, longPath });
	if (process.platform === "win32") {
		assert.equal(f.endpoint.port, f.terminalPort);
		assert.ok(/^X-Steward-[a-f0-9]{32}$/.test(f.endpoint.header));
	} else {
		assert.deepEqual(Object.keys(f.endpoint), ["socket"]);
		assert.equal(f.endpoint.socket.startsWith(join(f.data, "run")), !longPath);
		assert.equal(statSync(dirname(f.endpoint.socket)).mode & 0o777, 0o700);
		assert.ok(Buffer.byteLength(f.endpoint.socket) <= 100);
		assert.equal(statSync(join(f.data, "run")).mode & 0o777, 0o700);
		await assert.rejects(new Promise((resolve, reject) => { const socket = connect(f.terminalPort, "127.0.0.1"); socket.once("connect", () => { socket.destroy(); resolve(); }); socket.once("error", reject); }));
		const runner = f.children.at(-1).child;
		const pid = JSON.parse(readFileSync(join(f.data, "run", "ttyd.pid"), "utf8")).pid;
		if (process.platform === "darwin") {
			const result = await exec("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-t"]).catch((error) => ({ stdout: error.stdout, code: error.code }));
			assert.equal(result.stdout.trim(), "", "ttyd 不得有任何 TCP 監聽");
		}
		assert.ok(runner.pid > 0);
	}
	if (process.platform !== "win32") assert.equal(statSync(join(f.data, "run", "ttyd.json")).mode & 0o777, 0o600);
	assert.ok([401, 403].includes((await f.request("/terminal/", { headers: { "x-steward-user": "steward" } })).status));
	const cookie = await localSession(f.base, f.data);
	const response = await f.request("/terminal/", { headers: { cookie } });
	assert.equal(response.status, 200);
	assert.match(await response.text(), /ttyd|xterm/i);
	assert.equal(await upgrade(f, { cookie, origin: f.base }), 101);
	const echoed = await within(new Promise((resolve, reject) => {
		const req = httpRequest(f.base + "/terminal/ws", { headers: { cookie, origin: f.base, connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": randomBytes(16).toString("base64"), "sec-websocket-version": "13", "sec-websocket-protocol": "tty" } });
		req.once("error", reject);
		req.once("upgrade", (_, socket, head) => {
			let data = head.toString();
			const message = Buffer.from(JSON.stringify({ AuthToken: "", columns: 80, rows: 24 }));
			const mask = randomBytes(4), frame = Buffer.alloc(message.length + 6);
			frame[0] = 0x81; frame[1] = 0x80 | message.length; mask.copy(frame, 2);
			for (let i = 0; i < message.length; i++) frame[6 + i] = message[i] ^ mask[i % 4];
			socket.write(frame);
			socket.on("error", reject);
			socket.on("data", (chunk) => { data += chunk.toString(); if (data.includes("ACCOUNT_TERMINAL_READY")) { socket.destroy(); resolve(true); } });
		});
		req.end();
	}));
	assert.equal(echoed, true);
	const terminal = f.children.at(-1);
	terminal.stop();
	await within(terminal.closed);
	assert.equal(existsSync(join(f.data, "run", "ttyd.json")), false);
	if (f.endpoint.socket) assert.equal(existsSync(f.endpoint.socket), false);
	assert.equal((await f.request("/terminal/", { headers: { cookie } })).status, 502);
	assert.equal(await upgrade(f, { cookie, origin: f.base }), 502);
});

test("Windows 轉接依每次啟動的秘密標頭連線,偽造固定標頭無效(平台注入)", { timeout: 20000 }, async (t) => {
	const f = await fixture(t, { terminal: true, platform: "win32" });
	assert.equal(f.endpoint.port, f.terminalPort);
	assert.ok(/^X-Steward-[a-f0-9]{32}$/.test(f.endpoint.header));
	assert.equal(f.output.includes(f.endpoint.header), false, "秘密標頭不能出現在紀錄");
	const direct = await new Promise((resolve, reject) => {
		const req = httpRequest({ hostname: "127.0.0.1", port: f.terminalPort, path: "/terminal/", headers: { "X-Steward-User": "steward", connection: "close" } }, (res) => { res.resume(); res.once("end", () => resolve(res.statusCode)); });
		req.once("error", reject); req.end();
	});
	assert.equal(direct, 407, "ttyd 要求轉接層提供有效的認證標頭");
	const cookie = await localSession(f.base, f.data);
	assert.equal((await f.request("/terminal/", { headers: { cookie, "x-steward-user": "forged", "x-steward-custom": "forged" } })).status, 200);
	assert.equal(await upgrade(f, { cookie, origin: f.base, "x-steward-user": "forged", "x-steward-custom": "forged" }), 101);
	const before = f.endpoint.header, terminal = f.children.at(-1);
	terminal.stop();
	await within(terminal.closed);
	await f.start("terminal-runner.ts", (output) => /Listening on|Listening at/.test(output));
	const next = JSON.parse(readFileSync(join(f.data, "run", "ttyd.json"), "utf8"));
	assert.equal(next.header === before, false, "每次啟動要換標頭");
	assert.equal((await f.request("/terminal/", { headers: { cookie } })).status, 200);
});

test("沒有 ttyd 時的隔離替身仍由真 terminal-runner 啟動及寫入連線資訊", async (t) => {
	const f = await fixture(t, { terminal: true, fakeTerminal: true });
	const cookie = await localSession(f.base, f.data);
	assert.equal((await f.request("/terminal/", { headers: { cookie } })).status, 200);
	assert.equal(await upgrade(f, { cookie, origin: f.base }), 101);
});

test("前端先移除票券並保留 query/hash,其他 API 等兌換完成才送出", async () => {
	const html = readFileSync(join(ROOT, "web", "index.html"), "utf8").replaceAll("\r\n", "\n");
	let release, redeem, historyUrl, fetched = 0;
	const pending = new Promise((resolve) => { release = resolve; });
	const context = {
		location: { hash: "#terminal&ticket=" + "a".repeat(64), pathname: "/", search: "?settings=access", origin: "http://localhost:12345", href: "http://localhost:12345/?settings=access#terminal" },
		history: { replaceState: (_, __, url) => { historyUrl = url; } },
		authRequest: (path, proof) => { redeem = { path, valid: /^[a-f0-9]{64}$/.test(proof.ticket) }; return pending; },
		Promise, URL, Headers, Request, Date, lastActivityAt: 0, ACTIVE_WINDOW_MS: 1,
		window: { fetch: async () => { fetched++; return new Response("{}", { status: 200 }); } },
	};
	const start = html.indexOf("const localTicketBoot = (() => {");
	const end = html.indexOf("let localAuthenticated", start);
	runInNewContext(html.slice(start, end) + "\nglobalThis.localTicketBoot = localTicketBoot;", context);
	assert.equal(historyUrl, "/?settings=access#terminal");
	assert.deepEqual(redeem, { path: "/api/auth/ticket/redeem", valid: true });
	const fetchStart = html.indexOf("{\n\tconst realFetch = window.fetch.bind(window);");
	const fetchEnd = html.indexOf("\nsetInterval(() => {", fetchStart);
	runInNewContext(html.slice(fetchStart, fetchEnd), context);
	const request = context.window.fetch("/api/board");
	assert.equal(fetched, 0);
	release({ ok: true });
	assert.equal((await request).status, 200);
	assert.equal(fetched, 1);
});

test("CLI、MCP 與 pi 在沒有埠設定時回到 8791,以假的 fetch 驗證而不連正式埠", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "steward-base-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const capture = join(home, "url.json"), preload = join(home, "fetch.mjs");
	writeFileSync(preload, `import { writeFileSync } from "node:fs"; globalThis.fetch = async input => { const url = new URL(input); writeFileSync(process.env.CAPTURE_URL, JSON.stringify({ port: url.port }), { mode: 0o600 }); return new Response(JSON.stringify({ projects: [], project: { kind: "project", state: { updatedAt: "2026-01-01" } }, text: "fixture" })); };`);
	const env = { ...process.env, HOME: home, USERPROFILE: home, STEWARD_DATA_DIR: join(home, "missing"), CAPTURE_URL: capture, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
	delete env.STEWARD_URL;
	delete env.STEWARD_PORT;
	await exec(process.execPath, [join(ROOT, "bin/steward.mjs"), "projects"], { env, timeout: 5000 });
	assert.equal(JSON.parse(readFileSync(capture, "utf8")).port, "8791");
	const script = `import { runMcp } from ${JSON.stringify(new URL("../bin/mcp.mjs", import.meta.url).href)}; await runMcp();`;
	const mcp = spawn(process.execPath, ["--input-type=module", "-e", script], { env, stdio: ["pipe", "pipe", "pipe"] });
	mcp.stdout.resume(); mcp.stderr.resume();
	const exited = new Promise((resolve) => mcp.once("close", resolve));
	mcp.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "steward_projects" } }) + "\n");
	try { assert.equal(await within(exited), 0); } finally { if (mcp.exitCode === null) mcp.kill("SIGKILL"); }
	assert.equal(JSON.parse(readFileSync(capture, "utf8")).port, "8791");
	const pi = `import extension from ${JSON.stringify(new URL("../integrations/pi/steward-brief.ts", import.meta.url).href)}; const handlers = new Map(); extension({ on: (name, fn) => handlers.set(name, fn) }); await handlers.get("before_agent_start")({ messageType: "user" }, { cwd: process.env.HOME });`;
	await exec(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", pi], { env, timeout: 5000 });
	assert.equal(JSON.parse(readFileSync(capture, "utf8")).port, "8791");
});

test("CLI、MCP 與 pi 的埠依序採 URL、環境變數與設定檔", { timeout: 25000 }, async (t) => {
	const f = await fixture(t);
	const configured = JSON.parse(readFileSync(join(f.data, "settings.json"), "utf8"));
	const unused = await freePort();
	for (const source of ["settings", "port", "url"]) {
		const env = { ...f.env };
		delete env.STEWARD_PORT;
		delete env.STEWARD_URL;
		configured.server.port = source === "settings" ? f.port : unused;
		writeFileSync(join(f.data, "settings.json"), JSON.stringify(configured));
		if (source !== "settings") env.STEWARD_PORT = String(f.port);
		if (source === "url") { env.STEWARD_PORT = String(unused); env.STEWARD_URL = f.base; }
		assert.equal(typeof (await exec(process.execPath, [join(ROOT, "bin/steward.mjs"), "projects"], { env, timeout: 5000 })).stdout, "string");
		const mcp = spawn(process.execPath, [join(ROOT, "bin/steward.mjs"), "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
		let output = "";
		mcp.stdout.on("data", (chunk) => { output += chunk; });
		const exited = new Promise((resolve) => mcp.once("close", resolve));
		mcp.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "steward_projects" } }) + "\n");
		try { assert.equal(await within(exited), 0); } finally { if (mcp.exitCode === null) mcp.kill("SIGKILL"); }
		assert.equal(JSON.parse(output).result.isError, undefined);
		const script = `
			import assert from "node:assert/strict";
			const original = globalThis.fetch; let called = false;
			globalThis.fetch = (url, init) => { assert.ok(String(url).startsWith(${JSON.stringify(f.base + "/api/brief?")})); called = true; return original(url, init); };
			const { default: extension } = await import(${JSON.stringify(new URL("../integrations/pi/steward-brief.ts", import.meta.url).href)});
			const handlers = new Map(); extension({ on: (name, fn) => handlers.set(name, fn) });
			await handlers.get("before_agent_start")({ messageType: "user" }, { cwd: process.env.HOME });
			assert.equal(called, true);
		`;
		await exec(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { env, timeout: 5000 });
	}
});

test("steward board 先拿票券,保留 query/hash,只有打不開瀏覽器才印含票券網址", { timeout: 20000 }, async (t) => {
	const f = await fixture(t);
	const opened = join(f.home, "opened.json"), preload = join(f.home, "capture-open.mjs");
	writeFileSync(preload, `import cp from "node:child_process"; import { writeFileSync } from "node:fs"; import { syncBuiltinESMExports } from "node:module"; cp.execFileSync = (command, args) => { writeFileSync(process.env.OPEN_RESULT, JSON.stringify({ command, args }), { mode: 0o600 }); if (process.env.OPEN_FAIL === "1") throw new Error("fixture browser unavailable"); return Buffer.alloc(0); }; syncBuiltinESMExports();`);
	for (const platform of ["darwin", "linux", "win32"]) {
		const platformFile = join(f.home, `platform-${platform}.mjs`);
		writeFileSync(platformFile, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`);
		for (const failed of [false, true]) {
			const env = { ...f.env, STEWARD_URL: f.base + "/?settings=access#terminal", OPEN_RESULT: opened, OPEN_FAIL: failed ? "1" : "0" };
			env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href} --import=${pathToFileURL(platformFile).href}`;
			const { stdout } = await exec(process.execPath, [join(ROOT, "bin/steward.mjs"), "board"], { env, timeout: 5000 });
			const captured = JSON.parse(readFileSync(opened, "utf8"));
			assert.equal(captured.command, platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : "rundll32.exe");
			const url = new URL(captured.args.at(-1));
			assert.equal(url.hostname, "localhost");
			assert.equal(url.search, "?settings=access");
			assert.ok(/^#terminal&ticket=[a-f0-9]{64}$/.test(url.hash));
			assert.equal(stdout.includes("ticket="), failed);
			const ticket = url.hash.split("ticket=")[1];
			assert.equal((await f.post("/api/auth/ticket/redeem", { ticket })).status, 200);
		}
	}
});

for (const remote of [false, true]) test(`服務綁定衝突時使用 ports 邏輯並記錄結果(remote=${remote},owner=注入 other)`, { timeout: 20000 }, async (t) => {
	const f = await fixture(t);
	f.children[0].child.kill("SIGTERM");
	await within(f.children[0].closed);
	const occupant = createServer();
	await new Promise((resolve, reject) => { occupant.once("error", reject); occupant.listen(0, "127.0.0.1", resolve); });
	t.after(() => new Promise((resolve) => occupant.close(resolve)));
	const port = occupant.address().port;
	assert.ok(![8791, 8792, 8793].includes(port));
	const file = join(f.data, "settings.json"), config = JSON.parse(readFileSync(file, "utf8"));
	Object.assign(config.server, { port, publicUrl: remote ? "https://account-isolation.example.invalid/" : "" });
	writeFileSync(file, JSON.stringify(config));
	const initial = readFileSync(file, "utf8");
	const preload = join(f.home, "other-owner.mjs"), portsUrl = new URL("../src/ports.ts", import.meta.url).href;
	writeFileSync(preload, `import { mock } from "node:test"; import { resolvePorts } from ${JSON.stringify(portsUrl)}; mock.module(${JSON.stringify(portsUrl)}, { namedExports: { resolvePorts: () => resolvePorts({ getOwner: async value => value === ${port} ? "other" : "free" }) } });`);
	const env = { ...f.env };
	delete env.STEWARD_PORT;
	delete env.STEWARD_TERMINAL_PORT;
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--experimental-test-module-mocks", "--import", pathToFileURL(preload).href, join(ROOT, "src/main.ts")], { env, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
	const closed = new Promise((resolve) => child.once("close", resolve));
	f.children.push({ child, closed, stop: () => child.kill("SIGTERM") });
	let output = "";
	const resolved = new Promise((resolve) => {
		const collect = (chunk) => { output += chunk; if (output.includes(remote ? "被另一個帳號占用" : "服務將以新埠重新啟動")) resolve(); };
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
	});
	await within(resolved, 10000);
	if (remote) {
		assert.equal(readFileSync(file, "utf8"), initial);
		assert.equal(child.exitCode, null);
	} else {
		assert.equal(await within(closed), 75);
		const after = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(after.server.port, 8801);
		assert.equal(after.server.terminalPort, 8802);
		assert.equal(after.aiDetected, config.aiDetected);
	}
});
