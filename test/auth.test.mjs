import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createHash, constants as cryptoConstants, generateKeyPairSync, randomBytes, scryptSync, sign as cryptoSign } from "node:crypto";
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
	t.after(async () => {
		try { await f.stop(); }
		finally { if (!t.passed) t.diagnostic(f.output); }
	});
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

// ---------- passkey 測試用的假 authenticator 與 HTTP 包裝(透過 localhost 網域,WebAuthn 不認 IP) ----------
const b64u = (b) => Buffer.from(b).toString("base64url");
const LOCAL_ORIGIN = (port) => `http://localhost:${port}`;
function cborHead(major, len) {
	if (len < 24) return Buffer.from([(major << 5) | len]);
	if (len < 0x100) return Buffer.from([(major << 5) | 24, len]);
	if (len < 0x10000) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(len, 1); return b; }
	const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(len, 1); return b;
}
const cborInt = (n) => (n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n));
const cborBytes = (b) => Buffer.concat([cborHead(2, b.length), b]);
const cborText = (s) => Buffer.concat([cborHead(3, Buffer.byteLength(s)), Buffer.from(s, "utf8")]);
const cborMap = (entries) => Buffer.concat([cborHead(5, entries.length), ...entries.flatMap(([k, v]) => [typeof k === "number" ? cborInt(k) : cborText(k), v])]);
function fakeAuthenticator(alg = -7) {
	const keys = alg === -7 ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = keys.publicKey.export({ format: "jwk" });
	const cose = alg === -7
		? cborMap([[1, cborInt(2)], [3, cborInt(-7)], [-1, cborInt(1)], [-2, cborBytes(Buffer.from(jwk.x, "base64url"))], [-3, cborBytes(Buffer.from(jwk.y, "base64url"))]])
		: cborMap([[1, cborInt(3)], [3, cborInt(-257)], [-1, cborBytes(Buffer.from(jwk.n, "base64url"))], [-2, cborBytes(Buffer.from(jwk.e, "base64url"))]]);
	return {
		alg,
		privateKey: keys.privateKey,
		credentialId: randomBytes(16),
		cose,
		counter: 0,
		registerAttestation(rpId, challenge, origin) {
			const sc = Buffer.alloc(4);
			sc.writeUInt32BE(this.counter, 0);
			const len = Buffer.alloc(2);
			len.writeUInt16BE(this.credentialId.length, 0);
			const ad = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([0x41 | 0x04 | 0x40]), sc, Buffer.alloc(16), len, this.credentialId, this.cose]);
			const att = cborMap([["fmt", cborText("none")], ["attStmt", cborMap([])], ["authData", cborBytes(ad)]]);
			const cd = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin }));
			return { clientDataJSON: cd.toString("base64url"), attestationObject: att.toString("base64url") };
		},
		assertion(rpId, challenge, origin, { counter, tamper = false } = {}) {
			const used = counter ?? ++this.counter;
			const sc = Buffer.alloc(4);
			sc.writeUInt32BE(used, 0);
			const ad = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([0x01 | 0x04]), sc]);
			const cd = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }));
			const signed = Buffer.concat([ad, createHash("sha256").update(cd).digest()]);
			const sig = cryptoSign("sha256", signed, this.alg === -7
				? { key: this.privateKey, dsaEncoding: "der" }
				: { key: this.privateKey, padding: cryptoConstants.RSA_PKCS1_PADDING });
			if (tamper) sig[sig.length - 1] ^= 0xff;
			return { id: b64u(this.credentialId), clientDataJSON: cd.toString("base64url"), authenticatorData: ad.toString("base64url"), signature: sig.toString("base64url") };
		},
	};
}
function waHttp(f, path, body, headers = {}, method) {
	return new Promise((resolve, reject) => {
		const req = httpRequest(f.base + path, {
			method: method ?? (body === undefined ? "GET" : "POST"),
			headers: { host: `localhost:${f.port}`, origin: LOCAL_ORIGIN(f.port), "content-type": "application/json", connection: "close", ...headers },
		}, (res) => {
			let data = "";
			res.on("data", (chunk) => { data += chunk; });
			res.on("end", () => {
				let json = null;
				try { json = JSON.parse(data); } catch { /* 非 JSON 回應 */ }
				resolve({ status: res.statusCode, json, headers: res.headers });
			});
		});
		req.setTimeout(5000, () => req.destroy(new Error("HTTP request timed out")));
		req.on("error", reject);
		req.end(body === undefined ? undefined : JSON.stringify(body ?? {}));
	});
}
async function registerPasskey(f, auth, name = "測試鑰匙") {
	const options = await waHttp(f, "/api/auth/webauthn/register/options", {}, { cookie: f.cookie });
	assert.equal(options.status, 200, JSON.stringify(options.json));
	assert.equal(options.json.rp.id, "localhost");
	assert.equal(options.json.authenticatorSelection.userVerification, "required");
	const att = auth.registerAttestation(options.json.rp.id, options.json.challenge, LOCAL_ORIGIN(f.port));
	return waHttp(f, "/api/auth/webauthn/register", { name, ...att }, { cookie: f.cookie });
}
async function passkeyLogin(f, auth, { cookie, tamper = false, counter } = {}) {
	const options = await waHttp(f, "/api/auth/webauthn/login/options", {}, cookie ? { cookie } : {});
	assert.equal(options.status, 200, JSON.stringify(options.json));
	const assertion = auth.assertion(options.json.rpId, options.json.challenge, LOCAL_ORIGIN(f.port), { tamper, counter });
	return waHttp(f, "/api/auth/webauthn/login", assertion, cookie ? { cookie } : {});
}

