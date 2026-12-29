import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { localSession } from "./helpers/local-session.mjs";

const localCookies = new Map();

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const WIN = process.platform === "win32";
const HOME = mkdtempSync(join(tmpdir(), "steward-desktop-mode-"));
Object.assign(process.env, { HOME, USERPROFILE: HOME, XDG_CONFIG_HOME: HOME, APPDATA: HOME, STEWARD_DATA_DIR: HOME, STEWARD_APP_DIR: ROOT });
delete process.env.STEWARD_DESKTOP;
writeFileSync(join(HOME, "settings.json"), JSON.stringify({ version: 1, access: { tailscale: { enabled: false } }, plugins: {}, setupDone: true, aiDetected: true }));
after(() => rmSync(HOME, { recursive: true, force: true }));
const { DEFAULTS, settings, updateSettings } = await import("../src/settings.ts");
const { checkUpdate, REPO } = await import("../src/update.ts");

const delay = (ms) => new Promise((done) => setTimeout(done, ms));
async function within(promise, ms) {
	let timer;
	try { return await Promise.race([promise, new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(`Timed out after ${ms} ms`)), ms); })]); }
	finally { clearTimeout(timer); }
}
async function waitFor(check, ms = 15_000) {
	const until = Date.now() + ms;
	let lastError;
	while (Date.now() < until) {
		try { const value = await check(); if (value) return value; } catch (error) { lastError = error; }
		await delay(40);
	}
	throw new Error("Timed out waiting for condition", { cause: lastError });
}
async function unusedPort() {
	const server = createServer();
	await new Promise((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
	const port = server.address().port;
	await new Promise((done) => server.close(done));
	if (port >= 8780 && port <= 8810) return unusedPort();
	return port;
}
function fixture(desktop, { password = false } = {}) {
	const home = mkdtempSync(join(HOME, "child-"));
	const data = join(home, "data");
	mkdirSync(data);
	const config = structuredClone(DEFAULTS);
	config.aiDetected = true;
	config.setupDone = true;
	if (password) config.access.passwordHash = "test-password-is-set";
	writeFileSync(join(data, "settings.json"), JSON.stringify(config));
	const herdr = join(home, WIN ? "herdr.cmd" : "herdr");
	writeFileSync(herdr, WIN ? "@echo off\r\necho {}\r\n" : "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o755 });
	const env = {
		...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, APPDATA: home,
		STEWARD_DATA_DIR: data, STEWARD_APP_DIR: ROOT, STEWARD_NODE: process.execPath,
		STEWARD_HOSTS: "127.0.0.1", STEWARD_PUBLIC_URL: "", HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(home, "no-herdr.sock"),
	};
	if (desktop) env.STEWARD_DESKTOP = "1"; else delete env.STEWARD_DESKTOP;
	if (WIN) {
		const preload = join(home, "isolate-powershell.mjs");
		writeFileSync(preload, `
			import cp from "node:child_process";
			import { syncBuiltinESMExports } from "node:module";
			const original = cp.execFileSync;
			cp.execFileSync = (command, ...args) => command === "powershell.exe" ? Buffer.alloc(0) : original(command, ...args);
			syncBuiltinESMExports();
		`);
		env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`;
	}
	return { home, data, env };
}
function launch(t, script, env) {
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", script)], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", (chunk) => { output += chunk; });
	child.stderr.on("data", (chunk) => { output += chunk; });
	const exited = new Promise((done, fail) => { child.once("error", fail); child.once("close", (code, signal) => done({ code, signal })); });
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await within(exited, 2000);
	});
	return { child, exited, output: () => output };
}
async function main(t, desktop, options) {
	const f = fixture(desktop, options);
	f.env.STEWARD_PORT = String(await unusedPort());
	do { f.env.STEWARD_TERMINAL_PORT = String(await unusedPort()); } while (f.env.STEWARD_TERMINAL_PORT === f.env.STEWARD_PORT);
	const proc = launch(t, "main.ts", f.env);
	const base = `http://127.0.0.1:${f.env.STEWARD_PORT}`;
	const health = await waitFor(async () => {
		if (proc.child.exitCode !== null) throw new Error(proc.output());
		const response = await fetch(base + "/api/health", { signal: AbortSignal.timeout(500), headers: { connection: "close" } });
		return response.ok ? response.json() : undefined;
	}).catch((error) => { throw new Error(proc.output(), { cause: error }); });
	const cookie = options?.password ? "" : await localSession(base, f.data);
	if (cookie) localCookies.set(base, cookie);
	return { ...f, ...proc, base, health, cookie };
}
async function put(base, patch) {
	const response = await fetch(base + "/api/settings", { method: "PUT", headers: { "content-type": "application/json", connection: "close", origin: base, cookie: localCookies.get(base) ?? "" }, body: JSON.stringify({ settings: patch }) });
	const data = await response.json();
	assert.equal(response.status, 200, JSON.stringify(data));
	return data;
}

test("desktop main reports its mode, applies settings signals/setup, and exits within 5 seconds of stdin EOF", { timeout: 30_000 }, async (t) => {
	const f = await main(t, true);
	assert.equal(f.health.ok, true);
	assert.equal(f.health.mode, "desktop");
	const response = await fetch(f.base + "/api/settings", { headers: { connection: "close", cookie: f.cookie } });
	const body = await response.json();
	assert.equal(body.desktop, true);
	assert.equal(typeof body.platform, "string");
	assert.ok(body.detected);
	assert.deepEqual(body.settings.desktop, { herdrCli: true, herdrConfig: true, autostart: true, autoUpdate: true, notify: true });
	await put(f.base, { ui: { lang: "en" }, desktop: { autostart: false, herdrCli: false, herdrConfig: false } });
	const log = join(f.data, "logs", "desktop-setup.log");
	await waitFor(() => existsSync(log) && readFileSync(log, "utf8").includes('"cmd":"setup","ok":true'));
	await put(f.base, { ui: { lang: "en" }, desktop: { autostart: false, herdrCli: false, herdrConfig: false } });
	const signals = f.output().split(/\r?\n/).filter((line) => line.startsWith("@@desktop ")).map((line) => JSON.parse(line.slice(10)));
	assert.deepEqual(signals, [{ cmd: "autostart", on: false }, { cmd: "lang", lang: "en" }]);
	assert.equal(readFileSync(log, "utf8").split('"cmd":"setup"').length - 1, 1, "unchanged settings do not rerun setup");
	assert.equal(existsSync(join(f.home, ".local", "bin", WIN ? "steward.cmd" : "steward")), true);
	assert.equal(existsSync(join(f.home, "herdr", "config.toml")), false);
	const start = Date.now();
	f.child.stdin.end();
	assert.deepEqual(await within(f.exited, 5000), { code: 0, signal: null });
	assert.ok(Date.now() - start < 5000);
	await assert.rejects(fetch(f.base + "/api/health", { signal: AbortSignal.timeout(500) }));
});

test("service main reports service mode, emits no desktop signals, and ignores stdin EOF", { timeout: 30_000 }, async (t) => {
	const f = await main(t, false);
	assert.equal(f.health.mode, "service");
	const response = await fetch(f.base + "/api/settings", { headers: { connection: "close", cookie: f.cookie } });
	assert.equal((await response.json()).desktop, false);
	await put(f.base, { ui: { lang: "en" }, desktop: { autostart: false, herdrCli: false, herdrConfig: false } });
	f.child.stdin.end();
	await delay(200);
	assert.equal(f.child.exitCode, null);
	assert.equal(f.child.signalCode, null);
	assert.doesNotMatch(f.output(), /@@desktop /);
	assert.equal(existsSync(join(f.data, "logs", "desktop-setup.log")), false);
	f.child.kill("SIGTERM");
	assert.deepEqual(await within(f.exited, 5000), WIN ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null });
});

test("health exposes only ok and mode when not authenticated", { timeout: 30_000 }, async (t) => {
	const f = await main(t, true, { password: true });
	assert.deepEqual(f.health, { ok: true, mode: "desktop" });
	const response = await fetch(f.base + "/api/settings", { headers: { connection: "close" } });
	assert.equal(response.status, 401);
	f.child.stdin.end();
	assert.equal((await within(f.exited, 5000)).code, 0);
});

for (const stubborn of [false, true]) test(`desktop terminal records ttyd and reaps it on stdin EOF${stubborn ? " with SIGKILL escalation" : ""}`, { skip: WIN, timeout: 15_000 }, async (t) => {
	const f = fixture(true);
	const ttyd = join(f.home, "fake-ttyd");
	const ready = join(f.home, "ttyd-ready");
	writeFileSync(ttyd, `#!/bin/sh\n${stubborn ? "trap '' TERM\n" : ""}touch "${ready}"\nexec sleep 60\n`, { mode: 0o755 });
	f.env.STEWARD_TTYD_BIN = ttyd;
	f.env.STEWARD_TERMINAL_PORT = String(await unusedPort());
	const proc = launch(t, "terminal-runner.ts", f.env);
	const pidFile = join(f.data, "run", "ttyd.pid");
	let pid;
	t.after(() => { if (pid) { try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } } });
	const record = await waitFor(() => existsSync(pidFile) && JSON.parse(readFileSync(pidFile, "utf8")));
	pid = record.pid;
	assert.equal(record.exe, ttyd);
	assert.equal(Number.isInteger(pid), true);
	process.kill(pid, 0);
	await waitFor(() => existsSync(ready));
	const start = Date.now();
	proc.child.stdin.end();
	assert.deepEqual(await within(proc.exited, 5000), { code: 0, signal: null });
	assert.ok(Date.now() - start < 5000);
	assert.equal(existsSync(pidFile), false);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	pid = undefined;
});

for (const signal of ["SIGTERM", "SIGINT"]) test(`service terminal preserves ${signal} forwarding and ignores stdin EOF`, { skip: WIN, timeout: 15_000 }, async (t) => {
	const f = fixture(false);
	const ttyd = join(f.home, "fake-ttyd");
	writeFileSync(ttyd, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
	f.env.STEWARD_TTYD_BIN = ttyd;
	f.env.STEWARD_TERMINAL_PORT = String(await unusedPort());
	const proc = launch(t, "terminal-runner.ts", f.env);
	const pidFile = join(f.data, "run", "ttyd.pid");
	let pid;
	t.after(() => { if (pid) { try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } } });
	pid = (await waitFor(() => existsSync(pidFile) && JSON.parse(readFileSync(pidFile, "utf8")))).pid;
	proc.child.stdin.end();
	await delay(200);
	assert.equal(proc.child.exitCode, null);
	proc.child.kill(signal);
	assert.deepEqual(await within(proc.exited, 5000), { code: 1, signal: null });
	assert.equal(existsSync(pidFile), false);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	pid = undefined;
});

test("update checks preserve mode and download URL on success, 404 and offline", async (t) => {
	process.env.STEWARD_DESKTOP = "1";
	t.after(() => { delete process.env.STEWARD_DESKTOP; });
	const mockedFetch = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ tag_name: "v9.9.9", html_url: "https://example.invalid/release", body: "test" })));
	const info = await checkUpdate(true);
	assert.equal(info.desktop, true);
	assert.equal(info.downloadUrl, `https://github.com/${REPO}/releases/latest`);
	mockedFetch.mock.mockImplementation(async () => new Response("Not Found", { status: 404 }));
	const notFound = await checkUpdate(true);
	assert.equal(notFound.desktop, true);
	assert.equal(notFound.downloadUrl, info.downloadUrl);
	mockedFetch.mock.mockImplementation(async () => { throw new Error("offline"); });
	const offline = await checkUpdate(true);
	assert.equal(offline.desktop, true);
	assert.equal(offline.downloadUrl, info.downloadUrl);
	delete process.env.STEWARD_DESKTOP;
	const service = await checkUpdate(true);
	assert.equal(service.desktop, false);
	assert.equal(service.downloadUrl, info.downloadUrl);
});

