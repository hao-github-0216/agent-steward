import "./helpers/git-isolation.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "steward-http-compression-"));
Object.assign(process.env, { HOME, USERPROFILE: HOME, STEWARD_DATA_DIR: HOME, XDG_CONFIG_HOME: HOME, APPDATA: HOME });
after(() => rmSync(HOME, { recursive: true, force: true }));
const { DEFAULTS } = await import("../src/settings.ts");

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

/** 用 node:http 取原始位元組(fetch 會自動解壓,看不出伺服器實際送了什麼)。 */
function raw(port, path, headers) {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, path, headers: { connection: "close", ...headers } }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
		});
		req.on("error", reject);
		req.end();
	});
}

async function launch(t) {
	const data = join(HOME, "data");
	mkdirSync(data);
	const config = structuredClone(DEFAULTS);
	config.aiDetected = true;
	config.setupDone = true;
	config.server.tailnetBindReviewed = true;
	const password = "http-compression-test", salt = randomBytes(16);
	config.access.passwordHash = ["scrypt", salt.toString("hex"), scryptSync(password, salt, 32).toString("hex")].join("$");
	writeFileSync(join(data, "settings.json"), JSON.stringify(config));
	const herdr = join(HOME, process.platform === "win32" ? "herdr.cmd" : "herdr");
	writeFileSync(herdr, process.platform === "win32" ? "@echo off\r\necho {}\r\n" : "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o755 });
	const port = await freePort();
	const env = { ...process.env, STEWARD_DATA_DIR: data, STEWARD_HOSTS: "127.0.0.1", STEWARD_PORT: String(port),
		STEWARD_TERMINAL_PORT: String(await freePort()), STEWARD_DESKTOP: "1", STEWARD_APP_DIR: ROOT,
		HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(HOME, "no-herdr.sock") };
	delete env.STEWARD_DESKTOP_TOKEN;
	for (const key of Object.keys(env)) if (key.startsWith("HERDR_") && !["HERDR_BIN_PATH", "HERDR_SOCKET_PATH"].includes(key)) delete env[key];
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src/main.ts")], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", (d) => { output += d; });
	child.stderr.on("data", (d) => { output += d; });
	const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal })); });
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.stdin.end();
			try { await within(exited, 4500); } catch { child.kill("SIGKILL"); }
		}
		await within(exited, 2000);
	});
	const base = `http://127.0.0.1:${port}`;
	let ready = false;
	for (const until = Date.now() + 15000; Date.now() < until;) {
		if (child.exitCode !== null || child.signalCode !== null) throw new Error(output);
		try { if ((await fetch(base + "/api/health", { headers: { connection: "close" }, signal: AbortSignal.timeout(500) })).ok) { ready = true; break; } } catch {}
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	assert.ok(ready, output);
	const login = await fetch(base + "/api/auth/login", { method: "POST", headers: { connection: "close", "content-type": "application/json", origin: base }, body: JSON.stringify({ password }) });
	assert.equal(login.status, 200);
	const cookie = login.headers.get("set-cookie").split(";")[0];
	await login.arrayBuffer();
	return { port, cookie };
}

test("網頁與 /web 檔案壓縮並可用 ETag 快取", { timeout: 30000 }, async (t) => {
	const { port, cookie } = await launch(t);
	const codeJs = readFileSync(join(ROOT, "web", "code.js"));

	await t.test("/web/code.js 接受 gzip 時壓縮,內容解壓後與原檔相同", async () => {
		const r = await raw(port, "/web/code.js", { cookie, "accept-encoding": "gzip, deflate, br" });
		assert.equal(r.status, 200);
		assert.equal(r.headers["content-encoding"], "gzip");
		assert.equal(r.headers["vary"], "accept-encoding");
		assert.equal(r.headers["cache-control"], "private, no-cache");
		assert.match(r.headers.etag, /^W\/"/);
		assert.ok(r.body.length < codeJs.length / 2, `壓縮後 ${r.body.length} 應小於原檔 ${codeJs.length} 的一半`);
		assert.deepEqual(gunzipSync(r.body), codeJs);
	});

	await t.test("不接受 gzip 時送原文", async () => {
		const r = await raw(port, "/web/code.js", { cookie });
		assert.equal(r.status, 200);
		assert.equal(r.headers["content-encoding"], undefined);
		assert.deepEqual(r.body, codeJs);
	});

	await t.test("帶相同 ETag 再要一次回 304、不重傳內容", async () => {
		const first = await raw(port, "/web/code.js", { cookie, "accept-encoding": "gzip" });
		const again = await raw(port, "/web/code.js", { cookie, "accept-encoding": "gzip", "if-none-match": first.headers.etag });
		assert.equal(again.status, 304);
		assert.equal(again.body.length, 0);
		const stale = await raw(port, "/web/code.js", { cookie, "accept-encoding": "gzip", "if-none-match": 'W/"old"' });
		assert.equal(stale.status, 200);
	});

	await t.test("首頁也壓縮並帶 ETag", async () => {
		const r = await raw(port, "/", { cookie, "accept-encoding": "gzip" });
		assert.equal(r.status, 200);
		assert.equal(r.headers["content-encoding"], "gzip");
		assert.match(r.headers.etag, /^W\/"/);
		assert.match(gunzipSync(r.body).toString("utf8"), /<html/);
		const again = await raw(port, "/", { cookie, "accept-encoding": "gzip", "if-none-match": r.headers.etag });
		assert.equal(again.status, 304);
	});

	await t.test("API 回應維持 no-store,小回應不壓縮", async () => {
		const r = await raw(port, "/api/health", { cookie, "accept-encoding": "gzip" });
		assert.equal(r.status, 200);
		assert.equal(r.headers["cache-control"], "no-store");
		assert.equal(r.headers["content-encoding"], undefined);
		JSON.parse(r.body.toString("utf8"));
	});

	await t.test("大 JSON API 回應也壓縮,解壓後是完整 JSON", async () => {
		const r = await raw(port, "/api/settings", { cookie, "accept-encoding": "gzip" });
		assert.equal(r.status, 200);
		assert.equal(r.headers["cache-control"], "no-store");
		assert.equal(r.headers["content-encoding"], "gzip");
		assert.equal(typeof JSON.parse(gunzipSync(r.body).toString("utf8")), "object");
	});
});