// ---------- 裝置金鑰(原生 App)測試用的假金鑰與 HTTP 包裝(直接以 IP 連線、不帶 Origin) ----------
const B64U_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function fakeDeviceKey() {
	const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const jwk = publicKey.export({ format: "jwk" });
	const raw = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
	const spki = publicKey.export({ type: "spki", format: "pem" }).toString();
	return {
		publicKey: raw.toString("base64url"),
		spki,
		assertion(id, challenge, { tamper = false, message, dsaEncoding = "der" } = {}) {
			const msg = Buffer.from(message ?? `steward-device-login\n${challenge}\n${id}`, "utf8");
			const sig = cryptoSign("sha256", msg, { key: privateKey, dsaEncoding });
			if (tamper) sig[sig.length - 1] ^= 0xff;
			return sig.toString("base64url");
		},
	};
}
async function registerDeviceKey(f, key, name = "測試 iPhone", headers = { cookie: f.cookie }) {
	const response = await f.post("/api/auth/device/register", { publicKey: key.publicKey, name }, headers);
	const text = await response.text();
	assert.equal(response.status, 200, text);
	return JSON.parse(text).id;
}
async function deviceChallenge(f, id, headers = {}) {
	const response = await f.post("/api/auth/device/challenge", { id }, headers);
	const text = await response.text();
	assert.equal(response.status, 200, text);
	const challenge = JSON.parse(text).challenge;
	assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
	return challenge;
}
async function deviceLoginWith(f, key, id, challenge, headers = {}, options = {}) {
	return f.post("/api/auth/device/login", { id, challenge, signature: key.assertion(id, challenge, options) }, headers);
}
async function deviceLogin(f, key, id, headers = {}, options = {}) {
	const challenge = await deviceChallenge(f, id, headers);
	return deviceLoginWith(f, key, id, challenge, headers, options);
}

test("原生 App 用 IP 且無 Origin:裝置金鑰註冊與解鎖", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	const key = fakeDeviceKey();
	assert.equal((await f.post("/api/auth/device/register", { publicKey: key.publicKey, name: "測試 iPhone" })).status, 401, "未登入不能註冊裝置金鑰");
	await f.login();
	assert.deepEqual((await (await f.browser("/api/auth/credentials")).json()).devices, [], "初始沒有裝置");
	const id = await registerDeviceKey(f, key);
	assert.match(id, /^[A-Za-z0-9_-]{22}$/, "裝置 id 是 22 字元 base64url");
	assert.equal(Buffer.from(id, "base64url").length, 16, "解碼後 16 bytes");
	assert.equal(await registerDeviceKey(f, key, "換個名字"), id, "相同公鑰回原 id");
	const list = await (await f.browser("/api/auth/credentials")).json();
	assert.deepEqual(list.credentials, []);
	assert.equal(list.devices.length, 1);
	const [dev] = list.devices;
	assert.deepEqual(Object.keys(dev).sort(), ["createdAt", "id", "lastUsedAt", "name"], "清單不公開公鑰");
	assert.equal(dev.name, "測試 iPhone", "重複註冊不改名稱");
	assert.ok(Number.isFinite(Date.parse(dev.createdAt)) && Number.isFinite(Date.parse(dev.lastUsedAt)), "時間欄位可解析");
	const disk = JSON.parse(readFileSync(join(f.data, "credentials.json"), "utf8"));
	assert.equal(disk.devices[0].publicKey, key.spki, "磁碟存的是 SPKI");
	if (process.platform !== "win32") assert.equal(statSync(join(f.data, "credentials.json")).mode & 0o777, 0o600);
	assert.equal((await f.browserPost("/api/auth/lock")).status, 200);
	await locked(await f.browser("/api/board"));
	await locked(await f.post("/api/auth/device/register", { publicKey: fakeDeviceKey().publicKey, name: "測試 iPhone" }, { cookie: f.cookie }));
	await locked(await f.browser("/api/auth/credentials"));
	await locked(await f.request(`/api/auth/credentials/${id}`, { method: "DELETE", headers: { origin: f.base, cookie: f.cookie } }));
	const before = Date.now();
	const unlock = await deviceLogin(f, key, id, { cookie: f.cookie });
	assert.equal(unlock.status, 200);
	assert.deepEqual(await unlock.json(), { ok: true });
	assert.equal(unlock.headers.get("set-cookie"), null, "解鎖既有 session 不應發新 cookie");
	const status = await (await f.browser("/api/auth/status")).json();
	assert.equal(status.how, "password");
	assert.equal(status.unlocked, true);
	assert.equal((await f.browser("/api/board")).status, 200);
	assert.equal((await f.browser(`/api/code/${f.projects.normal.id}/tree`)).status, 200);
	const after = (await (await f.browser("/api/auth/credentials")).json()).devices[0];
	assert.equal(after.createdAt, dev.createdAt, "createdAt 不變");
	assert.ok(Date.parse(after.lastUsedAt) >= before, "驗證後 lastUsedAt 更新");
	await f.restart();
	assert.equal((await f.browser("/api/board")).status, 200, "重啟後仍登入且已解鎖");
	assert.equal(JSON.parse(readFileSync(join(f.data, "credentials.json"), "utf8")).devices[0].publicKey, key.spki, "重啟後金鑰保留");
	assert.equal(await registerDeviceKey(f, key), id, "重啟後同鑰再註冊仍原 id");
});

