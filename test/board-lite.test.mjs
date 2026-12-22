import "./helpers/git-isolation.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { cutChars, liteCard, liteProject } from "../src/board-lite.ts";
import { createSlowProxy } from "./helpers/slow-proxy.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "steward-board-lite-"));
const DATA = join(HOME, "data");
mkdirSync(DATA);
for (const key of Object.keys(process.env)) if (key.startsWith("STEWARD_") || key.startsWith("HERDR_")) delete process.env[key];
Object.assign(process.env, { HOME, USERPROFILE: HOME, STEWARD_DATA_DIR: DATA, XDG_CONFIG_HOME: HOME, APPDATA: HOME });
after(() => rmSync(HOME, { recursive: true, force: true }));
const { DEFAULTS } = await import("../src/settings.ts");
const PASSWORD = "temporary-board-lite-test-password";
const config = structuredClone(DEFAULTS);
const salt = randomBytes(16);
Object.assign(config, { aiDetected: true, setupDone: true });
Object.assign(config.server, { tailnetBindReviewed: true, hosts: ["127.0.0.1"] });
Object.assign(config.access, { requireLocalToken: true, passwordHash: `scrypt$${salt.toString("hex")}$${scryptSync(PASSWORD, salt, 32).toString("hex")}` });
config.ui.lang = "en";
config.patrol.enabled = false;
config.push.relay = "";
writeFileSync(join(DATA, "settings.json"), JSON.stringify(config));
const { Store } = await import("../src/store.ts");
const { displayProject, MISC_ROOT, OVERVIEW_ROOT } = await import("../src/projects.ts");
const { attentionCounts } = await import("../src/attention.ts");
const { missingCoreRoutes } = await import("../src/models.ts");
const { tr } = await import("../src/i18n.ts");

const LONG_FIELDS = ["instructions", "note", "doneCriteria"];
const prefix = (s, n) => Array.from(s).slice(0, n).join("");

function projectFixture() {
	return {
		id: "project-unit", root: "/synthetic/project", name: "測試專案", kind: "project", status: "active", private: false,
		createdAt: "2026-01-01T00:00:00.000Z", spaceId: "space-unit", extra: { kept: true },
		state: {
			goal: "目標 board 😀".repeat(60), progress: "進度 progress 🚀".repeat(80),
			nextSteps: Array.from({ length: 6 }, (_, i) => `${i} 下一步 next 😀`.repeat(40)),
			blockers: Array.from({ length: 5 }, (_, i) => `${i} 卡點 blocked 🚀`.repeat(40)),
			decisions: ["不送的決定"], recent: [{ at: "2026-01-01", agent: "pi", summary: "不送的摘要" }],
			updatedAt: "2026-01-02T00:00:00.000Z", extraState: "不送的欄位",
		},
	};
}

function cardFixture(column = "proposed") {
	return {
		id: "card-unit", projectId: "project-unit", title: "測試卡片", agent: "pi", column,
		instructions: "指示 implement 😀".repeat(100), note: "說明 note 🚀".repeat(80), doneCriteria: "標準 verify 🧪".repeat(40),
		createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", attempts: 2,
		thread: [{ id: "turn-unit", role: "agent", text: "完整追問內容", at: "2026-01-02" }], extra: { kept: true },
	};
}

test("cutChars:依 Unicode code point 截斷,不加省略號或切開 surrogate pair", () => {
	for (const [s, n, expected] of [
		["", 5, ""], ["abc", 0, ""], ["abc", 3, "abc"], ["abc", 10, "abc"], ["abcdef", 3, "abc"],
		["中英 mixed", 3, "中英 "], ["a😀b🚀c", 2, "a😀"], ["😀🚀🧪", 2, "😀🚀"],
		["a\u0301b", 1, "a"],
	]) assert.equal(cutChars(s, n), expected);
	for (const n of [120, 160, 200, 300]) {
		const s = "a".repeat(n - 1) + "😀z";
		assert.equal(cutChars(s, n), "a".repeat(n - 1) + "😀");
		assert.equal(Array.from(cutChars(s, n)).length, n);
	}
});

