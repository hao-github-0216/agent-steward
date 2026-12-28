import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePairingCode, PAIRING_ALPHABET, PairingCodes } from "../src/pairing.ts";
import { localSession } from "./helpers/local-session.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "steward-pairing-"));
Object.assign(process.env, { HOME, USERPROFILE: HOME, STEWARD_DATA_DIR: HOME, XDG_CONFIG_HOME: HOME, APPDATA: HOME });
after(() => rmSync(HOME, { recursive: true, force: true }));
const { DEFAULTS } = await import("../src/settings.ts");
const PASSWORD = "temporary-pairing-test-password";
const salt = randomBytes(16);
const passwordHash = `scrypt$${salt.toString("hex")}$${scryptSync(PASSWORD, salt, 32).toString("hex")}`;
const wrongCode = (code) => (code[0] === "0" ? "1" : "0") + code.slice(1);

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
async function launch(t, { tailscale = false, lan = false, publicUrl = "", lang = "zh-TW", desktop = false, password = true } = {}) {
	const home = mkdtempSync(join(HOME, "child-"));
	const data = join(home, "data");
	mkdirSync(data);
	const config = structuredClone(DEFAULTS);
	Object.assign(config, { aiDetected: true, setupDone: true });
	Object.assign(config.server, { tailnetBindReviewed: true, publicUrl, hosts: ["127.0.0.1"] });
	Object.assign(config.access, { passwordHash: password ? passwordHash : "", requireLocalToken: true, tailscale: { enabled: tailscale }, lan: { enabled: lan } });
	config.ui.lang = lang;
	config.patrol.enabled = false;
	config.push.relay = "";
	writeFileSync(join(data, "settings.json"), JSON.stringify(config));
	const herdr = join(home, process.platform === "win32" ? "herdr.cmd" : "herdr");
	writeFileSync(herdr, process.platform === "win32" ? "@echo off\r\necho {}\r\n" : "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o755 });
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith("STEWARD_") || key.startsWith("HERDR_")) delete env[key];
	const port = await freePort();
	let terminalPort;
	do { terminalPort = await freePort(); } while (terminalPort === port);
	Object.assign(env, { HOME: home, USERPROFILE: home, STEWARD_DATA_DIR: data, XDG_CONFIG_HOME: home, APPDATA: home,
		STEWARD_HOSTS: "127.0.0.1", STEWARD_PORT: String(port), STEWARD_TERMINAL_PORT: String(terminalPort), STEWARD_APP_DIR: ROOT,
		HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(home, "no-herdr.sock") });
	if (desktop) Object.assign(env, { STEWARD_DESKTOP: "1", STEWARD_DESKTOP_TOKEN: "temporary-pairing-desktop-token" });
	const f = { home, data, env, port, base: `http://127.0.0.1:${port}`, cookie: "", output: "" };
	f.request = (path, init = {}) => fetch(f.base + path, { ...init, signal: init.signal ?? AbortSignal.timeout(5000), headers: { connection: "close", ...init.headers } });
	f.post = (path, body = {}, headers = {}) => f.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	f.browser = (path) => f.request(path, { headers: { cookie: f.cookie, origin: f.base } });
	f.browserPost = (path, body = {}) => f.post(path, body, { cookie: f.cookie, origin: f.base });
	f.login = async () => {
		const response = await f.post("/api/auth/login", { password: PASSWORD });
		assert.equal(response.status, 200, await response.text());
		f.cookie = response.headers.get("set-cookie").split(";")[0];
	};
	f.start = async () => {
		f.child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src/main.ts")], { cwd: ROOT, env, stdio: [desktop ? "pipe" : "ignore", "pipe", "pipe"] });
		f.exited = new Promise((resolve, reject) => { f.child.once("error", reject); f.child.once("close", (code, signal) => resolve({ code, signal })); });
		await new Promise((resolve, reject) => {
			let startup = "";
			const timer = setTimeout(() => reject(new Error("Test server did not start: " + f.output)), 15000);
			const collect = (chunk) => {
				f.output += chunk;
				startup += chunk;
				if (startup.includes(`[server] ${f.base}`)) { clearTimeout(timer); resolve(); }
			};
			f.child.stdout.on("data", collect);
			f.child.stderr.on("data", collect);
			f.child.once("error", (error) => { clearTimeout(timer); reject(error); });
			f.child.once("close", () => { clearTimeout(timer); reject(new Error("Test server exited: " + f.output)); });
		});
		assert.equal((await f.request("/api/health")).status, 200);
	};
	f.stop = async () => {
		if (f.child.exitCode === null && f.child.signalCode === null) f.child.kill("SIGTERM");
		try { await within(f.exited, 4500); } catch { f.child.kill("SIGKILL"); await within(f.exited, 2000); }
	};
	t.after(async () => {
		try { await f.stop(); }
		finally { if (!t.passed) t.diagnostic(f.output); }
	});
	await f.start();
	f.token = readFileSync(join(data, "local-token"), "utf8").trim();
	return f;
}
async function generate(f) {
	const response = await f.browserPost("/api/auth/pair");
	assert.equal(response.status, 200, await response.clone().text());
	return response.json();
}

