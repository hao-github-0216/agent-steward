import "./helpers/git-isolation.mjs";
import "./helpers/data-dir.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "steward-mosh-update-"));
after(() => rmSync(HOME, { recursive: true, force: true }));
const { classifyMoshSource, moshStatus, parseMoshVersion } = await import("../src/mosh.ts");
const { checkMoshUpdate, moshUpgradeCommand, newerMoshVersion, parseMoshTag, upgradeMosh } = await import("../src/mosh-update.ts");
const { DEFAULTS } = await import("../src/settings.ts");
const unix = { skip: process.platform === "win32" && "mosh is not supported on Windows" };

function env(t, key, value) {
	const old = process.env[key];
	if (value === undefined) delete process.env[key]; else process.env[key] = value;
	t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}
function fixture(t, { brew = false, output, stderr = false, hang = false, gate = false, fail = false } = {}) {
	const prefix = mkdtempSync(join(HOME, "prefix-")), bin = join(prefix, "bin");
	mkdirSync(bin);
	const path = join(bin, "mosh-server"), versionFile = join(prefix, "version"), calls = join(prefix, "calls");
	writeFileSync(versionFile, "1.4.0");
	writeFileSync(path, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.slice(2).join(' ') !== '--version') process.exit(9);
fs.appendFileSync(${JSON.stringify(calls)}, 'version\\n');
${hang ? "setInterval(() => {}, 1000);" : `process.${stderr ? "stderr" : "stdout"}.write(${output === undefined ? `'mosh-server (mosh ' + fs.readFileSync(${JSON.stringify(versionFile)}, 'utf8') + ') [build]\\nCopyright\\n'` : JSON.stringify(output)});`}
`, { mode: 0o755 });
	const brewPath = join(bin, "brew");
	if (brew) writeFileSync(brewPath, `#!${process.execPath}
const fs = require('node:fs');
(async () => {
const args = process.argv.slice(2).join(' ');
if (args === '--prefix') { console.log(${JSON.stringify(prefix)}); return; }
if (args !== 'upgrade mosh') process.exit(8);
fs.appendFileSync(${JSON.stringify(calls)}, 'upgrade mosh\\n');
${gate ? `await new Promise(done => {
	const released = () => { if (fs.existsSync(${JSON.stringify(join(prefix, "release"))})) { w.close(); done(); } };
	const w = fs.watch(${JSON.stringify(prefix)}, released);
	fs.writeFileSync(${JSON.stringify(join(prefix, "started"))}, '');
	released();
});` : ""}
${fail ? "console.error('fixture upgrade failed'); process.exit(7);" : `fs.writeFileSync(${JSON.stringify(versionFile)}, '1.5.0'); console.log('fixture upgraded');`}
})();
`, { mode: 0o755 });
	env(t, "STEWARD_MOSH_SERVER", path);
	t.after(() => { if (gate) writeFileSync(join(prefix, "release"), ""); });
	return { path, prefix, brewPath, versionFile, calls };
}
async function listen(t, handler) {
	const server = createServer(handler);
	await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
	const { port } = server.address();
	assert.ok(![8791, 8792, 8793].includes(port));
	t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
	return `http://127.0.0.1:${port}`;
}
async function fileCreated(path) {
	if (existsSync(path)) return;
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => { w.close(); reject(new Error(`File not created: ${path}`)); }, 5000);
		const w = watch(join(path, ".."), () => {
			if (existsSync(path)) { clearTimeout(timer); w.close(); resolve(); }
		});
		if (existsSync(path)) { clearTimeout(timer); w.close(); resolve(); }
	});
}

test("version parser uses the first line and rejects unknown output", () => {
	for (const [output, expected] of [
		["mosh-server (mosh 1.4.0) [build mosh 1.4.0]\nCopyright", "1.4.0"],
		["mosh-server (mosh 1.3.2)\r\n", "1.3.2"], ["mosh-server 1.5.0\n", "1.5.0"],
		["mosh-server (mosh 1.4.0-rc1)", "1.4.0"], ["\nmosh-server (mosh 1.4.0)\n", "1.4.0"],
		["not mosh 1.4.0", undefined], ["unknown\nmosh-server (mosh 1.4.0)", undefined], ["", undefined],
	]) assert.equal(parseMoshVersion(output), expected, output);
});