test("liteProject:只保留指定 state 欄位,截斷長度與項數,不改其他資料或輸入", () => {
	const p = projectFixture();
	const original = structuredClone(p);
	const result = liteProject(p, false);
	assert.deepEqual(result, {
		...p, stateLite: true,
		state: {
			goal: prefix(p.state.goal, 200), progress: prefix(p.state.progress, 300),
			nextSteps: p.state.nextSteps.slice(0, 3).map((s) => prefix(s, 160)),
			blockers: p.state.blockers.slice(0, 3).map((s) => prefix(s, 160)), updatedAt: p.state.updatedAt,
		},
	});
	assert.equal(typeof result.state.goal, "string");
	assert.equal(typeof result.state.progress, "string");
	for (const key of ["nextSteps", "blockers"]) {
		assert.ok(Array.isArray(result.state[key]));
		assert.ok(result.state[key].every((s) => typeof s === "string"));
	}
	assert.deepEqual(p, original);
	assert.notEqual(result.state, p.state);
	assert.notEqual(result.state.nextSteps, p.state.nextSteps);
});

test("liteProject:null 與缺少的欄位不送,空字串與空陣列保持原型別", () => {
	const p = projectFixture();
	for (const state of [{}, { goal: null, progress: null, nextSteps: null, blockers: null, updatedAt: null }, null, undefined]) {
		assert.deepEqual(liteProject({ ...p, state }, false), { ...p, state: {}, stateLite: true });
	}
	const state = { goal: "", progress: "", nextSteps: [], blockers: [], updatedAt: "" };
	assert.deepEqual(liteProject({ ...p, state }, false).state, state);
	const short = { goal: "短目標", progress: "short", nextSteps: ["one"], blockers: ["two"], updatedAt: p.state.updatedAt };
	assert.deepEqual(liteProject({ ...p, state: short }, false).state, short);
});

test("liteProject:keepFull 保留完整 state,不加 stateLite,不改輸入", () => {
	const p = projectFixture();
	const original = structuredClone(p);
	assert.deepEqual(liteProject(p, true), original);
	assert.equal(Object.hasOwn(liteProject(p, true), "stateLite"), false);
	assert.deepEqual(p, original);
});

test("liteCard:未結束的每個 column 都把三個長欄位截為 120 字元,其他欄位照舊", () => {
	for (const column of ["proposed", "approved", "running", "blocked"]) {
		const c = cardFixture(column);
		const original = structuredClone(c);
		const expected = { ...c, lite: true };
		for (const key of LONG_FIELDS) expected[key] = prefix(c[key], 120);
		assert.deepEqual(liteCard(c), expected);
		for (const key of LONG_FIELDS) {
			assert.equal(typeof liteCard(c)[key], "string");
			assert.equal(Array.from(liteCard(c)[key]).length, 120);
		}
		assert.deepEqual(c, original);
	}
});

test("liteCard:done 與 rejected 不送任何長欄位,仍保留其他欄位與追問", () => {
	for (const column of ["done", "rejected"]) {
		const c = cardFixture(column);
		const original = structuredClone(c);
		const expected = { ...c, lite: true };
		for (const key of LONG_FIELDS) delete expected[key];
		const result = liteCard(c);
		assert.deepEqual(result, expected);
		for (const key of LONG_FIELDS) assert.equal(Object.hasOwn(result, key), false);
		assert.deepEqual(c, original);
	}
});

test("liteCard:缺少的欄位不補上,空字串與短文字不變", () => {
	const c = cardFixture();
	for (const key of LONG_FIELDS) delete c[key];
	assert.deepEqual(liteCard(c), { ...c, lite: true });
	const short = { ...c, instructions: "", note: "短說明 😀", doneCriteria: "short" };
	assert.deepEqual(liteCard(short), { ...short, lite: true });
});

function syntheticText(length, seed) {
	const words = ["專案", "看板", "進度", "資料", "規格", "驗證", "介面", "連線", "工作", "狀態", "更新", "查詢", "整理", "完成", "測試", "回應",
		"board", "project", "review", "update", "verify", "state", "mobile", "network", "request", "result", "fixture", "change", "ready", "check", "data", "next", "😀", "🚀"];
	let state = seed + 1;
	let text = "中英 synthetic ";
	while (Array.from(text).length < length) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		text += words[(state >>> 0) % words.length] + " ";
	}
	return prefix(text, length);
}