test("配對碼正規化:小寫、破折號、空白與 O/I/L", () => {
	assert.equal(normalizePairingCode(" k7qm-4xpa \n"), "K7QM4XPA");
	assert.equal(normalizePairingCode("oI-l0 1\tL-o i"), "01101101");
	assert.equal(normalizePairingCode("- \r\n\t"), "");
});

test("配對碼使用沒有 I L O U 的 Crockford 字母表,顯示為 XXXX-XXXX", () => {
	assert.equal(PAIRING_ALPHABET, "0123456789ABCDEFGHJKMNPQRSTVWXYZ");
	assert.doesNotMatch(PAIRING_ALPHABET, /[ILOU]/);
	const pairing = new PairingCodes();
	for (let i = 0; i < 64; i++) {
		const code = pairing.generate(1000);
		assert.match(code.code, /^[0-9A-HJKMNP-TV-Z]{8}$/);
		assert.equal(code.display, code.code.slice(0, 4) + "-" + code.code.slice(4));
		assert.equal(code.expiresAt, 301000);
	}
});

test("配對碼五分鐘到期,到期後不能兌換", () => {
	const pairing = new PairingCodes();
	const code = pairing.generate(1000);
	assert.deepEqual(pairing.status(300999), { active: true, expiresAt: code.expiresAt });
	assert.equal(pairing.redeem(code.code, "iPad", code.expiresAt), false);
	assert.deepEqual(pairing.status(code.expiresAt), { active: false });
});

test("配對碼只可用一次,正規化後可兌換,狀態保留裝置與時間", () => {
	const pairing = new PairingCodes();
	const code = pairing.generate(1000);
	assert.equal(pairing.redeem(` ${code.display.toLowerCase()} `, "測試 iPhone", 2000), true);
	assert.equal(pairing.redeem(code.code, "另一台", 2001), false);
	assert.deepEqual(pairing.status(2001), { active: false, paired: { device: "測試 iPhone", at: 2000 } });
});

test("同一組配對碼錯五次作廢,前四次仍有效", () => {
	const pairing = new PairingCodes();
	let code = pairing.generate(1000);
	for (let i = 0; i < 4; i++) assert.equal(pairing.redeem(wrongCode(code.code), "裝置", 1001), false);
	assert.equal(pairing.redeem(code.code, "裝置", 1002), true);
	code = pairing.generate(2000);
	for (let i = 0; i < 5; i++) assert.equal(pairing.redeem(wrongCode(code.code), "裝置", 2001), false);
	assert.equal(pairing.redeem(code.code, "裝置", 2002), false);
	assert.deepEqual(pairing.status(2002), { active: false });
});

test("重新產生配對碼作廢舊碼,也清掉上次配對結果", () => {
	const pairing = new PairingCodes();
	const first = pairing.generate(1000);
	const second = pairing.generate(1001);
	assert.equal(pairing.redeem(first.code, "舊碼", 1002), false);
	assert.equal(pairing.redeem(second.code, "新碼", 1003), true);
	const third = pairing.generate(1004);
	assert.deepEqual(pairing.status(1005), { active: true, expiresAt: third.expiresAt });
});

test("HTTP:產生與狀態需要登入及解鎖;沒有遠端存取回 409", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	assert.equal((await f.post("/api/auth/pair")).status, 401);
	assert.equal((await f.request("/api/auth/pair/status")).status, 401);
	await f.login();
	assert.equal((await f.browserPost("/api/auth/lock")).status, 200);
	for (const response of [await f.browserPost("/api/auth/pair"), await f.browser("/api/auth/pair/status")]) {
		assert.equal(response.status, 401);
		assert.equal((await response.json()).locked, true);
	}
	assert.equal((await f.browserPost("/api/auth/unlock", { password: PASSWORD })).status, 200);
	const response = await f.browserPost("/api/auth/pair");
	assert.equal(response.status, 409);
	assert.equal((await response.json()).needs, "remote-access");
	assert.deepEqual(await (await f.browser("/api/auth/pair/status")).json(), { active: false });
});