test("sources distinguish Homebrew, apt, dnf, and unrelated paths", () => {
	assert.equal(classifyMoshSource("/opt/homebrew/bin/mosh-server"), "brew");
	assert.equal(classifyMoshSource("/usr/local/Cellar/mosh/1.4.0/bin/mosh-server"), "brew");
	assert.equal(classifyMoshSource("/usr/local/bin/mosh-server", "/usr/local"), "brew");
	assert.equal(classifyMoshSource("/usr/local/bin/mosh-server"), "other");
	assert.equal(classifyMoshSource("/tmp/homebrewish/bin/mosh-server", "/tmp/homebrew"), "other");
	assert.equal(classifyMoshSource("/usr/bin/mosh-server", undefined, 'ID=ubuntu\nID_LIKE=debian\n'), "apt");
	assert.equal(classifyMoshSource("/usr/bin/mosh-server", undefined, 'ID=rocky\nID_LIKE="rhel centos fedora"\n'), "dnf");
	assert.equal(classifyMoshSource("/usr/bin/mosh-server", undefined, "", true, false), "apt");
	assert.equal(classifyMoshSource("/usr/bin/mosh-server", undefined, "", false, true), "dnf");
	assert.equal(classifyMoshSource("/usr/bin/mosh-server"), "other");
	assert.equal(classifyMoshSource("/tmp/mosh-server", undefined, "ID=debian", true), "other");
});

test("release tags and numeric version comparisons", () => {
	for (const tag of ["mosh-1.4.0", "v1.4.0", "1.4.0"]) assert.equal(parseMoshTag(tag), "1.4.0");
	for (const tag of [null, {}, "mosh-next", "mosh-1.4", "mosh-1.4.0-rc1"]) assert.equal(parseMoshTag(tag), undefined);
	assert.equal(newerMoshVersion("1.10.0", "1.9.9"), true);
	assert.equal(newerMoshVersion("2.0.0", "1.99.99"), true);
	assert.equal(newerMoshVersion("1.4.1", "1.4.0"), true);
	for (const installed of ["1.4.0", "1.5.0", "unknown"]) assert.equal(newerMoshVersion("1.4.0", installed), false);
	assert.equal(moshUpgradeCommand("brew"), "brew upgrade mosh");
	assert.equal(moshUpgradeCommand("apt"), "sudo apt-get install --only-upgrade mosh");
	assert.equal(moshUpgradeCommand("dnf"), "sudo dnf upgrade mosh");
	assert.equal(moshUpgradeCommand("other"), undefined);
});

test("status reads stdout/stderr, caches for ten minutes by executable path", unix, async (t) => {
	const first = fixture(t);
	assert.deepEqual(await moshStatus(), { available: true, platform: "ok", path: first.path, version: "1.4.0", source: "other" });
	writeFileSync(first.versionFile, "1.5.0");
	assert.equal((await moshStatus()).version, "1.4.0");
	assert.equal(readFileSync(first.calls, "utf8"), "version\n");
	fixture(t, { output: "mosh-server (mosh 1.3.2)\n", stderr: true });
	assert.equal((await moshStatus()).version, "1.3.2");
	process.env.STEWARD_MOSH_SERVER = first.path;
	const now = Date.now();
	t.mock.method(Date, "now", () => now + 600_001);
	assert.equal((await moshStatus()).version, "1.5.0");
});

test("unknown output and a three-second version timeout leave version undefined", { ...unix, timeout: 6000 }, async (t) => {
	fixture(t, { output: "unrecognized\n" });
	assert.equal((await moshStatus()).version, undefined);
	fixture(t, { hang: true });
	const start = performance.now();
	assert.equal((await moshStatus()).version, undefined);
	assert.ok(performance.now() - start >= 2900);
});

test("fake GitHub: update, no update, daily cache, forced refresh, and user agent", unix, async (t) => {
	fixture(t);
	let hits = 0, tag = "mosh-1.5.0";
	const base = await listen(t, (req, res) => {
		hits++;
		assert.equal(req.headers["user-agent"], "agent-steward");
		res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ tag_name: tag }));
	});
	env(t, "STEWARD_MOSH_RELEASE_URL", base + "/releases/latest");
	assert.deepEqual(await checkMoshUpdate(false), { installed: "1.4.0", latest: "1.5.0", hasUpdate: true, source: "other", canUpgrade: false, command: undefined });
	tag = "mosh-1.4.0";
	assert.equal((await checkMoshUpdate(false)).latest, "1.5.0");
	assert.equal(hits, 1);
	assert.equal((await checkMoshUpdate(true)).hasUpdate, false);
	assert.equal(hits, 2);
	const now = Date.now();
	t.mock.method(Date, "now", () => now + 86_400_001);
	await checkMoshUpdate(false);
	assert.equal(hits, 3);
});