test("desktopSignal emits newline-terminated single-line JSON only in desktop mode", () => {
	const module = new URL("../src/settings.ts", import.meta.url).href;
	const source = `const { desktopSignal } = await import(${JSON.stringify(module)}); desktopSignal({ cmd: "autostart", on: true }); desktopSignal({ cmd: "lang", lang: "en" });`;
	for (const mode of [undefined, "0", "1"]) {
		const env = { ...process.env };
		if (mode === undefined) delete env.STEWARD_DESKTOP; else env.STEWARD_DESKTOP = mode;
		const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "--eval", source], { env, encoding: "utf8", timeout: 5000 });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout, mode === "1" ? '@@desktop {"cmd":"autostart","on":true}\n@@desktop {"cmd":"lang","lang":"en"}\n' : "");
	}
	assert.deepEqual(settings().desktop, { herdrCli: true, herdrConfig: true, autostart: true, autoUpdate: true, notify: true });
});

test("desktop notifications default to enabled, persist changes, and reject non-boolean values", (t) => {
	assert.equal(DEFAULTS.desktop.notify, true);
	t.after(() => updateSettings({ desktop: { notify: true } }));
	for (const value of ["false", 0, null, undefined, [], {}]) {
		assert.throws(() => updateSettings({ desktop: { notify: value } }), { name: "TypeError", message: "desktop.notify must be a boolean" });
	}
	assert.equal(updateSettings({ desktop: { notify: false } }).desktop.notify, false);
	assert.equal(JSON.parse(readFileSync(join(HOME, "settings.json"), "utf8")).desktop.notify, false);
	assert.equal(updateSettings({ desktop: { notify: true } }).desktop.notify, true);
});

