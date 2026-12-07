// WebAuthn 驗證層的單元測試:CBOR 解碼、COSE 轉換,以及用 node:crypto 演的假 authenticator 走完註冊→登入。
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, constants, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const HOME = mkdtempSync(join(tmpdir(), "steward-webauthn-"));
Object.assign(process.env, { HOME, USERPROFILE: HOME, STEWARD_DATA_DIR: HOME, XDG_CONFIG_HOME: HOME, APPDATA: HOME });
const WEBAUTHN_URL = new URL("../src/webauthn.ts", import.meta.url).href;
const { decodeCbor, coseToKey, parseAuthData, newChallenge, takeChallenge, verifyRegistration, verifyLogin, listCredentials, addCredential, removeCredential, hasCredentialFor, userId } = await import(WEBAUTHN_URL);
const CRED_FILE = join(HOME, "credentials.json");
const ORIGIN = "http://localhost:8791";
const RP_ID = "localhost";
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const exec = promisify(execFile);
after(() => rmSync(HOME, { recursive: true, force: true }));

// ---------- CBOR 編碼(只造測試需要的子集) ----------
function head(major, len) {
	if (len < 24) return Buffer.from([(major << 5) | len]);
	if (len < 0x100) return Buffer.from([(major << 5) | 24, len]);
	if (len < 0x10000) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(len, 1); return b; }
	if (len < 0x100000000) { const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(len, 1); return b; }
	const b = Buffer.alloc(9); b[0] = (major << 5) | 27; b.writeBigUInt64BE(BigInt(len), 1); return b;
}
const cborUint = (n) => head(0, n);
const cborNeg = (n) => head(1, -1 - n); // n 是負數本體
const cborInt = (n) => (n >= 0 ? cborUint(n) : cborNeg(n));
const cborBytes = (b) => Buffer.concat([head(2, b.length), b]);
const cborText = (s) => Buffer.concat([head(3, Buffer.byteLength(s)), Buffer.from(s, "utf8")]);
const cborKey = (k) => (typeof k === "number" ? cborInt(k) : cborText(k));
const cborMap = (entries) => Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cborKey(k), v])]);

// ---------- 假 authenticator ----------
function coseFor(alg) {
	if (alg === -7) {
		const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" });
		return cborMap([[1, cborUint(2)], [3, cborInt(-7)], [-1, cborUint(1)], [-2, cborBytes(Buffer.from(jwk.x, "base64url"))], [-3, cborBytes(Buffer.from(jwk.y, "base64url"))]]);
	}
	const jwk = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" });
	return cborMap([[1, cborUint(3)], [3, cborInt(-257)], [-1, cborBytes(Buffer.from(jwk.n, "base64url"))], [-2, cborBytes(Buffer.from(jwk.e, "base64url"))]]);
}
function makeAuthenticator(alg = -7) {
	const keys = alg === -7
		? generateKeyPairSync("ec", { namedCurve: "prime256v1" })
		: generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = keys.publicKey.export({ format: "jwk" });
	const cose = alg === -7
		? cborMap([[1, cborUint(2)], [3, cborInt(-7)], [-1, cborUint(1)], [-2, cborBytes(Buffer.from(jwk.x, "base64url"))], [-3, cborBytes(Buffer.from(jwk.y, "base64url"))]])
		: cborMap([[1, cborUint(3)], [3, cborInt(-257)], [-1, cborBytes(Buffer.from(jwk.n, "base64url"))], [-2, cborBytes(Buffer.from(jwk.e, "base64url"))]]);
	return {
		alg,
		privateKey: keys.privateKey,
		credentialId: randomBytes(16),
		cose,
		counter: 0,
		authData({ flags = 0x05, withCose = false, rpId = RP_ID, counter } = {}) {
			const sc = Buffer.alloc(4);
			sc.writeUInt32BE(counter ?? this.counter, 0);
			const parts = [createHash("sha256").update(rpId).digest(), Buffer.from([flags]), sc];
			if (withCose) {
				const len = Buffer.alloc(2);
				len.writeUInt16BE(this.credentialId.length, 0);
				parts.push(Buffer.alloc(16), len, this.credentialId, this.cose);
			}
			return Buffer.concat(parts);
		},
		attestationObject(fmt = "none", { flags = 0x45, rpId = RP_ID, cose = this.cose } = {}) {
			const sc = Buffer.alloc(4);
			sc.writeUInt32BE(this.counter, 0);
			const len = Buffer.alloc(2);
			len.writeUInt16BE(this.credentialId.length, 0);
			const ad = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([flags]), sc, Buffer.alloc(16), len, this.credentialId, cose]);
			return b64u(cborMap([["fmt", cborText(fmt)], ["attStmt", cborMap([])], ["authData", cborBytes(ad)]]));
		},
		sign(authDataBuf, clientDataBuf) {
			const signed = Buffer.concat([authDataBuf, createHash("sha256").update(clientDataBuf).digest()]);
			return cryptoSign("sha256", signed, alg === -7
				? { key: this.privateKey, dsaEncoding: "der" }
				: { key: this.privateKey, padding: constants.RSA_PKCS1_PADDING });
		},
	};
}