function seedStore() {
	const projects = {};
	const cards = {};
	const at = "2026-01-01T00:00:00.000Z";
	for (let i = 0; i < 70; i++) {
		const active = i < 4 || i >= 68;
		const id = `synthetic-project-${i}`;
		const root = i === 68 ? MISC_ROOT : i === 69 ? OVERVIEW_ROOT : join(HOME, "projects", String(i));
		if (i < 68) mkdirSync(root, { recursive: true });
		const text = (length, field) => syntheticText(length, i * 1000 + field);
		projects[id] = {
			id, root, name: i === 68 ? "雜務" : i === 69 ? "總覽" : `合成專案 ${i}`,
			kind: i === 68 ? "misc" : i === 69 ? "overview" : "project", status: active ? "active" : ["ignored", "closed", "pending"][i % 3],
			private: false, createdAt: at, lastActivityAt: at,
			state: {
				goal: text(active ? 600 : 300, 1), progress: text(active ? 3000 : 1500, 2),
				decisions: Array.from({ length: active ? 20 : 10 }, (_, n) => text(200, 10 + n)),
				recent: Array.from({ length: active ? 12 : 6 }, (_, n) => ({ at, agent: "pi", summary: text(300, 40 + n) })),
				nextSteps: Array.from({ length: active ? 10 : 5 }, (_, n) => text(150, 60 + n)),
				blockers: Array.from({ length: active ? 5 : 3 }, (_, n) => text(150, 80 + n)),
				updatedAt: at, extraState: "精簡版不送的額外狀態",
			},
		};
	}
	for (let i = 0; i < 160; i++) {
		const id = `synthetic-card-${i}`;
		cards[id] = {
			id, projectId: `synthetic-project-${i % 68}`, title: `合成工作卡 ${i}`, agent: "pi",
			column: i < 115 ? "done" : i < 134 ? "rejected" : i % 2 ? "proposed" : "blocked",
			instructions: syntheticText(1500, 100000 + i * 3), note: syntheticText(700, 100001 + i * 3), doneCriteria: syntheticText(400, 100002 + i * 3),
			createdAt: at, updatedAt: at, attempts: i % 3,
		};
	}
	writeFileSync(join(DATA, "state.json"), JSON.stringify({ version: 1, projects, cards, cursors: {} }));
}

async function freePort() {
	const server = createServer();
	await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	assert.ok(![8791, 8792, 8793].includes(port));
	return port;
}

async function within(promise, ms) {
	let timer;
	try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Child did not exit in time")), ms); })]); }
	finally { clearTimeout(timer); }
}

async function launch(t) {
	seedStore();
	const port = await freePort();
	let terminalPort;
	do { terminalPort = await freePort(); } while (terminalPort === port);
	const herdr = join(HOME, process.platform === "win32" ? "herdr.cmd" : "herdr");
	writeFileSync(herdr, process.platform === "win32" ? "@echo off\r\necho {}\r\n" : "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o755 });
	const env = { ...process.env, STEWARD_HOSTS: "127.0.0.1", STEWARD_PORT: String(port), STEWARD_TERMINAL_PORT: String(terminalPort),
		STEWARD_APP_DIR: ROOT, HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(HOME, "no-herdr.sock") };
	const base = `http://127.0.0.1:${port}`;
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src/main.ts")], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
	const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal })); });
	let output = "";
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		try { await within(exited, 4500); } catch { child.kill("SIGKILL"); await within(exited, 2000); }
		if (!t.passed) t.diagnostic(output);
	});
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Test server did not start: " + output)), 15000);
		const collect = (chunk) => {
			output += chunk;
			if (output.includes(`[server] ${base}`)) { clearTimeout(timer); resolve(); }
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		child.once("error", (error) => { clearTimeout(timer); reject(error); });
		child.once("close", () => { clearTimeout(timer); reject(new Error("Test server exited: " + output)); });
	});
	const f = { port, cookie: "" };
	f.request = (path, init = {}) => fetch(base + path, { ...init, signal: init.signal ?? AbortSignal.timeout(5000), headers: { connection: "close", ...init.headers } });
	f.browser = (path) => f.request(path, { headers: { cookie: f.cookie } });
	f.post = (path, body = {}) => f.request(path, { method: "POST", headers: { cookie: f.cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) });
	f.json = async (path) => {
		const response = await f.browser(path);
		assert.equal(response.status, 200);
		return response.json();
	};
	const health = await f.request("/api/health");
	assert.equal(health.status, 200);
	await health.arrayBuffer();
	return f;
}

function fullBoard(store) {
	return {
		projects: store.projects().map(displayProject), cards: store.cards(),
		spaceInfo: Object.fromEntries(store.projects().filter((p) => p.kind === "project" && p.status === "active")
			.map((p) => [p.id, { nameDiffers: false, strays: 0, panes: 0, working: 0 }])),
		attention: attentionCounts(store, []), watcher: { lastError: tr("讀不到 herdr 窗格清單"), panes: [] },
		setup: { missing: missingCoreRoutes() },
	};
}