test("notify emits desktop messages for iPhone-only events without counting them as successful pushes", () => {
	const module = new URL("../src/notify.ts", import.meta.url).href;
	for (const mode of [undefined, "0", "1"]) for (const enabled of [undefined, false, true]) for (const opts of [{ projectId: "p1", iphoneOnly: true }, { projectId: "p1" }, { iphoneOnly: true }]) {
		const f = fixture(false);
		writeFileSync(join(f.data, "settings.json"), JSON.stringify({ desktop: enabled === undefined ? {} : { notify: enabled } }));
		if (mode !== undefined) f.env.STEWARD_DESKTOP = mode;
		const source = `const { notify } = await import(${JSON.stringify(module)}); const sent = await notify("標題\\n內容\\n到看板核准:http://x/y", ${JSON.stringify(opts)}); if (sent !== false) throw new Error("Desktop notifications must not count as a successful push");`;
		const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "--eval", source], { env: f.env, encoding: "utf8", timeout: 5000 });
		assert.equal(result.status, 0, result.stderr);
		const expected = { cmd: "notify", title: "標題", body: "內容", ...(opts.projectId ? { project: opts.projectId } : {}) };
		assert.equal(result.stdout, mode === "1" && enabled !== false ? `@@desktop ${JSON.stringify(expected)}\n` : "");
		assert.equal(existsSync(join(f.data, "apns")), false);
	}
});