test("裝置金鑰:無 cookie 驗證成功會發新 session", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	const key = fakeDeviceKey();
	await f.login();
	const oldCookie = f.cookie;
	const id = await registerDeviceKey(f, key);
	assert.equal((await f.browserPost("/api/auth/logout")).status, 200);
	const response = await deviceLogin(f, key, id);
	assert.equal(response.status, 200);
	const cookie = response.headers.get("set-cookie");
	assert.match(cookie ?? "", /^steward_session=[a-f0-9]{64}; Path=\//);
	assert.match(cookie ?? "", /HttpOnly/);
	assert.match(cookie ?? "", /SameSite=Lax/);
	assert.match(cookie ?? "", /Max-Age=2592000/);
	assert.notEqual(cookie.split(";")[0], oldCookie, "應發出與舊 cookie 不同的新 session");
	assert.equal((await f.request("/api/board", { headers: { cookie } })).status, 200);
	const status = await (await f.request("/api/auth/status", { headers: { cookie } })).json();
	assert.equal(status.how, "device");
	assert.equal(status.unlocked, true);
	assert.equal((await f.request("/api/board", { headers: { cookie: oldCookie } })).status, 401, "已登出的舊 cookie 無效");
	const sessions = await waHttp(f, "/api/auth/sessions", undefined, { cookie });
	assert.equal(sessions.status, 200);
	assert.equal(sessions.json.sessions.length, 1, "舊 session 已登出,只剩裝置這一條");
	assert.equal(sessions.json.sessions[0].how, "device");
	await f.restart();
	assert.equal((await f.request("/api/board", { headers: { cookie } })).status, 200, "重啟後新 cookie 仍可用");
});

test("裝置金鑰:原生 App 不帶 Origin 可用;跨站請求一律擋下,避免替別人登記金鑰", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	const key = fakeDeviceKey();
	await f.login();
	const native = { cookie: f.cookie };
	const id = await registerDeviceKey(f, key, "測試 iPhone", native);
	assert.equal((await deviceLogin(f, key, id, native)).status, 200, "不帶 Origin 的原生請求可以登記與登入");
	const cross = { cookie: f.cookie, origin: "https://evil.example" };
	assert.equal((await f.post("/api/auth/device/register", { publicKey: fakeDeviceKey().publicKey, name: "x" }, cross)).status, 403, "跨站 Origin 不能替已登入的人登記金鑰");
	assert.equal((await f.post("/api/auth/device/register", { publicKey: fakeDeviceKey().publicKey, name: "x" }, { cookie: f.cookie, "sec-fetch-site": "cross-site" })).status, 403, "標明跨站的請求也擋");
	assert.equal((await f.post("/api/auth/device/register", { publicKey: fakeDeviceKey().publicKey, name: "x" }, { origin: f.base })).status, 401, "沒 cookie 即使帶合法 Origin 仍要登入");
	assert.equal(await raw(f, "/api/auth/device/challenge", { host: "evil.example" }, { id }), 421, "一般 Host 允許清單仍適用");
});

test("裝置金鑰:註冊公鑰格式錯誤一律 400 且不寫檔", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const key = fakeDeviceKey();
	const plusEquals = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0xfb)]).toString("base64");
	assert.ok(plusEquals.includes("+") && plusEquals.includes("="), "確認樣例含 + 與 =");
	const last = key.publicKey.at(-1);
	const nonCanonical = key.publicKey.slice(0, -1) + B64U_ALPHABET[B64U_ALPHABET.indexOf(last) | 1];
	assert.notEqual(nonCanonical, key.publicKey, "padding bits 樣例要真的不同");
	const bad = [
		undefined, null, 12345, {}, "",
		plusEquals, // 標準 base64,含 + 與 =
		key.spki, // 完整公鑰檔內容不是 base64url
		key.publicKey + "=", // 有效值硬加 padding
		Buffer.concat([Buffer.from([0x04]), Buffer.alloc(63)]).toString("base64url"), // 64 bytes
		Buffer.concat([Buffer.from([0x04]), Buffer.alloc(65)]).toString("base64url"), // 66 bytes
		Buffer.concat([Buffer.from([0x02]), Buffer.alloc(64)]).toString("base64url"), // 前綴不是 04
		Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64)]).toString("base64url"), // x=y=0 不在曲線上
		nonCanonical, // 可解碼但重編碼不符的非正規 base64url
	];
	for (const publicKey of bad) {
		const response = await f.post("/api/auth/device/register", { publicKey, name: "壞格式" }, { cookie: f.cookie });
		assert.equal(response.status, 400, `應拒絕:${String(publicKey)?.slice(0, 20)}`);
	}
	assert.equal(existsSync(join(f.data, "credentials.json")), false, "格式錯誤不寫入任何裝置");
	assert.deepEqual((await (await f.browser("/api/auth/credentials")).json()).devices, []);
	const id = await registerDeviceKey(f, key);
	assert.deepEqual(JSON.parse(readFileSync(join(f.data, "credentials.json"), "utf8")).devices.map((d) => d.id), [id], "最後有效金鑰照常成功");
});