function expectedLite(board, fullId) {
	return {
		...board, lite: true,
		projects: board.projects.map((p) => p.id === fullId ? p : {
			...p, stateLite: true,
			state: {
				goal: prefix(p.state.goal, 200), progress: prefix(p.state.progress, 300),
				nextSteps: p.state.nextSteps.slice(0, 3).map((s) => prefix(s, 160)),
				blockers: p.state.blockers.slice(0, 3).map((s) => prefix(s, 160)), updatedAt: p.state.updatedAt,
			},
		}),
		cards: board.cards.map((c) => {
			const card = { ...c, lite: true };
			for (const key of LONG_FIELDS) {
				if (c.column === "done" || c.column === "rejected") delete card[key];
				else card[key] = prefix(c[key], 120);
			}
			return card;
		}),
	};
}

function raw(port, path, headers) {
	return new Promise((resolve, reject) => {
		const startedAt = performance.now();
		const req = request({ host: "127.0.0.1", port, path, signal: AbortSignal.timeout(60000), headers: { connection: "close", ...headers } }, (res) => {
			const chunks = [];
			res.on("error", reject);
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), elapsedMs: performance.now() - startedAt }));
		});
		req.on("error", reject);
		req.end();
	});
}

test("slow-proxy:參數檢查", async () => {
	for (const options of [{ targetPort: 0 }, { targetPort: 70000 }, { targetPort: 12345, delayMs: -1 }, { targetPort: 12345, holdMs: NaN },
		{ targetPort: 12345, bytesPerSecond: 0 }, { targetPort: 12345, bytesPerSecond: NaN }]) {
		await assert.rejects(createSlowProxy(options));
	}
});

test("slow-proxy:雙向傳送完整位元組,延遲、限速與 hold 不會丟掉半關閉後的資料", { timeout: 15000 }, async (t) => {
	const sockets = new Set();
	const echo = createServer({ allowHalfOpen: true }, (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		const chunks = [];
		socket.on("data", (chunk) => chunks.push(chunk));
		socket.once("end", () => socket.end(Buffer.concat(chunks)));
	});
	await new Promise((resolve, reject) => { echo.once("error", reject); echo.listen(0, "127.0.0.1", resolve); });
	t.after(() => new Promise((resolve) => { echo.close(resolve); for (const socket of sockets) socket.destroy(); }));
	const payload = Buffer.from("合成 TCP data 😀 ".repeat(1200));
	for (const options of [{}, { delayMs: 12, bytesPerSecond: 40000 }, { holdMs: 40 }]) {
		const proxy = await createSlowProxy({ targetPort: echo.address().port, ...options });
		try {
			const received = await new Promise((resolve, reject) => {
				const socket = createConnection({ host: "127.0.0.1", port: proxy.port });
				const chunks = [];
				socket.setTimeout(10000, () => socket.destroy(new Error("Echo timed out")));
				socket.on("error", reject);
				socket.on("data", (chunk) => chunks.push(chunk));
				socket.once("end", () => resolve(Buffer.concat(chunks)));
				socket.end(payload);
			});
			assert.deepEqual(received, payload);
		} finally { await proxy.close(); }
	}
});