test("HTTP:回應符合共用介面,Tailscale 在 LAN 網址之前,本機與桌面權杖可產生", { timeout: 25000 }, async (t) => {
	const publicUrl = "https://pairing-test.example.invalid:9443/";
	const f = await launch(t, { tailscale: true, lan: true, publicUrl, desktop: true });
	await f.login();
	const before = Date.now();
	const pair = await generate(f);
	assert.deepEqual(Object.keys(pair).sort(), ["code", "display", "expiresAt", "urls", "link"].sort());
	assert.match(pair.code, /^[0-9A-HJKMNP-TV-Z]{8}$/);
	assert.equal(normalizePairingCode(pair.display), pair.code);
	assert.ok(pair.expiresAt >= before + 300000 && pair.expiresAt <= Date.now() + 300000);
	const lan = Object.values(networkInterfaces()).flat().filter((n) => n && n.family === "IPv4" && !n.internal && !n.address.startsWith("100.")).map((n) => `http://${n.address}:${f.port}/`);
	assert.deepEqual(pair.urls, { tailscale: publicUrl, lan });
	const link = new URL(pair.link);
	assert.equal(link.protocol, "agentsteward:");
	assert.equal(link.hostname, "pair");
	assert.equal(link.searchParams.get("c"), pair.code);
	assert.deepEqual(link.searchParams.getAll("u"), [publicUrl, ...lan]);
	assert.deepEqual(await (await f.browser("/api/auth/pair/status")).json(), { active: true, expiresAt: pair.expiresAt });
	for (const headers of [{ "x-steward-local": f.token }, { "x-steward-desktop": f.env.STEWARD_DESKTOP_TOKEN }]) {
		assert.equal((await f.post("/api/auth/pair", {}, headers)).status, 200);
		assert.equal((await f.request("/api/auth/pair/status", { headers })).status, 200);
	}
	assert.equal((await f.post("/api/auth/pair", {}, { "x-steward-local": "wrong" })).status, 401);
});

test("HTTP:無 cookie 的 client 兌換後能讀看板,session how=pairing 且已解鎖,同碼第二次失敗", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { tailscale: true, publicUrl: "https://pairing-test.example.invalid/" });
	await f.login();
	const pair = await generate(f);
	assert.equal((await f.request("/api/board")).status, 401);
	const response = await f.post("/api/auth/pair/redeem", { code: pair.display.toLowerCase(), device: "  測試用 iPhone  " });
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { ok: true });
	assert.match(response.headers.get("set-cookie"), /Path=\/; HttpOnly; SameSite=Lax; Max-Age=/);
	const cookie = response.headers.get("set-cookie").split(";")[0];
	assert.notEqual(cookie, f.cookie);
	assert.equal((await f.request("/api/board", { headers: { cookie } })).status, 200);
	const auth = await (await f.request("/api/auth/status", { headers: { cookie } })).json();
	assert.equal(auth.how, "pairing");
	assert.equal(auth.unlocked, true);
	const { sessions } = await (await f.browser("/api/auth/sessions")).json();
	assert.equal(sessions.find((s) => s.how === "pairing").device, "測試用 iPhone");
	const status = await (await f.browser("/api/auth/pair/status")).json();
	assert.equal(status.active, false);
	assert.equal(status.paired.device, "測試用 iPhone");
	assert.ok(status.paired.at <= Date.now());
	assert.equal((await f.post("/api/auth/pair/redeem", { code: pair.code })).status, 401);
	assert.ok(!readFileSync(join(f.data, "sessions.json"), "utf8").includes(pair.code));
	const logs = f.output.split("\n").filter((line) => line.startsWith("[pair]"));
	assert.ok(logs.length >= 2);
	for (const line of logs) assert.match(line, /^\[pair\] [0-9A-Z]{2} (created|paired|failed)$/);
	assert.ok(!f.output.includes(pair.code));
	await f.stop();
	await f.start();
	assert.equal((await f.request("/api/board", { headers: { cookie } })).status, 200, "重啟後保留 pairing session");
	assert.deepEqual(await (await f.browser("/api/auth/pair/status")).json(), { active: false }, "配對狀態不寫入磁碟");
});