test("裝置金鑰:驗證失敗與密碼、passkey 共用來源失敗次數", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const key = fakeDeviceKey();
	const id = await registerDeviceKey(f, key);
	const auth = fakeAuthenticator();
	assert.equal((await registerPasskey(f, auth)).status, 200);
	const usedBefore = JSON.parse(readFileSync(join(f.data, "credentials.json"), "utf8")).devices[0].lastUsedAt;
	assert.equal((await f.browserPost("/api/auth/lock")).status, 200);
	for (const options of [{ tamper: true }, { message: "wrong-message" }, { dsaEncoding: "ieee-p1363" }]) {
		const challenge = await deviceChallenge(f, id);
		const response = await f.post("/api/auth/device/login", { id, challenge, signature: key.assertion(id, challenge, options) });
		assert.equal(response.status, 401, `應拒絕:${JSON.stringify(options)}`);
	}
	const lastChance = await deviceChallenge(f, id);
	assert.equal((await f.post("/api/auth/device/login", { id, challenge: lastChance, signature: "bad!" })).status, 401);
	assert.equal(JSON.parse(readFileSync(join(f.data, "auth-fails.json"), "utf8")).sources.local.n, 4, "四次裝置失敗都計入 local");
	assert.equal((await f.post("/api/auth/login", { password: "wrong" }, { origin: f.base })).status, 401, "密碼錯湊滿第五次");
	assert.equal(JSON.parse(readFileSync(join(f.data, "credentials.json"), "utf8")).devices[0].lastUsedAt, usedBefore, "失敗驗證不更新 lastUsedAt");
	assert.equal((await deviceLogin(f, key, id)).status, 403, "限流後連正確簽章都暫停");
	assert.equal((await f.post("/api/auth/login", { password: PASSWORD }, { origin: f.base })).status, 403, "正確密碼也暫停");
	assert.equal((await passkeyLogin(f, auth)).status, 403, "passkey 共用同一份額度");
	assert.equal(JSON.parse(readFileSync(join(f.data, "auth-fails.json"), "utf8")).recent.length, 5, "被限流的請求不累加失敗");
	await locked(await f.browser("/api/board"));
});

test("裝置金鑰:challenge 一次使用,且不能借用 passkey 的 challenge", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const key = fakeDeviceKey();
	const id = await registerDeviceKey(f, key);
	const challenge = await deviceChallenge(f, id, { cookie: f.cookie });
	const signature = key.assertion(id, challenge);
	assert.equal((await f.post("/api/auth/device/login", { id, challenge, signature }, { cookie: f.cookie })).status, 200);
	assert.equal((await f.browserPost("/api/auth/lock")).status, 200);
	assert.equal((await f.post("/api/auth/device/login", { id, challenge, signature }, { cookie: f.cookie })).status, 401, "用過的 challenge 不能重播");
	await locked(await f.browser("/api/board"), "重播失敗不應順帶解鎖");
	const spent = await deviceChallenge(f, id, { cookie: f.cookie });
	assert.equal((await deviceLoginWith(f, key, id, spent, { cookie: f.cookie }, { tamper: true })).status, 401);
	assert.equal((await deviceLoginWith(f, key, id, spent, { cookie: f.cookie })).status, 401, "challenge 被消耗後,正確簽章也拒絕");
	const options = await waHttp(f, "/api/auth/webauthn/login/options", {}, { cookie: f.cookie });
	assert.equal(options.status, 200);
	assert.equal((await f.post("/api/auth/device/login", { id, challenge: options.json.challenge, signature: key.assertion(id, options.json.challenge) })).status, 401, "裝置登入不收 passkey 類型的 challenge");
	const fresh = await deviceChallenge(f, id, { cookie: f.cookie });
	const ok = await f.post("/api/auth/device/login", { id, challenge: fresh, signature: key.assertion(id, fresh) }, { cookie: f.cookie });
	assert.equal(ok.status, 200, JSON.stringify(await ok.json()));
	assert.equal((await f.browser("/api/board")).status, 200);
});