function uiFixture(desktop, { fetch: fetchMock, post: postMock } = {}) {
	const html = readFileSync(join(ROOT, "web", "index.html"), "utf8");
	const nodes = new Map();
	const modal = {
		markup: "", fields: [],
		set innerHTML(value) {
			this.markup = value;
			nodes.clear();
			this.fields = [...value.matchAll(/<input\b[^>]*data-k="([^"]+)"[^>]*>/g)].map(([tag, key]) => ({ type: "checkbox", checked: /\schecked(?:\s|>)/.test(tag), dataset: { k: key }, hasAttribute: () => false }));
		},
		get innerHTML() { return this.markup; },
		querySelectorAll(selector) { return selector === "[data-k]" ? this.fields : []; },
	};
	const element = (id) => {
		if (id === "setModal") return modal;
		if (!modal.innerHTML.includes(`id="${id}"`) && ![...nodes.values()].some((node) => node.innerHTML.includes(`id="${id}"`))) return null;
		if (!nodes.has(id)) nodes.set(id, { innerHTML: "", textContent: "", addEventListener(event, handler) { this[`on${event}`] = handler; } });
		return nodes.get(id);
	};
	const requests = [], fetchRequests = [], toasts = [], openedUrls = [];
	const context = vm.createContext({
		fetch: async (...args) => { fetchRequests.push(args); return fetchMock ? fetchMock(...args) : { ok: true, json: async () => ({ configured: false, devices: [] }) }; },
		post: async (...args) => { requests.push(args); return postMock ? postMock(...args) : {}; }, toast: (message) => toasts.push(message),
		$: element, fixtureSettings: structuredClone(DEFAULTS), window: { open: (...args) => openedUrls.push(args) }, pref: () => "", clearInterval,
		aiPane: () => "", agentsPane: () => "", routingPane: () => "", saveSettings: async () => true,
		setModels: {},
		tr: (zh, vars) => {
			const text = context.fixtureSettings.ui.lang === "en" ? JSON.parse(readFileSync(join(ROOT, "web", "i18n", "en.json"), "utf8"))[zh] ?? zh : zh;
			return text.replace(/\{([^{}]+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
		},
		LANG: "zh-TW",
	});
	const run = (source) => vm.runInContext(source, context);
	const settingsSource = html.slice(html.indexOf("let setState = null;"), html.indexOf("// ---- 訂閱登入 ----"));
	const render = html.slice(html.indexOf("function renderSettings()"), html.indexOf("/** 把畫面上的值收回"));
	const collect = html.slice(html.indexOf("function collectSettings()"), html.indexOf("async function saveSettings("));
	run(html.match(/^const esc = .*;$/m)[0] + "\n" + settingsSource + "\n" + render + "\n" + collect);
	run(`setState = { s: fixtureSettings, detected: {}, platform: "darwin", desktop: ${desktop}, tab: "general" }; setAgents = []; setPlugins = []; setUpdate = { current: "v1.0.0", latest: "v1.1.0", hasUpdate: true, desktop: ${desktop}, downloadUrl: "https://github.com/example/repo/releases/latest", components: [] };`);
	return { run, modal, element, requests, fetchRequests, toasts, openedUrls };
}

test("desktop UI adds App controls and a wizard-only step; service UI stays unchanged", async () => {
	for (const desktop of [false, true]) {
		const f = uiFixture(desktop);
		f.run("renderSettings()");
		assert.equal(f.modal.innerHTML.includes("<h4>App</h4>"), desktop);
		assert.equal(f.modal.fields.filter((field) => field.dataset.k.startsWith("desktop.")).length, desktop ? 5 : 0);
		f.run("setState.wizard = 0; renderSettings()");
		assert.ok(f.modal.innerHTML.includes(`1/${desktop ? 6 : 5} 歡迎`));
		assert.equal(f.modal.innerHTML.includes('data-k="desktop.'), false);
		await f.element("setSave").onclick();
		assert.equal(f.run("setState.tab"), desktop ? "desktop" : "ai");
		if (desktop) {
			assert.match(f.modal.innerHTML, /2\/6 元件與背景執行/);
			assert.equal(f.modal.fields.length, 5);
			assert.match(f.modal.innerHTML, /自動檢查 App 更新/);
			assert.match(f.modal.innerHTML, /顯示系統通知/);
			assert.ok(f.modal.fields.every((field) => field.checked));
			f.modal.fields[0].checked = false;
			f.run("collectSettings()");
			assert.equal(f.run("setState.s.desktop.herdrCli"), false);
			assert.match(f.modal.innerHTML, /你自己裝的 herdr 不會被覆蓋/);
		}
	}
});

test("push settings show none/relay/direct states, old App warnings, and POST test pushes in both languages", async () => {
	const html = readFileSync(join(ROOT, "web", "index.html"), "utf8");
	const postSource = html.match(/^const post = .*;$/m)[0];
	for (const lang of ["zh-TW", "en"]) for (const desktop of [false, true]) for (const mode of ["none", "relay", "direct"]) for (const encrypted of [[], [true, true], [false, true, true], [false, false]]) {
		let result = { ok: true };
		const devices = encrypted.map((encrypted) => ({ encrypted }));
		const f = uiFixture(desktop, {
			fetch: async (url) => {
				if (url === "/api/push/status") return { ok: true, json: async () => ({ mode, configured: mode !== "none", devices }) };
				assert.equal(url, "/api/push/test");
				if (result instanceof Error) throw result;
				return { ok: true, json: async () => result };
			},
		});
		f.run(postSource);
		f.run("renderSettings()");
		assert.equal(f.fetchRequests.length, 0);
		f.run(`setState.s.ui.lang = ${JSON.stringify(lang)}; setState.tab = "notify"; renderSettings()`);
		await new Promise(setImmediate);
		assert.deepEqual(f.fetchRequests, [["/api/push/status"]]);
		const n = devices.length;
		const old = encrypted.filter((value) => value === false).length;
		const states = lang === "en" ? {
			none: "Mobile App push: no push relay is configured.",
			relay: `Mobile App push: sent through the relay with end-to-end encryption, ${n} devices.`,
			direct: `Mobile App push: sent directly using this steward's APNs credentials, ${n} devices.`,
		} : {
			none: "手機 App 推播：還沒設定推播中繼。",
			relay: `手機 App 推播：經推播中繼送出，內容端對端加密，${n} 台裝置。`,
			direct: `手機 App 推播：用這台管家的 APNs 金鑰直接送出，${n} 台裝置。`,
		};
		const warning = lang === "en"
			? `The App on ${old} devices is too old. Update it to receive encrypted notifications.`
			: `${old} 台裝置的 App 太舊，更新 App 後才收得到加密通知。`;
		const expected = states[mode] + (old ? " " + warning : "");
		const markup = f.element("setPhonePush").innerHTML;
		assert.equal(markup.split(" <button")[0], expected);
		assert.equal(markup.includes(lang === "en" ? "is too old" : "App 太舊"), old > 0);
		const button = f.element("setTestPhonePush");
		if (mode === "none") {
			assert.equal(markup, expected);
			assert.equal(button, null);
			assert.equal(f.fetchRequests.length, 1);
			continue;
		}
		assert.ok(markup.includes(lang === "en" ? "Send a test push to mobile devices" : "送測試推播到手機"));
		assert.ok(button);
		await button.onclick();
		const [path, options] = f.fetchRequests[1];
		assert.equal(path, "/api/push/test");
		assert.equal(options.method, "POST");
		assert.equal(options.headers["content-type"], "application/json");
		assert.equal(options.body, "{}");
		assert.equal(f.fetchRequests.length, 2);
		assert.equal(f.toasts.at(-1), lang === "en" ? "Test notification sent" : "已送出測試推播");
		result = { error: "Push unavailable" };
		await button.onclick();
		assert.equal(f.toasts.at(-1), "Push unavailable");
		for (const failure of [{}, new Error("offline")]) {
			result = failure;
			await button.onclick();
			assert.equal(f.toasts.at(-1), lang === "en" ? "Push notification failed" : "推播失敗");
		}
	}
});

test("push settings stay empty when status cannot be fetched in both languages", async () => {
	for (const lang of ["zh-TW", "en"]) for (const desktop of [false, true]) for (const fetch of [
		async () => { throw new Error("offline"); },
		async () => ({ ok: false }),
		async () => ({ ok: true, json: async () => null }),
		async () => ({ ok: true, json: async () => { throw new Error("invalid JSON"); } }),
	]) {
		const f = uiFixture(desktop, { fetch });
		f.run(`setState.s.ui.lang = ${JSON.stringify(lang)}; setState.tab = "notify"; renderSettings()`);
		await new Promise(setImmediate);
		assert.deepEqual(f.fetchRequests, [["/api/push/status"]]);
		assert.equal(f.element("setPhonePush").innerHTML, "");
		assert.equal(f.element("setPhonePush").textContent, "");
		assert.equal(f.element("setTestPhonePush"), null);
		assert.deepEqual(f.requests, []);
	}
});

test("a late iPhone push status does not update another settings pane", async () => {
	let resolve;
	const response = new Promise((done) => { resolve = done; });
	const f = uiFixture(true, { fetch: () => response });
	f.run('setState.tab = "notify"; renderSettings()');
	const previous = f.element("setPhonePush");
	f.run('setState.tab = "general"; renderSettings()');
	resolve({ ok: true, json: async () => ({ configured: true, devices: [] }) });
	await new Promise(setImmediate);
	assert.equal(previous.innerHTML, "");
	assert.equal(f.element("setTestPhonePush"), null);
});

test("About uses App download/update controls and shows developer removal only outside desktop mode", () => {
	for (const desktop of [false, true]) {
		const f = uiFixture(desktop);
		const markup = f.run("aboutPane()");
		assert.equal(markup.includes('id="updApply"'), false);
		assert.equal(markup.includes('id="updGetApp"'), !desktop);
		assert.equal(markup.includes('id="updDesktop"'), desktop);
		assert.equal(markup.includes("sh ~/.agent-steward/app/scripts/dev/uninstall.sh"), !desktop);
		if (desktop) {
			assert.match(markup, /更新 App 到 v1.1.0/);
			f.run("setUpdate.hasUpdate = false");
			assert.match(f.run("aboutPane()"), /用 App 檢查更新/);
			f.run('setState.s.ui.lang = "en"');
			assert.match(f.run("aboutPane()"), /Check for updates in App/);
			assert.match(markup, /在 Mac 把 App 拖到垃圾桶；Windows 到『設定 → 應用程式』移除/);
		}
	}
});

test("service App download button opens downloadUrl in a new tab in both languages", () => {
	for (const lang of ["zh-TW", "en"]) {
		const f = uiFixture(false);
		f.run(`setState.s.ui.lang = ${JSON.stringify(lang)}; setState.tab = "about"; renderSettings()`);
		assert.ok(f.modal.innerHTML.includes(lang === "en" ? "Download the desktop app" : "下載桌面 App"));
		assert.equal(f.element("updApply"), null);
		assert.equal(f.element("updDesktop"), null);
		f.element("updGetApp").onclick();
		assert.deepEqual(f.openedUrls, [["https://github.com/example/repo/releases/latest", "_blank", "noopener"]]);
		assert.deepEqual(f.requests, []);
		f.run("setUpdate.hasUpdate = false; renderSettings()");
		assert.equal(f.element("updGetApp"), null);
	}
});

test("desktop update API emits only the fixed command and persists autoUpdate", { timeout: 30_000 }, async (t) => {
	const f = await main(t, true);
	const request = (body) => fetch(f.base + "/api/desktop/update", { method: "POST", headers: { "content-type": "application/json", connection: "close", origin: f.base, cookie: f.cookie }, body: JSON.stringify(body) });
	for (const body of [{ url: "https://example.invalid/evil" }, { version: "99.0.0" }, { tag: "v99.0.0" }, [], null]) {
		assert.equal((await request(body)).status, 400);
	}
	assert.doesNotMatch(f.output(), /"cmd":"update"/);
	const response = await request({});
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { ok: true });
	await waitFor(() => f.output().includes('@@desktop {"cmd":"update"}\n'));
	assert.equal(f.output().split('@@desktop {"cmd":"update"}\n').length - 1, 1);
	for (const value of ["false", 0, null]) {
		const invalid = await fetch(f.base + "/api/settings", { method: "PUT", headers: { "content-type": "application/json", connection: "close", origin: f.base, cookie: f.cookie }, body: JSON.stringify({ settings: { desktop: { autoUpdate: value } } }) });
		assert.equal(invalid.status, 400);
	}
	assert.equal((await put(f.base, { desktop: { autoUpdate: false } })).settings.desktop.autoUpdate, false);
	assert.equal(JSON.parse(readFileSync(join(f.data, "settings.json"), "utf8")).desktop.autoUpdate, false);
	f.child.stdin.end();
	assert.equal((await within(f.exited, 5000)).code, 0);
});

test("service desktop update API is 404 even behind settings authentication", { timeout: 30_000 }, async (t) => {
	for (const password of [false, true]) {
		const f = await main(t, false, { password });
		const response = await fetch(f.base + "/api/desktop/update", { method: "POST", headers: { "content-type": "application/json", connection: "close", origin: f.base }, body: "{}" });
		assert.equal(response.status, 404);
		assert.doesNotMatch(f.output(), /@@desktop /);
		f.child.kill("SIGTERM");
		await within(f.exited, 5000);
	}
});

test("desktop update API requires the same authentication and forwarded-request permissions as settings", { timeout: 30_000 }, async (t) => {
	for (const password of [true, false]) {
		const f = await main(t, true, { password });
		const headers = { "content-type": "application/json", connection: "close", origin: f.base, ...(!password ? { "x-forwarded-for": "192.0.2.1" } : {}) };
		const update = await fetch(f.base + "/api/desktop/update", { method: "POST", headers, body: "{}" });
		const settings = await fetch(f.base + "/api/settings", { method: "PUT", headers, body: '{"settings":{}}' });
		assert.equal(update.status, password ? 401 : 403);
		assert.equal(update.status, settings.status);
		assert.doesNotMatch(f.output(), /"cmd":"update"/);
		f.child.stdin.end();
		await within(f.exited, 5000);
	}
});

test("desktop update button posts no parameters and shows the App dialog message in both languages", async () => {
	for (const lang of ["zh-TW", "en"]) {
		const f = uiFixture(true);
		f.run(`setState.s.ui.lang = ${JSON.stringify(lang)}; setState.tab = "about"; renderSettings()`);
		await f.element("updDesktop").onclick();
		assert.equal(f.requests.length, 1);
		assert.equal(f.requests[0][0], "/api/desktop/update");
		assert.equal(JSON.stringify(f.requests[0][1]), "{}");
		assert.equal(f.toasts[0], lang === "en" ? "Asked the App to check for updates. Please see the App dialog." : "已請 App 檢查更新，請看 App 跳出的視窗");
		f.run('setState.tab = "general"; renderSettings()');
		assert.ok(f.modal.innerHTML.includes(lang === "en" ? "Automatically check for App updates" : "自動檢查 App 更新"));
	}
});

async function updateApiFixture(t, desktop) {
	const f = fixture(desktop);
	const preload = join(f.home, "update-fetch.mjs");
	writeFileSync(preload, `
		const original = globalThis.fetch;
		globalThis.fetch = (url, options) => String(url).startsWith("https://api.github.com/repos/")
			? Promise.resolve(new Response(JSON.stringify({ tag_name: "v9.9.9", html_url: "https://example.invalid/release", body: "Release notes" })))
			: original(url, options);
	`);
	f.env.NODE_OPTIONS = `${f.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`;
	f.env.STEWARD_PORT = String(await unusedPort());
	do { f.env.STEWARD_TERMINAL_PORT = String(await unusedPort()); } while (f.env.STEWARD_TERMINAL_PORT === f.env.STEWARD_PORT);
	const proc = launch(t, "main.ts", f.env);
	const base = `http://127.0.0.1:${f.env.STEWARD_PORT}`;
	await waitFor(async () => {
		if (proc.child.exitCode !== null) throw new Error(proc.output());
		const response = await fetch(base + "/api/health", { signal: AbortSignal.timeout(500), headers: { connection: "close" } });
		return response.ok;
	});
	const cookie = await localSession(base, f.data);
	return { ...f, ...proc, base, cookie };
}

test("desktop update API accepts only check and apply commands", { timeout: 30_000 }, async (t) => {
	const f = await updateApiFixture(t, true);
	const request = (body) => fetch(f.base + "/api/desktop/update", { method: "POST", headers: { "content-type": "application/json", connection: "close", origin: f.base, cookie: f.cookie }, body: JSON.stringify(body) });
	for (const body of [{ apply: false }, { foo: 1 }, [], [true], null, true, "apply", { apply: true, foo: 1 }, { apply: "true" }]) {
		assert.equal((await request(body)).status, 400, JSON.stringify(body));
	}
	assert.doesNotMatch(f.output(), /"cmd":"update"/);
	for (const body of [{}, { apply: true }]) {
		const response = await request(body);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true });
	}
	await waitFor(() => f.output().includes('@@desktop {"cmd":"update","apply":true}\n'));
	const signals = f.output().split(/\r?\n/).filter((line) => line.startsWith("@@desktop ")).map((line) => JSON.parse(line.slice(10))).filter((signal) => signal.cmd === "update");
	assert.deepEqual(signals, [{ cmd: "update" }, { cmd: "update", apply: true }]);
	f.child.stdin.end();
	assert.equal((await within(f.exited, 5000)).code, 0);
});