test("HTTP:重新產生作廢舊碼,裝置名稱最多 40 字,空白名稱使用裝置", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { tailscale: true, publicUrl: "https://pairing-test.example.invalid/" });
	await f.login();
	const old = await generate(f);
	const pair = await generate(f);
	assert.equal((await f.post("/api/auth/pair/redeem", { code: old.code })).status, 401);
	assert.equal((await f.post("/api/auth/pair/redeem", { code: pair.code, device: "機".repeat(50) })).status, 200);
	assert.equal((await (await f.browser("/api/auth/pair/status")).json()).paired.device, "機".repeat(40));
	const next = await generate(f);
	assert.equal((await f.post("/api/auth/pair/redeem", { code: next.code, device: " \t " })).status, 200);
	assert.equal((await (await f.browser("/api/auth/pair/status")).json()).paired.device, "裝置");
});

test("HTTP:錯誤配對碼計入來源限制,錯五次後正確密碼與配對碼均被擋 403", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { tailscale: true, publicUrl: "https://pairing-test.example.invalid/" });
	await f.login();
	const pair = await generate(f);
	for (let i = 0; i < 5; i++) assert.equal((await f.post("/api/auth/pair/redeem", { code: wrongCode(pair.code) })).status, 401);
	assert.deepEqual(await (await f.browser("/api/auth/pair/status")).json(), { active: false });
	assert.equal((await f.post("/api/auth/login", { password: PASSWORD })).status, 403);
	assert.equal((await f.post("/api/auth/pair/redeem", { code: pair.code })).status, 403);
	assert.equal((await f.post("/api/auth/pair/redeem", { code: pair.code }, { "x-forwarded-for": "192.0.2.99" })).status, 401, "五次失敗也作廢配對碼,不是只有來源被鎖");
	const state = JSON.parse(readFileSync(join(f.data, "auth-fails.json"), "utf8"));
	assert.equal(state.sources.local.locks, 1);
});

test("HTTP:Tailscale 未開啟或沒有 publicUrl 時不能產生配對碼", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { publicUrl: "https://pairing-test.example.invalid/" });
	await f.login();
	assert.equal((await f.browserPost("/api/auth/pair")).status, 409);
	const settings = JSON.parse(readFileSync(join(f.data, "settings.json"), "utf8"));
	settings.access.tailscale.enabled = true;
	settings.server.publicUrl = "";
	await f.stop();
	writeFileSync(join(f.data, "settings.json"), JSON.stringify(settings));
	await f.start();
	assert.equal((await f.browserPost("/api/auth/pair")).status, 409);
});

test("HTTP:沒設密碼的已配對 session 從區網與 Tailscale 仍可使用", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { password: false, tailscale: true, publicUrl: "https://pairing-test.example.invalid/" });
	f.cookie = await localSession(f.base, f.data);
	const pair = await generate(f);
	const response = await f.post("/api/auth/pair/redeem", { code: pair.code, device: "已配對手機" }, { "x-forwarded-for": "192.0.2.10" });
	assert.equal(response.status, 200);
	const cookie = response.headers.get("set-cookie").split(";")[0];
	for (const remote of [{ "x-forwarded-for": "192.0.2.10" }, { "x-forwarded-for": "100.64.1.2", "tailscale-user-login": "paired@example.invalid" }]) {
		const headers = { cookie, ...remote };
		assert.equal((await f.request("/api/board", { headers })).status, 200);
		assert.equal((await f.request("/api/settings", { headers })).status, 200);
		const status = await (await f.request("/api/auth/status", { headers })).json();
		assert.equal(status.how, "pairing");
		assert.equal(status.hasPassword, false);
		assert.equal(status.unlocked, true);
	}
});

test("HTTP:配對錯誤訊息與預設裝置名稱有英文翻譯", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { lang: "en" });
	await f.login();
	const remote = await f.browserPost("/api/auth/pair");
	assert.equal(remote.status, 409);
	assert.match((await remote.json()).error, /Tailscale.*LAN/);
	const bad = await f.post("/api/auth/pair/redeem", { code: "bad" });
	assert.equal(bad.status, 401);
	assert.match((await bad.json()).error, /pairing code/i);
	const response = await f.request("/api/settings", { method: "PUT", headers: { "content-type": "application/json", cookie: f.cookie }, body: JSON.stringify({ settings: { access: { tailscale: { enabled: true } }, server: { publicUrl: "https://pairing-test.example.invalid/" } } }) });
	assert.equal(response.status, 200);
	const pair = await generate(f);
	assert.equal((await f.post("/api/auth/pair/redeem", { code: pair.code })).status, 200);
	assert.equal((await (await f.browser("/api/auth/pair/status")).json()).paired.device, "Device");
});