test("裝置金鑰:challenge 綁定發出時的 session", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const key = fakeDeviceKey();
	const id = await registerDeviceKey(f, key);
	const cookieA = f.cookie;
	const cookieB = await f.login();
	const lockWith = async (cookie) => assert.equal((await f.request("/api/auth/lock", { method: "POST", headers: { origin: f.base, cookie } })).status, 200);
	await lockWith(cookieA);
	await lockWith(cookieB);
	const anonChallenge = await deviceChallenge(f, id);
	assert.equal((await deviceLoginWith(f, key, id, anonChallenge, { cookie: cookieA })).status, 401, "匿名發出的 challenge 不能拿 A 的 cookie 過關");
	const challengeA = await deviceChallenge(f, id, { cookie: cookieA });
	assert.equal((await deviceLoginWith(f, key, id, challengeA, { cookie: cookieB })).status, 401, "A 的 challenge B 不能用");
	const challengeA2 = await deviceChallenge(f, id, { cookie: cookieA });
	assert.equal((await deviceLoginWith(f, key, id, challengeA2)).status, 401, "A 的 challenge 不帶 cookie 不認");
	await locked(await f.request("/api/board", { headers: { cookie: cookieA } }));
	await locked(await f.request("/api/board", { headers: { cookie: cookieB } }));
	assert.equal((await deviceLogin(f, key, id, { cookie: cookieA })).status, 200, "A 自己的 challenge A 能驗證");
	await locked(await f.request("/api/board", { headers: { cookie: cookieB } }), "解鎖 A 不影響 B");
	const fresh = await deviceChallenge(f, id);
	const response = await deviceLoginWith(f, key, id, fresh);
	assert.equal(response.status, 200, "匿名 challenge 不帶 cookie 驗證成功,發新 session");
	assert.match(response.headers.get("set-cookie") ?? "", /^steward_session=[a-f0-9]{64};/);
});

test("裝置金鑰:未知 id、刪除與重啟", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const key = fakeDeviceKey();
	const id = await registerDeviceKey(f, key);
	for (const missing of ["missing", undefined, null, 42]) {
		assert.equal((await f.post("/api/auth/device/challenge", { id: missing })).status, 404, `id ${String(missing)} 要 404`);
	}
	assert.equal(existsSync(join(f.data, "auth-fails.json")), false, "不存在的 id 不記錄失敗次數");
	const challenge = await deviceChallenge(f, id, { cookie: f.cookie });
	assert.equal((await f.post("/api/auth/device/login", { id: "missing", challenge, signature: key.assertion("missing", challenge) }, { cookie: f.cookie })).status, 401, "簽章對象 id 不存在要拒絕");
	assert.equal(JSON.parse(readFileSync(join(f.data, "auth-fails.json"), "utf8")).sources.local.n, 1, "這次計入失敗");
	const pending = await deviceChallenge(f, id, { cookie: f.cookie });
	assert.equal((await f.request(`/api/auth/credentials/${id}`, { method: "DELETE", headers: { origin: f.base } })).status, 401, "沒登入不能刪");
	assert.equal((await f.request(`/api/auth/credentials/${id}`, { method: "DELETE", headers: { origin: f.base, cookie: f.cookie } })).status, 200);
	assert.deepEqual((await (await f.browser("/api/auth/credentials")).json()).devices, []);
	assert.equal((await f.post("/api/auth/device/login", { id, challenge: pending, signature: key.assertion(id, pending) }, { cookie: f.cookie })).status, 401, "刪除後待用的 challenge 也要拒絕");
	assert.equal((await f.post("/api/auth/device/challenge", { id })).status, 404, "已刪的 id 拿不到新 challenge");
	assert.equal((await f.request(`/api/auth/credentials/${id}`, { method: "DELETE", headers: { origin: f.base, cookie: f.cookie } })).status, 404, "第二次刪除要 404");
	assert.deepEqual(JSON.parse(readFileSync(join(f.data, "credentials.json"), "utf8")).devices, [], "磁碟上也已移除");
	await f.restart();
	assert.equal((await f.post("/api/auth/device/challenge", { id })).status, 404, "重啟後刪掉的金鑰不會回來");
	assert.equal((await f.post("/api/auth/device/login", { id, challenge: pending, signature: key.assertion(id, pending) }, { cookie: f.cookie })).status, 401);
});

