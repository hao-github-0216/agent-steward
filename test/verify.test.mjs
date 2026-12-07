// 驗證標註的唯讀統計、提示文字與巡檢更新。
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const DATA = mkdtempSync(join(tmpdir(), "steward-verify-"));
process.env.HOME = DATA;
process.env.USERPROFILE = DATA;
process.env.STEWARD_DATA_DIR = DATA;
process.env.XDG_CONFIG_HOME = join(DATA, "xdg");
process.env.HERDR_BIN_PATH = join(DATA, "no-herdr");
process.env.GIT_CONFIG_GLOBAL = join(DATA, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");
writeFileSync(join(DATA, "settings.json"), JSON.stringify({ version: 1, ui: { lang: "zh-TW" }, aiDetected: true, setupDone: true, access: { tailscale: { enabled: false } }, plugins: { notebook: { pythons: [] } } }));
after(() => {
	try { rmSync(DATA, { recursive: true, force: true }); }
	catch (error) { if (process.platform !== "win32" || error.code !== "EBUSY") throw error; }
});

const { DEFAULTS, settings, updateSettings } = await import("../src/settings.ts");
const { Store } = await import("../src/store.ts");
const { Steward } = await import("../src/steward.ts");
const { verifyStats } = await import("../src/verify.ts");
const { brief } = await import("../src/brief.ts");
const { prompt } = await import("../src/dispatch.ts");
const { patrolMessage } = await import("../src/patrol.ts");
const checks = { docs: false, untracked: false, ci: false, state: false };
const sample = { head: "head", total: 5, verified: 2, none: 2, missing: 1, at: new Date().toISOString() };
const project = { id: "test", name: "Verify", root: DATA, kind: "project", status: "active", private: false };

function git(root, ...args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim();
}
function repo() {
	const root = mkdtempSync(join(DATA, "repo-"));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "verify-test@example.invalid");
	git(root, "config", "user.name", "Verify Test");
	git(root, "config", "commit.gpgsign", "false");
	return root;
}
function commit(root, message) { git(root, "commit", "--allow-empty", "-qm", message); }
function history() {
	const root = repo();
	commit(root, "login\n\nVerified-by: e2e(login)");
	commit(root, "api\n\nVerified-by: e2e(real request) + unit");
	commit(root, "docs\n\nVerified-by: none(只改文件)");
	git(root, "checkout", "-qb", "feature", "HEAD~1");
	commit(root, "not tested\n\nVerified-by: NONE");
	git(root, "checkout", "-q", "main");
	commit(root, "no trailer");
	git(root, "merge", "-q", "--no-ff", "feature", "-m", "merge\n\nVerified-by: e2e(merge)");
	return root;
}
function fixture(root = DATA) {
	const dir = mkdtempSync(join(DATA, "store-"));
	const path = join(dir, "state.json");
	const store = new Store(path);
	const p = store.addProject({ root, name: "Verify", kind: "project", status: "active", private: false });
	return { path, store, p, steward: new Steward({ store }) };
}
function gitFiles(root, dir = ".git") {
	return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = `${dir}/${entry.name}`;
		return entry.isDirectory() ? gitFiles(root, path) : [path];
	}).sort();
}

test("設定:新設定與沒有 verification 的舊設定都補上預設值,可分別關閉", () => {
	assert.deepEqual(DEFAULTS.verification, { rules: true, track: true });
	assert.deepEqual(settings().verification, { rules: true, track: true });
	try {
		assert.deepEqual(updateSettings({ verification: { rules: false } }).verification, { rules: false, track: true });
		assert.deepEqual(updateSettings({ verification: { track: false } }).verification, { rules: false, track: false });
	} finally { updateSettings({ verification: { rules: true, track: true } }); }
});

test("verifyStats:五個非 merge commit 的證據、none 與缺漏,HEAD 可為 merge", () => {
	const root = history();
	const stats = verifyStats(root);
	assert.equal(stats.head, git(root, "rev-parse", "HEAD"));
	assert.equal(stats.total, 5);
	assert.equal(stats.verified, 2);
	assert.equal(stats.none, 2);
	assert.equal(stats.missing, 1);
	assert.ok(Number.isFinite(Date.parse(stats.at)));
	assert.equal(verifyStats(root, 3).total, 3);
});