/** 用假 authenticator 產生一組完整的登入參數;counter 預設遞增 1。 */
function loginAssertion(auth, challenge, { counter, flags = 0x05, origin = ORIGIN, rpId = RP_ID, tamperSignature = false, type = "webauthn.get", id } = {}) {
	const used = counter ?? ++auth.counter;
	const authDataBuf = auth.authData({ flags, rpId, counter: used });
	const clientDataBuf = Buffer.from(JSON.stringify({ type, challenge, origin }));
	const signature = auth.sign(authDataBuf, clientDataBuf);
	const last = signature[signature.length - 1] ^ 0xff;
	return {
		id: id ?? b64u(auth.credentialId),
		clientDataJSON: clientDataBuf.toString("base64url"),
		authenticatorData: authDataBuf.toString("base64url"),
		signature: (tamperSignature ? Buffer.concat([signature.subarray(0, signature.length - 1), Buffer.from([last])]) : signature).toString("base64url"),
	};
}

function register(auth, { origin = ORIGIN, rpId = RP_ID, flags = 0x45, fmt = "none", cose = auth.cose } = {}) {
	const challenge = newChallenge("register");
	const clientDataBuf = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin }));
	return verifyRegistration({ clientDataJSON: clientDataBuf.toString("base64url"), attestationObject: auth.attestationObject(fmt, { flags, rpId, cose }) }, { origin: ORIGIN, rpId: RP_ID, challengeKind: "register" });
}
function expected(overrides = {}) {
	return { origin: ORIGIN, rpId: RP_ID, challengeKind: "login", ...overrides };
}