test("裝置金鑰與 passkey 同檔共存,載入時略過壞紀錄", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const key = fakeDeviceKey();
	const goodId = await registerDeviceKey(f, key);
	const auth = fakeAuthenticator();
	assert.equal((await registerPasskey(f, auth)).status, 200);
	const credFile = join(f.data, "credentials.json");
	const disk1 = JSON.parse(readFileSync(credFile, "utf8"));
	assert.deepEqual(disk1.devices.map((d) => d.id), [goodId], "註冊 passkey 不得清空裝置");
	assert.equal(disk1.devices[0].publicKey, key.spki);
	const goodDevice = disk1.devices[0];
	const userId = disk1.userId;
	assert.ok(typeof userId === "string" && userId.length > 0, "註冊 passkey 應記下 userId");
	await f.stop();
	const tampered = { ...disk1, devices: [...disk1.devices, null, {}, { ...goodDevice, id: "bad id" }, { ...goodDevice, publicKey: 42 }, { ...goodDevice, name: null }, { ...goodDevice, createdAt: false }, { ...goodDevice, lastUsedAt: [] }] };
	writeFileSync(credFile, JSON.stringify(tampered));
	await f.start();
	const list = await waHttp(f, "/api/auth/credentials", undefined, { cookie: f.cookie });
	assert.equal(list.status, 200);
	assert.deepEqual(list.json.devices.map((d) => d.id), [goodId], "壞的裝置紀錄被略過");
	assert.deepEqual(list.json.credentials.map((c) => c.id), [b64u(auth.credentialId)], "原 passkey 仍在");
	assert.equal(await registerDeviceKey(f, key), goodId, "同鑰再註冊仍同 id");
	const login = await passkeyLogin(f, auth, { cookie: f.cookie });
	assert.equal(login.status, 200, JSON.stringify(login.json));
	const disk2 = JSON.parse(readFileSync(credFile, "utf8"));
	assert.deepEqual(disk2.devices, [goodDevice], "passkey 寫檔後裝置只剩好紀錄");
	assert.equal(disk2.userId, userId, "passkey 寫檔不清 userId");
	assert.equal((await waHttp(f, `/api/auth/credentials/${list.json.credentials[0].id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
	assert.deepEqual(JSON.parse(readFileSync(credFile, "utf8")).devices.map((d) => d.id), [goodId], "刪 passkey 不影響裝置");
	assert.equal((await deviceLogin(f, key, goodId, { cookie: f.cookie })).status, 200, "原 cookie 仍可裝置驗證");
	const after = await waHttp(f, "/api/auth/credentials", undefined, { cookie: f.cookie });
	assert.deepEqual(after.json.credentials, []);
	assert.deepEqual(after.json.devices.map((d) => d.id), [goodId]);
	assert.equal(JSON.parse(readFileSync(credFile, "utf8")).userId, userId, "userId 全程保留");
});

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

test("requireLocalToken 舊設定不再放行無權杖的本機整合", { timeout: 20000 }, async (t) => {
	const f = await launch(t, { requireLocalToken: false });
	for (let n = 0; n < 2; n++) assert.equal((await f.post("/api/ask", askPrivate(f), { origin: f.base })).status, 401);
	for (let n = 0; n < 2; n++) assert.equal((await f.request("/api/projects")).status, 401);
	assert.equal((await f.post("/api/ask", askPrivate(f))).status, 401);
	assert.equal((await f.post("/api/ask", askPrivate(f), { "sec-fetch-site": "cross-site" })).status, 403);
	assert.equal(f.output.split("/api/ask: 本機請求沒帶權杖").length - 1, 0);
	assert.equal(f.output.split("/api/projects: 本機請求沒帶權杖").length - 1, 0);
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
	const LOCK_MS = 60000;
	const f = await launch(t, { env: { STEWARD_LOCK_MS: "60000" } });
	const file = join(f.data, "auth-fails.json");
	const failFive = async () => {
		for (let n = 0; n < 5; n++) assert.equal((await f.post("/api/auth/login", { password: "wrong" }, { origin: f.base })).status, 401);
		assert.equal((await f.post("/api/auth/login", { password: PASSWORD }, { origin: f.base })).status, 403);
		return JSON.parse(readFileSync(file, "utf8")).sources.local;
	};
	const first = await failFive();
	assert.equal(first.until - first.lastFailureAt, LOCK_MS);
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
	await f.restart();
	assert.equal((await f.post("/api/auth/login", { password: PASSWORD }, { origin: f.base })).status, 403);
	await f.stop();
	const expired = JSON.parse(readFileSync(file, "utf8"));
	expired.sources.local.until = Date.now() - 1;
	writeFileSync(file, JSON.stringify(expired));
	await f.start();
	const second = await failFive();
	assert.equal(second.until - second.lastFailureAt, 2 * LOCK_MS);
	await f.stop();
	const state = JSON.parse(readFileSync(file, "utf8"));
	state.sources.local.lastFailureAt = Date.now() - 25 * 3600_000;
	writeFileSync(file, JSON.stringify(state));
	await f.start();
	const reset = await failFive();
	assert.equal(reset.until - reset.lastFailureAt, LOCK_MS);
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
	const socketDir = mkdtempSync(join(tmpdir(), "au-"));
	const socketPath = join(socketDir, "ttyd.sock");
	const authHeader = process.platform === "win32" ? `X-Steward-${randomBytes(16).toString("hex")}` : "X-Steward-User";
	await new Promise((resolve, reject) => { upstream.once("error", reject); if (process.platform === "win32") upstream.listen(Number(f.env.STEWARD_TERMINAL_PORT), "127.0.0.1", resolve); else upstream.listen(socketPath, resolve); });
	mkdirSync(join(f.data, "run"), { recursive: true, mode: 0o700 });
	writeFileSync(join(f.data, "run", "ttyd.json"), JSON.stringify(process.platform === "win32" ? { port: Number(f.env.STEWARD_TERMINAL_PORT), header: authHeader } : { socket: socketPath }), { mode: 0o600 });
	t.after(() => new Promise((resolve) => upstream.close(() => { rmSync(socketDir, { recursive: true, force: true }); resolve(); })));
	await f.login();
	const response = await f.browser("/terminal/", { headers: { "x-steward-user": "forged", "x-steward-local": f.token, authorization: "forged" } });
	assert.equal(response.status, 200);
	assert.equal(await response.text(), "terminal fixture");
	assert.equal(forwarded[authHeader.toLowerCase()], "steward");
	assert.equal(forwarded["x-steward-local"], undefined);
	assert.equal(forwarded.authorization, undefined);
	assert.equal(await upgrade(f, { cookie: f.cookie, origin: f.base, "x-steward-user": "forged", "x-steward-local": f.token }), 101);
	assert.equal(wsHeaders[authHeader.toLowerCase()], "steward");
	assert.equal(wsHeaders["x-steward-local"], undefined);
	writeFileSync(join(f.projects.normal.root, "example.docx"), "Office fixture");
	const linkResponse = await f.browserPost(`/api/code/${f.projects.normal.id}/office/link`, { path: "example.docx" });
	assert.equal(linkResponse.status, 200);
	const { token } = await linkResponse.json();
	await f.browserPost("/api/auth/lock");
	assert.equal(await raw(f, `/dav/${token}/example.docx`, { host: "office.example" }), 200);
	const write = await f.request(`/dav/${token}/example.docx`, { method: "PUT", body: "updated Office fixture" });
	assert.equal(write.status, 204, await write.text());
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

// ---------- passkey(WebAuthn)端點 ----------
test("passkey:註冊後清單與刪除;鎖定時要重新解鎖才能用 passkey 解鎖既有 session", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const auth = fakeAuthenticator(-7);
	assert.equal((await registerPasskey(f, auth)).status, 200);
	assert.equal((await registerPasskey(f, auth)).status, 400, "同一組 credential 重複註冊要拒絕");
	const status = await waHttp(f, "/api/auth/status", undefined, { cookie: f.cookie });
	assert.equal(status.json.hasPasskey, true);
	assert.equal(status.json.webauthn, true);
	const options = await waHttp(f, "/api/auth/webauthn/register/options", {}, { cookie: f.cookie });
	assert.deepEqual(options.json.excludeCredentials.map((c) => c.id), [b64u(auth.credentialId)]);
	assert.equal((await f.browserPost("/api/auth/lock")).status, 200);
	await locked(await f.browser("/api/board"));
	const denied = await waHttp(f, "/api/auth/webauthn/register/options", {}, { cookie: f.cookie });
	assert.equal(denied.status, 401);
	assert.equal(denied.json.locked, true);
	assert.equal((await waHttp(f, "/api/auth/credentials", undefined, { cookie: f.cookie })).status, 401);
	const login = await passkeyLogin(f, auth, { cookie: f.cookie });
	assert.equal(login.status, 200, JSON.stringify(login.json));
	assert.equal(login.headers["set-cookie"], undefined, "解鎖既有 session 不應發新 cookie");
	assert.equal((await f.browser("/api/board")).status, 200);
	const list = await waHttp(f, "/api/auth/credentials", undefined, { cookie: f.cookie });
	assert.equal(list.status, 200);
	assert.equal(list.json.credentials.length, 1);
	const [cred] = list.json.credentials;
	assert.equal(cred.name, "測試鑰匙");
	assert.equal(cred.rpId, "localhost");
	assert.equal(cred.alg, -7);
	assert.equal(cred.id, b64u(auth.credentialId));
	assert.ok(cred.createdAt && cred.lastUsedAt);
	assert.equal((await waHttp(f, "/api/auth/credentials/whatever", undefined, { cookie: f.cookie }, "DELETE")).status, 404);
	assert.equal((await waHttp(f, `/api/auth/credentials/${cred.id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
	assert.equal((await waHttp(f, "/api/auth/credentials", undefined, { cookie: f.cookie })).json.credentials.length, 0);
	if (process.platform !== "win32") assert.equal(statSync(join(f.data, "credentials.json")).mode & 0o777, 0o600);
	const stored = JSON.parse(readFileSync(join(f.data, "credentials.json"), "utf8"));
	assert.deepEqual(stored.devices, []);
	assert.match(stored.userId, /^[A-Za-z0-9_-]+$/);
});

test("passkey:沒登入時驗證成功會發新 session(立即解鎖);RSA 金鑰也可", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const auth = fakeAuthenticator(-257);
	assert.equal((await registerPasskey(f, auth)).status, 200);
	await f.browserPost("/api/auth/logout");
	const login = await passkeyLogin(f, auth);
	assert.equal(login.status, 200, JSON.stringify(login.json));
	const cookie = login.headers["set-cookie"]?.[0];
	assert.match(cookie ?? "", /^steward_session=[a-f0-9]{64};/);
	assert.equal((await f.request("/api/board", { headers: { cookie } })).status, 200);
	const status = await waHttp(f, "/api/auth/status", undefined, { cookie });
	assert.equal(status.json.authed, true);
	assert.equal(status.json.how, "passkey");
	assert.equal(status.json.unlocked, true);
	// 沒帶任何 cookie 時,登入選項照給
	const options = await waHttp(f, "/api/auth/webauthn/login/options", {});
	assert.equal(options.json.allowCredentials.length, 1);
});

test("passkey:簽章被改、憑證不存在都拒絕,並計入來源失敗次數(與密碼共用)", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { env: { STEWARD_LOCK_MS: "60000" } });
	await f.login();
	const auth = fakeAuthenticator();
	assert.equal((await registerPasskey(f, auth)).status, 200);
	const badId = await waHttp(f, "/api/auth/webauthn/login/options", {}, { cookie: f.cookie });
	const forged = auth.assertion(badId.json.rpId, badId.json.challenge, LOCAL_ORIGIN(f.port));
	forged.id = b64u(randomBytes(16));
	assert.equal((await waHttp(f, "/api/auth/webauthn/login", forged, { cookie: f.cookie })).status, 401);
	await f.browserPost("/api/auth/logout");
	for (let n = 0; n < 4; n++) { const r = await passkeyLogin(f, auth, { tamper: true }); assert.equal(r.status, 401, JSON.stringify(r.json)); }
	assert.equal((await passkeyLogin(f, auth, { tamper: true })).status, 403, "第五次失敗後連 passkey 也暫停");
	assert.equal((await f.post("/api/auth/login", { password: PASSWORD }, { origin: f.base })).status, 403, "passkey 失敗吃掉了密碼的額度");
});