test("fake GitHub errors are returned and cached, including invalid tags", unix, async (t) => {
	fixture(t);
	let hits = 0;
	const base = await listen(t, (req, res) => {
		hits++;
		if (req.url === "/404") { res.writeHead(404); res.end(); }
		else { res.writeHead(200, { "content-type": "application/json" }); res.end('{"tag_name":"unrecognized"}'); }
	});
	env(t, "STEWARD_MOSH_RELEASE_URL", base + "/404");
	let info = await checkMoshUpdate(true);
	assert.equal(info.hasUpdate, false);
	assert.match(info.error, /404/);
	await checkMoshUpdate(false);
	assert.equal(hits, 1);
	process.env.STEWARD_MOSH_RELEASE_URL = base + "/invalid";
	info = await checkMoshUpdate(true);
	assert.equal(info.hasUpdate, false);
	assert.ok(info.error);
});

test("fake GitHub times out after ten seconds", { ...unix, timeout: 15000 }, async (t) => {
	fixture(t);
	const base = await listen(t, () => {});
	env(t, "STEWARD_MOSH_RELEASE_URL", base + "/timeout");
	const start = performance.now(), info = await checkMoshUpdate(true);
	assert.equal(info.hasUpdate, false);
	assert.ok(info.error);
	assert.ok(performance.now() - start >= 9900);
});

test("only Homebrew allows upgrades; non-brew never runs brew from PATH", unix, async (t) => {
	const fake = fixture(t);
	writeFileSync(join(fake.prefix, "bin", "brew"), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(fake.prefix, "unexpected"))}, 'called'); process.exit(1);\n`, { mode: 0o755 });
	const result = await upgradeMosh();
	assert.equal(result.ok, false);
	assert.ok(result.error);
	assert.equal(existsSync(join(fake.prefix, "unexpected")), true, "Only the local --prefix probe runs");
	assert.equal(readFileSync(fake.calls, "utf8"), "version\n");
	const base = await listen(t, (_, res) => res.end('{"tag_name":"mosh-1.5.0"}'));
	env(t, "STEWARD_MOSH_RELEASE_URL", base);
	assert.equal((await checkMoshUpdate(true)).canUpgrade, false);
});

test("fake-prefix Homebrew upgrade uses fixed args, refreshes version, and rejects overlap", unix, async (t) => {
	const fake = fixture(t, { brew: true, gate: true });
	const base = await listen(t, (_, res) => res.end('{"tag_name":"mosh-1.5.0"}'));
	env(t, "STEWARD_MOSH_RELEASE_URL", base);
	const info = await checkMoshUpdate(true);
	assert.equal(info.source, "brew");
	assert.equal(info.canUpgrade, true);
	assert.equal(info.hasUpdate, true);
	const first = upgradeMosh();
	await fileCreated(join(fake.prefix, "started"));
	const second = await upgradeMosh();
	assert.equal(second.ok, false);
	assert.ok(second.error);
	writeFileSync(join(fake.prefix, "release"), "");
	const result = await first;
	assert.equal(result.ok, true);
	assert.equal(result.version, "1.5.0");
	assert.equal((await checkMoshUpdate(false)).hasUpdate, false);
	assert.deepEqual(readFileSync(fake.calls, "utf8").trim().split("\n"), ["version", "upgrade mosh", "version"]);
});

test("a missing prefix brew never falls back to PATH; brew failure reports failure", unix, async (t) => {
	const fake = fixture(t, { brew: true });
	assert.equal((await moshStatus()).source, "brew");
	rmSync(fake.brewPath);
	const trap = join(fake.prefix, "trap"); mkdirSync(trap);
	const marker = join(fake.prefix, "path-brew-ran");
	writeFileSync(join(trap, "brew"), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`, { mode: 0o755 });
	env(t, "PATH", trap + ":" + process.env.PATH);
	assert.equal((await upgradeMosh()).ok, false);
	assert.equal(existsSync(marker), false);
	fixture(t, { brew: true, fail: true });
	const result = await upgradeMosh();
	assert.equal(result.ok, false);
	assert.equal(result.version, "1.4.0");
	assert.ok(result.error);
});