// ---------- CBOR ----------
test("CBOR:整數與各種長度編碼", () => {
	const cases = [[0x00, 0], [0x17, 23], [0x18, 24, 0x18], [0x18, 255, 0xff], [0x19, 65535, 0xff, 0xff], [0x1a, 4294967295, 0xff, 0xff, 0xff, 0xff]];
	for (const [first, want, ...rest] of cases) {
		const out = decodeCbor(Buffer.from([first, ...rest]));
		assert.equal(out.value, want);
		assert.equal(out.offset, 1 + rest.length);
	}
	assert.equal(decodeCbor(Buffer.from([0x20])).value, -1);
	assert.equal(decodeCbor(Buffer.from([0x38, 0x63])).value, -100);
	assert.equal(decodeCbor(Buffer.concat([Buffer.from([0x1b]), Buffer.from("0000000100000000", "hex")])).value, 4294967296);
	assert.throws(() => decodeCbor(Buffer.concat([Buffer.from([0x1b]), Buffer.from("ffffffffffffffff", "hex")])), /CBOR/);
});
test("CBOR:字串、位元組、陣列、映射、true/false/null", () => {
	assert.deepEqual(decodeCbor(cborBytes(Buffer.from([1, 2, 3]))).value, Buffer.from([1, 2, 3]));
	assert.equal(decodeCbor(cborText("hi")).value, "hi");
	assert.equal(decodeCbor(cborText("管")).value, "管");
	const arr = decodeCbor(Buffer.concat([Buffer.from([0x82]), cborUint(1), Buffer.from([0x82]), cborUint(2), cborUint(3)]));
	assert.deepEqual(arr.value, [1, [2, 3]]);
	const map = decodeCbor(cborMap([["fmt", cborText("none")], [1, cborUint(2)], [-2, cborBytes(Buffer.from([9]))]])).value;
	assert.ok(map instanceof Map);
	assert.equal(map.get("fmt"), "none");
	assert.equal(map.get(1), 2);
	assert.deepEqual(map.get(-2), Buffer.from([9]));
	assert.equal(decodeCbor(Buffer.from([0xf4])).value, false);
	assert.equal(decodeCbor(Buffer.from([0xf5])).value, true);
	assert.equal(decodeCbor(Buffer.from([0xf6])).value, null);
});
test("CBOR:不支援的型別與截斷資料都丟錯", () => {
	for (const buf of [
		Buffer.from([0x9f]), Buffer.from([0xbf]), Buffer.from([0x7f]), Buffer.from([0x5f]), // 不定長
		Buffer.from([0xf9, 0, 0]), // major 7 浮點數
		Buffer.from([0xf7]), // major 7 undefined
		Buffer.from([0xc0, 0x00]), // major 6 tag
		Buffer.from([0x42, 0x01]), // 宣告 2 bytes 只有 1 byte
		Buffer.from([0x82, 0x01]), // 陣列第二項不見了
		Buffer.from([0xa1, 0x01]), // 映射缺值
		Buffer.from([]),
	]) assert.throws(() => decodeCbor(buf), /CBOR/, `應該丟錯: ${buf.toString("hex")}`);
});
test("CBOR:串接的資料可以從 offset 接著解", () => {
	const buf = Buffer.concat([cborUint(7), cborText("next")]);
	const a = decodeCbor(buf, 0);
	assert.equal(a.value, 7);
	const b = decodeCbor(buf, a.offset);
	assert.equal(b.value, "next");
	assert.equal(b.offset, buf.length);
});

// ---------- COSE 與 authenticatorData ----------
test("COSE:P-256 與 RSA 轉成 SPKI PEM,其他演算法丟錯", () => {
	const ec = coseToKey(decodeCbor(coseFor(-7)).value);
	assert.equal(ec.alg, -7);
	assert.match(ec.publicKey, /BEGIN PUBLIC KEY/);
	assert.equal(coseToKey(decodeCbor(coseFor(-257)).value).alg, -257);
	for (const entries of [
		[[1, cborUint(2)], [3, cborInt(-258)], [-1, cborUint(1)], [-2, cborBytes(Buffer.alloc(32))], [-3, cborBytes(Buffer.alloc(32))]], // EdDSA
		[[1, cborUint(1)], [3, cborInt(-7)], [-1, cborUint(1)], [-2, cborBytes(Buffer.alloc(32))], [-3, cborBytes(Buffer.alloc(32))]], // kty 不對
		[[1, cborUint(2)], [3, cborInt(-7)], [-1, cborUint(3)], [-2, cborBytes(Buffer.alloc(32))], [-3, cborBytes(Buffer.alloc(32))]], // 曲線不對
		[[1, cborUint(2)], [3, cborInt(-7)], [-1, cborUint(1)], [-2, cborBytes(Buffer.alloc(31))], [-3, cborBytes(Buffer.alloc(32))]], // x 太短
		[[1, cborUint(3)], [3, cborInt(-257)]], // 缺 n/e
		[],
	]) assert.throws(() => coseToKey(decodeCbor(cborMap(entries)).value), /不支援/);
});
test("parseAuthData:沒有 AT 只讀基本欄位,有 AT 讀出 credential 與 COSE", () => {
	const auth = makeAuthenticator(-7);
	const plain = parseAuthData(auth.authData({ flags: 0x05 }));
	assert.equal(plain.up, true);
	assert.equal(plain.uv, true);
	assert.equal(plain.at, false);
	assert.equal(plain.signCount, 0);
	assert.equal(plain.credentialId, undefined);
	const withAt = parseAuthData(auth.authData({ flags: 0x45, withCose: true }));
	assert.equal(withAt.at, true);
	assert.equal(withAt.credentialId, b64u(auth.credentialId));
	assert.ok(withAt.cose instanceof Map);
	assert.throws(() => parseAuthData(Buffer.alloc(36)), /不完整/);
	assert.throws(() => parseAuthData(auth.authData({ flags: 0x45, withCose: true }).subarray(0, 60)), /不完整/);
	assert.throws(() => parseAuthData(Buffer.concat([auth.authData({ flags: 0x45, withCose: true }).subarray(0, 55), Buffer.from([0xff])])), /不完整|CBOR/);
});