test("passkey:用 IP 位址打開時 WebAuthn 停用,options 回 400", { timeout: 20000 }, async (t) => {
	const f = await launch(t);
	await f.login();
	const loginOptions = await f.post("/api/auth/webauthn/login/options", {}, { origin: f.base, cookie: f.cookie });
	assert.equal(loginOptions.status, 400);
	assert.match((await loginOptions.json()).error, /不能用 Touch ID/);
	assert.equal((await f.post("/api/auth/webauthn/register/options", {}, { origin: f.base, cookie: f.cookie })).status, 400);
	const status = await (await f.browser("/api/auth/status")).json();
	assert.equal(status.webauthn, false);
	assert.equal(status.hasPasskey, false);
});

test("沒設定密碼時 status 不提供設定碼,只提示純本機需要身分證明", { timeout: 25000 }, async (t) => {
	const f = await launch(t, { password: false });
	const status = await (await f.request("/api/auth/status")).json();
	assert.equal(status.hasPassword, false);
	assert.equal(Object.hasOwn(status, "setupCode"), false);
	assert.equal(status.needsLocalProof, true);
	const forwarded = await (await f.request("/api/auth/status", { headers: { "x-forwarded-for": "100.64.1.2" } })).json();
	assert.equal(forwarded.setupCode, undefined);
	const tailscale = await (await f.request("/api/auth/status", { headers: { "tailscale-user-login": "test@example.invalid" } })).json();
	assert.equal(tailscale.setupCode, undefined);
	const g = await launch(t);
	assert.equal((await (await g.request("/api/auth/status")).json()).setupCode, undefined);
});