test("verifyStats:子資料夾專案只算動到該資料夾的 commit", () => {
	const root = repo();
	mkdirSync(join(root, "a")); mkdirSync(join(root, "b"));
	writeFileSync(join(root, "a", "x.txt"), "1");
	git(root, "add", "-A"); commit(root, "a1\n\nVerified-by: e2e(a)");
	writeFileSync(join(root, "b", "y.txt"), "1");
	git(root, "add", "-A"); commit(root, "b1");
	writeFileSync(join(root, "b", "y.txt"), "2");
	git(root, "add", "-A"); commit(root, "b2\n\nVerified-by: none(b)");
	const a = verifyStats(join(root, "a")), b = verifyStats(join(root, "b"));
	assert.deepEqual([a.total, a.verified, a.none, a.missing], [1, 1, 0, 0]);
	assert.deepEqual([b.total, b.verified, b.none, b.missing], [2, 0, 1, 1]);
	assert.equal(verifyStats(root).total, 3);
	mkdirSync(join(root, "c"));
	assert.equal(verifyStats(join(root, "c")), undefined);
});

test("verifyStats:非 git、空 repo 與不存在的資料夾回傳 undefined", () => {
	assert.equal(verifyStats(DATA), undefined);
	assert.equal(verifyStats(repo()), undefined);
	assert.equal(verifyStats(join(DATA, "missing")), undefined);
});

test("verifyStats:最多讀最近 20 個 commit", () => {
	const root = repo();
	commit(root, "old evidence\n\nVerified-by: e2e(old)");
	for (let i = 0; i < 20; i++) commit(root, `new ${i}`);
	for (const n of [undefined, 50]) {
		const stats = verifyStats(root, n);
		assert.equal(stats.total, 20);
		assert.equal(stats.verified, 0);
		assert.equal(stats.missing, 20);
	}
});

test("verifyStats:空值與非 trailer 的內文不算證據,小寫 key 也能讀取", () => {
	const root = repo();
	commit(root, "body\n\nVerified-by: e2e(not a trailer)\n\nMore body text.");
	commit(root, "empty\n\nVerified-by:");
	commit(root, "case\n\nverified-by: unit");
	const stats = verifyStats(root);
	assert.equal(stats.total, 3);
	assert.equal(stats.verified, 1);
	assert.equal(stats.missing, 2);
});

test("verifyStats:執行前後的 git status、.git 檔案清單與內容都不變", () => {
	const root = history();
	writeFileSync(join(root, "staged.txt"), "staged\n");
	git(root, "add", "staged.txt");
	writeFileSync(join(root, "staged.txt"), "modified\n");
	writeFileSync(join(root, "untracked.txt"), "untracked\n");
	const snapshot = () => {
		const status = git(root, "--no-optional-locks", "status", "--porcelain");
		const files = gitFiles(root);
		return { status, files, hashes: files.map((file) => createHash("sha256").update(readFileSync(join(root, file))).digest("hex")) };
	};
	const before = snapshot();
	assert.equal(verifyStats(root).total, 5);
	assert.deepEqual(snapshot(), before);
});

test("brief:規則可開關,位於工作卡前,統計不依賴規則開關", () => {
	const { store, p } = fixture();
	store.updateState(p.id, { progress: "已有紀錄" });
	store.updateProject(p.id, { verify: sample });
	store.addCard({ projectId: p.id, title: "Test", agent: "pi", instructions: "test", doneCriteria: "test" });
	const cfg = settings().verification, before = { ...cfg };
	try {
		cfg.rules = true; cfg.track = true;
		const out = brief(store, p);
		assert.match(out, /\*\*驗證規則\*\*/);
		assert.match(out, /端對端測試/);
		assert.match(out, /不可以為了過關而刪測試/);
		assert.match(out, /同一個問題修三輪沒過/);
		assert.match(out, /Verified-by: none\(原因\)/);
		assert.ok(out.indexOf("**驗證規則**") < out.indexOf("**工作卡**"));
		assert.match(out, /最近 5 個 commit:2 個附了驗證證據,2 個標明沒驗證,1 個沒標註。/);
		cfg.rules = false;
		assert.doesNotMatch(brief(store, p), /驗證規則/);
		assert.match(brief(store, p), /最近 5 個 commit/);
		cfg.track = false;
		assert.doesNotMatch(brief(store, p), /最近 5 個 commit/);
	} finally { Object.assign(cfg, before); }
});

test("brief:沒有紀錄維持提早回傳,雜務與總覽不附規則", () => {
	const { store, p } = fixture();
	store.updateProject(p.id, { verify: sample });
	assert.match(brief(store, p), /管家還沒有這個專案的紀錄/);
	assert.doesNotMatch(brief(store, p), /驗證規則|最近 5 個 commit/);
	store.updateState(p.id, { progress: "已有紀錄" });
	for (const kind of ["misc", "overview"]) assert.doesNotMatch(brief(store, { ...p, kind }), /驗證規則/);
	store.updateProject(p.id, { verify: { ...sample, total: 0 } });
	assert.doesNotMatch(brief(store, p), /最近 0 個 commit/);
});