test("desktop update status reads idle, downloading and ready from isolated data", { timeout: 30_000 }, async (t) => {
	const f = await updateApiFixture(t, true);
	const stateFile = join(f.data, "desktop-state.json");
	const status = async () => {
		const response = await fetch(f.base + "/api/settings/update", { headers: { connection: "close", cookie: f.cookie } });
		assert.equal(response.status, 200);
		return response.json();
	};
	assert.deepEqual((await status()).desktopUpdate, { state: "idle" });
	writeFileSync(stateFile, "broken json");
	assert.deepEqual((await status()).desktopUpdate, { state: "idle" });
	const now = Math.floor(Date.now() / 1000);
	writeFileSync(stateFile, JSON.stringify({ updateDownloading: { version: "0.4.2", startedAt: now } }));
	assert.deepEqual((await status()).desktopUpdate, { state: "downloading", version: "0.4.2" });
	writeFileSync(stateFile, JSON.stringify({ updateDownloading: { version: "0.4.2", startedAt: now - 1801 } }));
	assert.deepEqual((await status()).desktopUpdate, { state: "idle" });
	const pending = { version: "0.4.2", file: "updates/0.4.2/update.tar.gz", signature: "test-only", notes: "Downloaded release notes", downloadedAt: now, notified: true };
	writeFileSync(stateFile, JSON.stringify({ pendingUpdate: pending, updateDownloading: null }));
	assert.deepEqual((await status()).desktopUpdate, { state: "idle" });
	mkdirSync(join(f.data, "updates", "0.4.2"), { recursive: true });
	writeFileSync(join(f.data, pending.file), "test artifact");
	assert.deepEqual((await status()).desktopUpdate, { state: "ready", version: "0.4.2" });
	writeFileSync(stateFile, JSON.stringify({ pendingUpdate: pending, updateDownloading: { version: "0.4.3", startedAt: now } }));
	assert.deepEqual((await status()).desktopUpdate, { state: "ready", version: "0.4.2" });
	writeFileSync(stateFile, JSON.stringify({ pendingUpdate: { ...pending, file: "../settings.json" } }));
	assert.deepEqual((await status()).desktopUpdate, { state: "idle" });
	f.child.stdin.end();
	assert.equal((await within(f.exited, 5000)).code, 0);
});