async function freePort(t) {
	const server = createServer();
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	assert.ok(![8791, 8792, 8793].includes(port));
	return port;
}
async function launch(t, fake, releaseUrl) {
	const home = mkdtempSync(join(HOME, "http-")), data = join(home, "data"); mkdirSync(data);
	const config = structuredClone(DEFAULTS), password = "temporary-mosh-update-password", salt = randomBytes(16);
	config.aiDetected = true; config.setupDone = true; config.server.hosts = ["127.0.0.1"]; config.server.tailnetBindReviewed = true;
	config.access.lan.enabled = false; config.access.tailscale.enabled = false; config.patrol.enabled = false; config.push.relay = "";
	config.access.passwordHash = `scrypt$${salt.toString("hex")}$${scryptSync(password, salt, 32).toString("hex")}`;
	writeFileSync(join(data, "settings.json"), JSON.stringify(config));
	const herdr = join(home, "herdr"); writeFileSync(herdr, "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o755 });
	const port = await freePort(t), base = `http://127.0.0.1:${port}`;
	const childEnv = { ...process.env };
	for (const key of Object.keys(childEnv)) if (key.startsWith("STEWARD_") || key.startsWith("HERDR_")) delete childEnv[key];
	Object.assign(childEnv, { HOME: home, USERPROFILE: home, STEWARD_DATA_DIR: data, XDG_CONFIG_HOME: home, APPDATA: home,
		STEWARD_HOSTS: "127.0.0.1", STEWARD_PORT: String(port), STEWARD_TERMINAL_PORT: String(await freePort(t)), STEWARD_DESKTOP: "1",
		STEWARD_APP_DIR: ROOT, HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(home, "absent.sock"),
		STEWARD_MOSH_SERVER: fake.path, STEWARD_MOSH_BIND: "127.0.0.1", STEWARD_MOSH_RELEASE_URL: releaseUrl });
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src/main.ts")], { cwd: ROOT, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		await exited;
	});
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`Isolated server did not start: ${output}`)), 15000);
		const collect = (data) => { output += data; if (output.includes(`[server] ${base}`)) { clearTimeout(timer); resolve(); } };
		child.stdout.on("data", collect); child.stderr.on("data", collect);
		child.once("error", (e) => { clearTimeout(timer); reject(e); });
		child.once("close", () => { clearTimeout(timer); reject(new Error(output)); });
	});
	const request = (path, { method = "GET", cookie, body } = {}) => fetch(base + path, {
		method, headers: { origin: base, "content-type": "application/json", connection: "close", ...(cookie ? { cookie } : {}) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(14000),
	});
	return { request, password };
}

test("isolated HTTP: status has version, update needs sign-in, locked upgrade is rejected", { ...unix, timeout: 30000 }, async (t) => {
	const fake = fixture(t, { brew: true });
	const release = await listen(t, (_, res) => res.end('{"tag_name":"mosh-1.5.0"}'));
	const api = await launch(t, fake, release);
	for (const [path, method] of [["/api/mosh/update", "GET"], ["/api/mosh/upgrade", "POST"]]) {
		const r = await api.request(path, { method, ...(method === "POST" ? { body: {} } : {}) });
		assert.equal(r.status, 401); await r.arrayBuffer();
	}
	let r = await api.request("/api/auth/login", { method: "POST", body: { password: api.password } });
	assert.equal(r.status, 200); await r.arrayBuffer();
	const cookie = r.headers.get("set-cookie").split(";")[0];
	r = await api.request("/api/mosh/status", { cookie });
	assert.equal(r.status, 200);
	assert.deepEqual(await r.json(), { available: true, platform: "ok", path: fake.path, version: "1.4.0", source: "brew", host: "127.0.0.1" });
	r = await api.request("/api/mosh/update", { cookie });
	assert.equal(r.status, 200);
	assert.deepEqual(await r.json(), { installed: "1.4.0", latest: "1.5.0", hasUpdate: true, source: "brew", canUpgrade: true, command: "brew upgrade mosh" });
	r = await api.request("/api/auth/lock", { method: "POST", cookie, body: {} }); assert.equal(r.status, 200); await r.arrayBuffer();
	r = await api.request("/api/mosh/upgrade", { method: "POST", cookie, body: {} });
	assert.equal(r.status, 401); assert.equal((await r.json()).locked, true);
	assert.equal(readFileSync(fake.calls, "utf8"), "version\n");
	r = await api.request("/api/auth/unlock", { method: "POST", cookie, body: { password: api.password } }); assert.equal(r.status, 200); await r.arrayBuffer();
	r = await api.request("/api/mosh/upgrade", { method: "POST", cookie, body: { command: "not allowed" } }); assert.equal(r.status, 400); await r.arrayBuffer();
	r = await api.request("/api/mosh/upgrade", { method: "POST", cookie, body: {} });
	assert.equal(r.status, 200); assert.equal((await r.json()).version, "1.5.0");
	assert.deepEqual(readFileSync(fake.calls, "utf8").trim().split("\n"), ["version", "upgrade mosh", "version"]);
});