test("dispatch prompt:開啟時緊接完成標準加入要求,關閉時維持原本行數", () => {
	const card = { id: "card", title: "Verify", instructions: "implement", doneCriteria: "登入成功" };
	const cfg = settings().verification, before = { ...cfg };
	try {
		cfg.rules = true;
		const enabled = prompt(card, project, undefined, "目前進度");
		assert.match(enabled, /完成標準:登入成功\n驗證:完成前要實際跑過一次完成標準描述的行為\(端對端\)/);
		assert.match(enabled, /指令輸出或截圖路徑/);
		assert.match(enabled, /`Verified-by:`/);
		cfg.rules = false;
		const disabled = prompt(card, project, undefined, "目前進度");
		assert.doesNotMatch(disabled, /驗證:|Verified-by:/);
		assert.equal(enabled.split("\n").filter((line) => !line.startsWith("驗證:")).join("\n"), disabled);
	} finally { Object.assign(cfg, before); }
});

test("patrolMessage:只有樣本至少五筆且未驗證過半才提示,可關閉追蹤", () => {
	const cfg = settings().verification, before = { ...cfg };
	const msg = (verify) => patrolMessage(project, { isGit: true, newCommits: [], docs: [], untracked: [], ci: [], verify }, DEFAULTS.patrol, [], 0);
	try {
		cfg.track = true;
		assert.match(msg(sample), /驗證狀況:最近 5 個 commit 只有 2 個附了驗證證據/);
		assert.match(msg(sample), /不要為了 trailer 本身開卡/);
		for (const verify of [undefined, { ...sample, total: 4 }, { ...sample, total: 6, verified: 3 }, { ...sample, verified: 4, none: 0, missing: 1 }]) assert.doesNotMatch(msg(verify), /驗證狀況:/);
		cfg.track = false;
		assert.doesNotMatch(msg(sample), /驗證狀況:/);
	} finally { Object.assign(cfg, before); }
});

test("onPatrolTick:巡檢關閉仍更新所有啟用的專案與隱私專案,同一 HEAD 不重算,關閉追蹤會清掉統計", async () => {
	const { path, store, p, steward } = fixture(history());
	const q = store.addProject({ root: history(), name: "Second", kind: "project", status: "active", private: false });
	const priv = store.addProject({ root: history(), name: "Private", kind: "project", status: "active", private: true });
	const skipped = [
		store.addProject({ root: history(), name: "Closed", kind: "project", status: "closed", private: false }),
		store.addProject({ root: history(), name: "Pending", kind: "project", status: "pending", private: false }),
		store.addProject({ root: history(), name: "Ignored", kind: "project", status: "ignored", private: false }),
		store.addProject({ root: history(), name: "Misc", kind: "misc", status: "active", private: false }),
		store.addProject({ root: join(DATA, "gone"), name: "Gone", kind: "project", status: "active", private: false }),
	];
	const cfg = settings(), oldPatrol = cfg.patrol, oldTrack = cfg.verification.track;
	try {
		cfg.patrol = { ...oldPatrol, enabled: false, checks };
		cfg.verification.track = true;
		steward.patrol = async () => assert.fail("巡檢關閉時不送模型請求");
		await steward.onPatrolTick();
		const saved = new Store(path);
		for (const target of [p, q, priv]) {
			assert.equal(target.verify.total, 5);
			assert.deepEqual(saved.project(target.id).verify, target.verify);
		}
		for (const target of skipped) assert.equal(target.verify, undefined);
		const cached = p.verify;
		let updates = 0;
		const stop = store.onChange(() => updates++);
		await steward.onPatrolTick();
		assert.equal(p.verify, cached);
		assert.equal(updates, 0);
		commit(q.root, "new\n\nVerified-by: unit");
		await steward.onPatrolTick();
		assert.equal(q.verify.total, 6);
		assert.equal(q.verify.verified, 3);
		assert.equal(updates, 1);
		cfg.verification.track = false;
		commit(p.root, "tracking disabled");
		await steward.onPatrolTick();
		assert.equal(p.verify, undefined);
		assert.equal(new Store(path).project(p.id).verify, undefined);
		assert.ok(updates > 1);
		stop();
	} finally { cfg.patrol = oldPatrol; cfg.verification.track = oldTrack; }
});