test("HTTP:完整與精簡看板、單筆查詢、認證及慢速 gzip 傳輸", { timeout: 120000 }, async (t) => {
	const f = await launch(t);
	const paths = ["/api/board", "/api/board?lite=1", "/api/board?lite=1&full=synthetic-project-0", "/api/cards/synthetic-card-0", "/api/projects/synthetic-project-0",
		"/api/cards/not-found", "/api/projects/not-found"];
	await t.test("未登入都回 401", async () => {
		for (const path of paths) {
			const response = await f.request(path);
			assert.equal(response.status, 401, path);
			await response.arrayBuffer();
		}
	});
	const login = await f.post("/api/auth/login", { password: PASSWORD });
	assert.equal(login.status, 200);
	f.cookie = login.headers.get("set-cookie").split(";")[0];
	await login.arrayBuffer();
	await t.test("鎖住時沿用看板的鎖定回應,解鎖後可繼續", async () => {
		const lock = await f.post("/api/auth/lock");
		assert.equal(lock.status, 200);
		await lock.arrayBuffer();
		const expected = await (await f.browser("/api/board")).json();
		assert.equal(expected.locked, true);
		for (const path of paths) {
			const response = await f.browser(path);
			assert.equal(response.status, 401, path);
			assert.deepEqual(await response.json(), expected, path);
		}
		const unlock = await f.post("/api/auth/unlock", { password: PASSWORD });
		assert.equal(unlock.status, 200);
		await unlock.arrayBuffer();
	});
	const expected = fullBoard(new Store(join(DATA, "state.json")));
	assert.equal(expected.projects.length, 70);
	assert.equal(expected.projects.filter((p) => p.status === "active").length, 6);
	assert.equal(expected.cards.length, 160);
	assert.equal(expected.cards.filter((c) => c.column === "done").length, 115);
	assert.equal(expected.cards.filter((c) => c.column === "rejected").length, 19);
	const full = await f.json("/api/board");
	await t.test("未指定 lite=1 時與 store 直接組成的舊版完整看板 deepEqual", async () => {
		assert.deepEqual(full, expected);
		for (const query of ["?lite=0", "?lite=true", "?lite=", "?full=synthetic-project-0"]) assert.deepEqual(await f.json("/api/board" + query), expected);
		assert.equal(Object.hasOwn(full, "lite"), false);
	});
	const lite = await f.json("/api/board?lite=1");
	await t.test("lite 欄位符合規格;full 只保留指定專案,不存在則忽略", async () => {
		assert.deepEqual(lite, expectedLite(full));
		for (const id of ["synthetic-project-0", "synthetic-project-4", "synthetic-project-68"]) {
			const response = await f.json("/api/board?lite=1&full=" + id);
			assert.deepEqual(response, expectedLite(full, id));
			assert.equal(Object.hasOwn(response.projects.find((p) => p.id === id), "stateLite"), false);
		}
		assert.deepEqual(await f.json("/api/board?lite=1&full=not-found"), lite);
		assert.deepEqual(await f.json("/api/board"), full);
	});
	await t.test("每張卡與每個專案的 GET 都與完整看板 deepEqual,包含 displayProject 翻譯", async () => {
		for (const card of full.cards) assert.deepEqual(await f.json("/api/cards/" + card.id), card);
		for (const project of full.projects) assert.deepEqual(await f.json("/api/projects/" + project.id), project);
		const special = full.projects.find((p) => p.root === tr(MISC_ROOT));
		assert.notEqual(special.name, "雜務");
		for (const [path, error] of [["/api/cards/not-found", "unknown card"], ["/api/projects/not-found", "unknown project"], ["/api/projects/create", "unknown project"]]) {
			const response = await f.browser(path);
			assert.equal(response.status, 404);
			assert.deepEqual(await response.json(), { error });
		}
		assert.deepEqual(await f.json("/api/projects/synthetic-project-0/subdirs"), { dirs: [] });
		const strays = await f.browser("/api/projects/synthetic-project-0/strays");
		assert.equal(strays.status, 404);
		assert.deepEqual(await strays.json(), { error: "not found" });
	});
	await t.test("單向 110ms、40000 bytes/s:精簡 gzip 小於完整 gzip 的 20%", async () => {
		const proxy = await createSlowProxy({ targetPort: f.port, delayMs: 110, bytesPerSecond: 40000 });
		try {
			const headers = { cookie: f.cookie, "accept-encoding": "gzip" };
			const large = await raw(proxy.port, "/api/board", headers);
			const small = await raw(proxy.port, "/api/board?lite=1", headers);
			for (const response of [large, small]) {
				assert.equal(response.status, 200);
				assert.equal(response.headers["content-encoding"], "gzip");
				assert.equal(response.headers["cache-control"], "no-store");
			}
			assert.deepEqual(JSON.parse(gunzipSync(large.body).toString("utf8")), full);
			assert.deepEqual(JSON.parse(gunzipSync(small.body).toString("utf8")), lite);
			t.diagnostic(`完整 gzip: ${large.body.length} bytes, ${large.elapsedMs.toFixed(1)} ms`);
			t.diagnostic(`精簡 gzip: ${small.body.length} bytes, ${small.elapsedMs.toFixed(1)} ms`);
			t.diagnostic(`精簡/完整 gzip: ${(small.body.length / large.body.length * 100).toFixed(2)}%`);
			assert.ok(small.body.length < large.body.length * 0.2, `精簡 ${small.body.length} bytes 應小於完整 ${large.body.length} bytes 的 20%`);
		} finally { await proxy.close(); }
	});
});