test("service update API rejects apply and omits desktop update status", { timeout: 30_000 }, async (t) => {
	const f = await updateApiFixture(t, false);
	writeFileSync(join(f.data, "desktop-state.json"), JSON.stringify({ updateDownloading: { version: "0.4.2", startedAt: Math.floor(Date.now() / 1000) } }));
	const response = await fetch(f.base + "/api/desktop/update", { method: "POST", headers: { "content-type": "application/json", connection: "close", origin: f.base, cookie: f.cookie }, body: '{"apply":true}' });
	assert.equal(response.status, 404);
	const status = await fetch(f.base + "/api/settings/update", { headers: { connection: "close", cookie: f.cookie } });
	assert.equal(status.status, 200);
	assert.equal(Object.hasOwn(await status.json(), "desktopUpdate"), false);
	assert.doesNotMatch(f.output(), /@@desktop /);
	f.child.kill("SIGTERM");
	await within(f.exited, 5000);
});

test("desktop ready UI confirms before applying and never opens release notes externally", async () => {
	for (const lang of ["zh-TW", "en"]) {
		const f = uiFixture(true);
		f.run(`setState.s.ui.lang = ${JSON.stringify(lang)}; setState.tab = "about"; setUpdate.desktopUpdate = { state: "ready", version: "0.4.2" }; setUpdate.notes = "<release notes>"; setUpdate.hasUpdate = false; window.confirmCalls = []; window.confirmBox = async (...args) => { window.confirmCalls.push(args); return false; }; renderSettings()`);
		assert.ok(f.element("updApply"));
		assert.match(f.modal.innerHTML, /0\.4\.2/);
		assert.match(f.modal.innerHTML, /<pre class="upd-notes">&lt;release notes&gt;<\/pre>/);
		assert.equal(f.element("updNotes"), null);
		await f.element("updApply").onclick();
		assert.equal(f.run("window.confirmCalls.length"), 1);
		assert.match(f.run("window.confirmCalls[0][1]"), /herdr/);
		assert.deepEqual(f.requests, []);
		f.run("window.confirmBox = async (...args) => { window.confirmCalls.push(args); return true; }");
		await f.element("updApply").onclick();
		assert.equal(f.requests[0][0], "/api/desktop/update");
		assert.equal(JSON.stringify(f.requests[0][1]), '{"apply":true}');
		assert.equal(f.toasts.at(-1), lang === "en" ? "The App is restarting and updating" : "App 正在重新啟動並更新");
		assert.deepEqual(f.openedUrls, []);
	}
});