test("onPatrolTick:第一次巡檢的 break 不影響後續專案的統計", async () => {
	const { store, p, steward } = fixture(history());
	const q = store.addProject({ root: history(), name: "Second", kind: "project", status: "active", private: false });
	const priv = store.addProject({ root: history(), name: "Private", kind: "project", status: "active", private: true });
	const cfg = settings(), oldPatrol = cfg.patrol;
	try {
		cfg.patrol = { ...oldPatrol, enabled: true, checks };
		const calls = [];
		steward.patrol = async (target) => calls.push(target.id);
		await steward.onPatrolTick();
		assert.deepEqual(calls, [p.id]);
		for (const target of [p, q, priv]) assert.equal(target.verify.total, 5);
	} finally { cfg.patrol = oldPatrol; }
});

test("patrol:手動巡檢更新後再傳入提示,隱私專案只存統計不送模型", async () => {
	const { store, p, steward } = fixture(history());
	const cfg = settings(), oldPatrol = cfg.patrol;
	try {
		cfg.patrol = { ...oldPatrol, enabled: false, checks };
		steward.send = async (_target, message) => {
			assert.equal(p.verify.total, 5);
			assert.match(message, /驗證狀況:最近 5 個 commit 只有 2 個附了驗證證據/);
			return "總結:無";
		};
		assert.equal((await steward.patrol(p, { force: true })).summary, "無");
		store.updateProject(p.id, { private: true });
		commit(p.root, "private change\n\nVerified-by: unit");
		steward.send = async () => assert.fail("隱私專案不得送模型請求");
		assert.match((await steward.patrol(p, { force: true })).skipped, /隱私專案不巡檢/);
		assert.equal(p.verify.total, 6);
		assert.equal(p.verify.verified, 3);
	} finally { cfg.patrol = oldPatrol; }
});

const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const tr = (text, vars = {}) => text.replace(/\{([^{}]+)\}/g, (_m, key) => String(vars[key]));
const esc = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

test("網頁設定:兩個驗證勾選框由既有 data-k 機制儲存", () => {
	const source = html.match(/^function agentsPane\(\) \{[\s\S]*?^\}/m)[0];
	const setState = { s: { cards: { defaultAgent: "" }, patrol: DEFAULTS.patrol, verification: { rules: true, track: true } } };
	const render = runInNewContext(source + "\nagentsPane", { setAgents: [], setState, state: { projects: [] }, agentIdOf: () => "", agentRow: () => "", tr, esc });
	const out = render();
	for (const key of ["rules", "track"]) assert.match(out, new RegExp(`data-k="verification\\.${key}" checked`));
	assert.ok(out.indexOf(">驗證</b>") > out.indexOf(">定期巡檢</b>"));
	assert.match(out, /管家只讀 commit 訊息,不會改你的 repo,也不會執行測試/);
	const collect = html.match(/^function collectSettings\(\) \{[\s\S]*?^\}/m)[0];
	const inputs = ["rules", "track"].map((key) => ({ dataset: { k: `verification.${key}` }, type: "checkbox", checked: false, hasAttribute: () => false }));
	runInNewContext(collect + "\ncollectSettings()", { setState, $: () => ({ querySelectorAll: (selector) => selector === "[data-k]" ? inputs : [] }) });
	assert.deepEqual(setState.s.verification, { rules: false, track: false });
	assert.doesNotMatch(render(), /data-k="verification\.(?:rules|track)" checked/);
});

test("網頁簡報:在最近工作前顯示統計,未過半才警示,追蹤關閉就隱藏", () => {
	const source = html.match(/^function renderBrief\(\) \{[\s\S]*?^\}/m)[0];
	const p = { ...project, verify: { ...sample }, state: { progress: "已有紀錄", recent: [{ at: sample.at, agent: "test", summary: "test" }] } };
	const output = { innerHTML: "" };
	const setState = { s: { verification: { track: true } } };
	const render = runInNewContext(source + "\nrenderBrief", { state: { projects: [p] }, sel: p.id, setState, $: (id) => id === "brief" ? output : null, tr, esc, ago: () => "剛剛" });
	render();
	assert.match(output.innerHTML, /<h4>驗證狀況<\/h4><p class="warn">最近 5 個 commit:2 個有驗證證據 · 2 個標明沒驗證 · 1 個沒標註。<\/p>/);
	assert.ok(output.innerHTML.indexOf("驗證狀況") < output.innerHTML.indexOf("最近的工作"));
	p.verify = { ...sample, total: 6, verified: 3 };
	render();
	assert.match(output.innerHTML, /<h4>驗證狀況<\/h4><p>/);
	setState.s.verification.track = false;
	render();
	assert.doesNotMatch(output.innerHTML, /驗證狀況/);
	setState.s.verification.track = true;
	p.verify.total = 0;
	render();
	assert.doesNotMatch(output.innerHTML, /驗證狀況/);
});