test("session 清單、逐一登出與登出其他裝置(需已登入且已解鎖)", { timeout: 25000 }, async (t) => {
	const f = await launch(t);
	await f.login({ "user-agent": "browser-a" });
	const cookieA = f.cookie;
	const cookieB = await f.login({ "user-agent": "browser-b" });
	const listA = await waHttp(f, "/api/auth/sessions", undefined, { cookie: cookieA });
	assert.equal(listA.status, 200);
	assert.equal(listA.json.sessions.length, 2);
	const a = listA.json.sessions.find((s) => s.current);
	const b = listA.json.sessions.find((s) => !s.current);
	assert.equal(a.ua, "browser-a");
	assert.match(a.id, /^[a-f0-9]{16}$/);
	assert.equal(a.how, "password");
	assert.ok(a.createdAt && a.lastUsedAt);
	assert.equal(b.ua, "browser-b");
	assert.equal((await waHttp(f, "/api/auth/sessions", undefined, {})).status, 401, "沒登入不能列清單");
	assert.equal((await f.request("/api/auth/lock", { method: "POST", headers: { origin: f.base, cookie: cookieA } })).status, 200);
	assert.equal((await waHttp(f, "/api/auth/sessions", undefined, { cookie: cookieA })).status, 401, "鎖定時不能列清單");
	assert.equal((await waHttp(f, `/api/auth/sessions/${b.id}`, undefined, { cookie: cookieA }, "DELETE")).status, 401, "鎖定時不能登出別人");
	assert.equal((await f.request("/api/auth/unlock", { method: "POST", headers: { origin: f.base, cookie: cookieA, "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) })).status, 200);
	assert.equal((await waHttp(f, `/api/auth/sessions/${b.id}`, undefined, { cookie: cookieA }, "DELETE")).status, 200);
	assert.equal((await waHttp(f, `/api/auth/sessions/${b.id}`, undefined, { cookie: cookieA }, "DELETE")).status, 404);
	assert.equal((await f.request("/api/board", { headers: { cookie: cookieB } })).status, 401);
	const cookieC = await f.login({ "user-agent": "browser-c" });
	const others = await waHttp(f, "/api/auth/sessions/revoke-others", {}, { cookie: cookieC });
	assert.equal(others.status, 200);
	assert.equal(others.json.revoked, 1);
	assert.equal((await f.request("/api/board", { headers: { cookie: cookieA } })).status, 401);
	const after = await waHttp(f, "/api/auth/sessions", undefined, { cookie: cookieC });
	assert.equal(after.json.sessions.length, 1);
	assert.equal(after.json.sessions[0].current, true);
});