// ---------- challenge ----------
test("challenge 用過就刪,過期與錯類型都失敗", () => {
	const value = newChallenge("register");
	assert.match(value, /^[A-Za-z0-9_-]{40,}$/);
	assert.equal(takeChallenge(value, "register"), true);
	assert.equal(takeChallenge(value, "register"), false);
	const other = newChallenge("login");
	assert.equal(takeChallenge(other, "register"), false, "類型不符也要用掉");
	assert.equal(takeChallenge(other, "login"), false, "錯類型後同一個 challenge 作廢");
	const real = Date.now;
	try {
		const expired = newChallenge("login");
		Date.now = () => real() + 300_000;
		assert.equal(takeChallenge(expired, "login"), false);
	} finally {
		Date.now = real;
	}
	assert.equal(takeChallenge("not base64url!!", "login"), false);
	assert.equal(takeChallenge(undefined, "login"), false);
});

// ---------- 註冊與登入 ----------
test("註冊→登入:P-256 與 RSA 都成功,並寫入 credentials.json(0600)", () => {
	for (const alg of [-7, -257]) {
		const auth = makeAuthenticator(alg);
		const r = register(auth);
		assert.equal(r.ok, true, JSON.stringify(r));
		assert.equal(r.alg, alg);
		assert.equal(r.id, b64u(auth.credentialId));
		assert.equal(addCredential({ id: r.id, publicKey: r.publicKey, alg: r.alg, rpId: RP_ID, signCount: r.signCount, name: `測試 ${alg}` }).ok, true);
		assert.equal(hasCredentialFor(RP_ID), true);
		const login = verifyLogin(loginAssertion(auth, newChallenge("login")), expected());
		assert.equal(login.ok, true, JSON.stringify(login));
		assert.equal(login.credential.signCount, 1);
		assert.ok(login.credential.lastUsedAt);
	}
	if (process.platform !== "win32") assert.equal(statSync(CRED_FILE).mode & 0o777, 0o600);
	const uid = userId();
	const stored = JSON.parse(readFileSync(CRED_FILE, "utf8"));
	assert.equal(stored.webauthn.length, 2);
	assert.deepEqual(stored.devices, []);
	assert.match(uid, /^[A-Za-z0-9_-]+$/);
	assert.equal(stored.userId, uid);
	assert.equal(userId(), uid);
});
test("登入計數:0/0 不檢查,倒退或同值拒絕", () => {
	const auth = makeAuthenticator(-7);
	const r = register(auth);
	addCredential({ id: r.id, publicKey: r.publicKey, alg: -7, rpId: RP_ID, signCount: 0, name: "counter" });
	assert.equal(verifyLogin(loginAssertion(auth, newChallenge("login"), { counter: 0 }), expected()).ok, true, "雙方 0 不檢查");
	assert.equal(verifyLogin(loginAssertion(auth, newChallenge("login"), { counter: 5 }), expected()).ok, true);
	const same = verifyLogin(loginAssertion(auth, newChallenge("login"), { counter: 5 }), expected());
	assert.equal(same.ok, false);
	assert.match(same.error, /計數/);
	assert.equal(verifyLogin(loginAssertion(auth, newChallenge("login"), { counter: 4 }), expected()).ok, false);
	assert.equal(verifyLogin(loginAssertion(auth, newChallenge("login"), { counter: 6 }), expected()).ok, true);
	// 成功後計數已更新:再用 6 會被拒
	assert.equal(verifyLogin(loginAssertion(auth, newChallenge("login"), { counter: 6 }), expected()).ok, false);
});
test("登入失敗:challenge 重播與過期", () => {
	const auth = makeAuthenticator(-7);
	const r = register(auth);
	addCredential({ id: r.id, publicKey: r.publicKey, alg: -7, rpId: RP_ID, signCount: 0, name: "replay" });
	const assertion = loginAssertion(auth, newChallenge("login"));
	assert.equal(verifyLogin(assertion, expected()).ok, true);
	const replay = verifyLogin(assertion, expected());
	assert.equal(replay.ok, false);
	assert.match(replay.error, /過期|格式/);
	const late = loginAssertion(auth, newChallenge("login"));
	const real = Date.now;
	try {
		Date.now = () => real() + 300_000;
		assert.equal(verifyLogin(late, expected()).ok, false);
	} finally {
		Date.now = real;
	}
});
test("登入失敗:origin 不同、rpIdHash 不同、沒有 UV、簽章被改、找不到的 id、錯的 clientData type", () => {
	const auth = makeAuthenticator(-7);
	const r = register(auth);
	addCredential({ id: r.id, publicKey: r.publicKey, alg: -7, rpId: RP_ID, signCount: 0, name: "neg" });
	assert.match(verifyLogin(loginAssertion(auth, newChallenge("login")), expected({ origin: "http://evil.example" })).error ?? "", /格式/);
	{
		const out = verifyLogin(loginAssertion(auth, newChallenge("login"), { rpId: "evil.example" }), expected());
		assert.equal(out.ok, false);
		assert.match(out.error, /網域/);
	}
	{
		const out = verifyLogin(loginAssertion(auth, newChallenge("login"), { flags: 0x01 }), expected());
		assert.equal(out.ok, false);
		assert.match(out.error, /驗證器/);
	}
	{
		const out = verifyLogin(loginAssertion(auth, newChallenge("login"), { tamperSignature: true }), expected());
		assert.equal(out.ok, false);
		assert.match(out.error, /驗證失敗/);
	}
	{
		const out = verifyLogin(loginAssertion(auth, newChallenge("login"), { type: "webauthn.create" }), expected());
		assert.equal(out.ok, false);
		assert.match(out.error, /格式/);
	}
	{
		const out = verifyLogin(loginAssertion(auth, newChallenge("login"), { id: b64u(randomBytes(16)) }), expected());
		assert.equal(out.ok, false);
		assert.match(out.error, /找不到/);
	}
	assert.equal(verifyLogin({ id: "💥", clientDataJSON: "x", authenticatorData: "x", signature: "x" }, expected()).ok, false);
	assert.equal(verifyLogin({}, expected()).ok, false);
});
test("註冊失敗:UV 缺失、challenge 重播、origin 不同、rpIdHash 不同、fmt 不對、不支援的演算法、非 base64url", () => {
	const auth = makeAuthenticator(-7);
	{
		const out = register(auth, { flags: 0x41 | 0x40 }); // UP+AT,沒有 UV
		assert.equal(out.ok, false);
		assert.match(out.error, /驗證器/);
	}
	{
		const challenge = newChallenge("register");
		const mk = (origin) => ({ clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin })).toString("base64url"), attestationObject: auth.attestationObject() });
		assert.equal(verifyRegistration(mk("http://evil.example"), { origin: ORIGIN, rpId: RP_ID, challengeKind: "register" }).ok, false);
		assert.equal(verifyRegistration(mk(ORIGIN), { origin: ORIGIN, rpId: RP_ID, challengeKind: "register" }).ok, false, "同一個 challenge 第二次要用掉");
	}
	{
		const challenge = newChallenge("register");
		const cd = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin: ORIGIN })).toString("base64url");
		const ad = Buffer.concat([createHash("sha256").update("evil.example").digest(), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), (() => { const l = Buffer.alloc(2); l.writeUInt16BE(auth.credentialId.length); return l; })(), auth.credentialId, auth.cose]);
		const att = cborMap([["fmt", cborText("none")], ["attStmt", cborMap([])], ["authData", cborBytes(ad)]]).toString("base64url");
		const out = verifyRegistration({ clientDataJSON: cd, attestationObject: att }, { origin: ORIGIN, rpId: RP_ID, challengeKind: "register" });
		assert.equal(out.ok, false);
		assert.match(out.error, /網域/);
	}
	{
		const out = register(auth, { fmt: "fido-u2f" });
		assert.equal(out.ok, false);
		assert.match(out.error, /none/);
	}
	{
		const badCose = cborMap([[1, cborUint(2)], [3, cborInt(-258)], [-1, cborUint(1)], [-2, cborBytes(Buffer.alloc(32))], [-3, cborBytes(Buffer.alloc(32))]]);
		const out = register(auth, { cose: badCose });
		assert.equal(out.ok, false);
		assert.match(out.error, /不支援/);
	}
	assert.equal(verifyRegistration({ clientDataJSON: "💥bad", attestationObject: auth.attestationObject() }, { origin: ORIGIN, rpId: RP_ID, challengeKind: "register" }).ok, false);
	assert.equal(verifyRegistration({ clientDataJSON: b64u(Buffer.from("not json")), attestationObject: auth.attestationObject() }, { origin: ORIGIN, rpId: RP_ID, challengeKind: "register" }).ok, false);
	assert.equal(verifyRegistration({ clientDataJSON: b64u(Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: newChallenge("register"), origin: ORIGIN }))), attestationObject: "💥" }, { origin: ORIGIN, rpId: RP_ID, challengeKind: "register" }).ok, false);
});
test("packed attestation 視同 none 接受", () => {
	assert.equal(register(makeAuthenticator(-7), { fmt: "packed" }).ok, true);
});
test("credentials.json 存取:list/add/remove/重複 id 拒絕;損毀紀錄在新行程載入時丟棄", async () => {
	const now = new Date().toISOString();
	assert.equal(addCredential({ id: "AAA", publicKey: "pem", alg: -7, rpId: RP_ID, signCount: 0, name: "a", createdAt: now, lastUsedAt: now }).ok, true);
	assert.equal(addCredential({ id: "AAA", publicKey: "pem", alg: -7, rpId: RP_ID, signCount: 0, name: "dup" }).ok, false);
	assert.ok(listCredentials(RP_ID).some((c) => c.id === "AAA" && c.createdAt === now));
	assert.equal(listCredentials("other.example").find((c) => c.id === "AAA"), undefined);
	assert.equal(removeCredential("AAA"), true);
	assert.equal(removeCredential("AAA"), false);
	const data = JSON.parse(readFileSync(CRED_FILE, "utf8"));
	data.webauthn.push({ id: "broken", publicKey: 1 }, null);
	writeFileSync(CRED_FILE, JSON.stringify(data));
	const child = `import { listCredentials, userId } from ${JSON.stringify(WEBAUTHN_URL)}; console.log(JSON.stringify({ ids: listCredentials().map((c) => c.id), userId: userId() }));`;
	const { stdout } = await exec(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", child], { env: { ...process.env }, timeout: 10000 });
	const reloaded = JSON.parse(stdout.trim().split("\n").at(-1));
	assert.ok(!reloaded.ids.includes("broken"), "損毀紀錄應被丟棄");
	assert.equal(reloaded.userId, data.userId);
});