test("desktop update e2e accepts staged scenarios without relaxing port restrictions", async () => {
	const { parseArgs } = await import("../desktop/scripts/update-e2e.mjs");
	const args = ["--old-app", "/tmp/old.app", "--new", "/tmp/new.tar.gz", "--new-version", "0.0.2", "--key-file", "/tmp/test-only-key", "--port", "19341"];
	assert.equal(parseArgs(args).scenario, undefined);
	for (const scenario of ["accept", "stage-quit", "stage-apply", "tamper"]) assert.equal(parseArgs([...args, "--scenario", scenario]).scenario, scenario);
	assert.throws(() => parseArgs([...args, "--scenario", "unknown"]), /--scenario/);
	assert.throws(() => parseArgs([...args, "--scenario", "accept", "--scenario", "tamper"]), /duplicate/);
	for (let port = 8780; port <= 8810; port++) {
		const invalid = [...args];
		invalid[invalid.length - 1] = String(port);
		assert.throws(() => parseArgs([...invalid, "--scenario", "tamper"]), /8780/);
	}
});

test("解析不了的網址回 400,服務不會當掉", async (t) => {
	const f = await main(t, false);
	const { connect } = await import("node:net");
	const raw = (path) => new Promise((resolve, reject) => {
		const socket = connect(Number(f.env.STEWARD_PORT), "127.0.0.1", () => socket.end(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
		let data = "";
		socket.on("data", (c) => (data += c));
		socket.on("end", () => resolve(data));
		socket.on("error", reject);
	});
	assert.match(await raw("//interactsh.com%2f.."), /^HTTP\/1\.1 400 /);
	const health = await fetch(f.base + "/api/health", { headers: { connection: "close" } });
	assert.equal(health.status, 200);
	assert.equal(f.child.exitCode, null);
});
