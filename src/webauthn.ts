// WebAuthn(passkey)的註冊與登入驗證:自己解 CBOR 與 COSE 公鑰,只接受 none attestation,不驗證硬體憑證鏈。
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify, constants as cryptoConstants } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tr } from "./i18n.ts";
import { DATA_DIR } from "./settings.ts";
import { writePrivate } from "./terminal-auth.ts";

const B64U = /^[A-Za-z0-9_-]+$/;
const CHALLENGE_MS = 120_000;
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

function b64uBuf(s: unknown): Buffer | undefined {
	if (typeof s !== "string" || !B64U.test(s)) return;
	return Buffer.from(s, "base64url");
}
const b64u = (buf: Buffer) => buf.toString("base64url");
const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest();

/** 主機名是 IP 時 WebAuthn 的 rpId 不能用(瀏覽器只允許網域名稱)。 */
export function hostIsIp(host: string): boolean {
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

// ---------- CBOR 子集:major 0/1/2/3/4/5/7,長度支援 1/2/4/8 bytes ----------
type CborValue = number | boolean | null | undefined | Buffer | string | CborValue[] | Map<unknown, CborValue>;

function readLength(buf: Buffer, ai: number, offset: number): { length: number; offset: number } {
	const need = ai < 24 ? 0 : ai === 24 ? 1 : ai === 25 ? 2 : ai === 26 ? 4 : ai === 27 ? 8 : -1;
	if (need < 0 || offset + need > buf.length) throw new Error(tr("CBOR 資料不完整"));
	let length: number;
	if (need === 0) length = ai;
	else if (need === 1) length = buf.readUInt8(offset);
	else if (need === 2) length = buf.readUInt16BE(offset);
	else if (need === 4) length = buf.readUInt32BE(offset);
	else {
		const big = buf.readBigUInt64BE(offset);
		if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(tr("CBOR 長度過大"));
		length = Number(big);
	}
	return { length, offset: offset + need };
}

/** 解一個 CBOR 值,回傳值與結尾位置(可以接著解 authData 後面的 COSE key)。 */
export function decodeCbor(buf: Buffer, offset = 0): { value: CborValue; offset: number } {
	if (offset >= buf.length) throw new Error(tr("CBOR 資料不完整"));
	const first = buf[offset++];
	const major = first >> 5;
	const { length, offset: bodyAt } = readLength(buf, first & 0x1f, offset);
	if (major === 0) return { value: length, offset: bodyAt };
	if (major === 1) return { value: -1 - length, offset: bodyAt };
	if (major === 2 || major === 3) {
		if (bodyAt + length > buf.length) throw new Error(tr("CBOR 資料不完整"));
		const slice = buf.subarray(bodyAt, bodyAt + length);
		return { value: major === 2 ? Buffer.from(slice) : slice.toString("utf8"), offset: bodyAt + length };
	}
	if (major === 4) {
		const items: CborValue[] = [];
		let at = bodyAt;
		for (let n = 0; n < length; n++) {
			const item = decodeCbor(buf, at);
			items.push(item.value);
			at = item.offset;
		}
		return { value: items, offset: at };
	}
	if (major === 5) {
		const map = new Map<unknown, CborValue>();
		let at = bodyAt;
		for (let n = 0; n < length; n++) {
			const k = decodeCbor(buf, at);
			const v = decodeCbor(buf, k.offset);
			map.set(k.value, v.value);
			at = v.offset;
		}
		return { value: map, offset: at };
	}
	if (major === 7) {
		if (length === 20) return { value: false, offset: bodyAt };
		if (length === 21) return { value: true, offset: bodyAt };
		if (length === 22) return { value: null, offset: bodyAt };
		throw new Error(tr("不支援的 CBOR 型別"));
	}
	throw new Error(tr("不支援的 CBOR 型別"));
}

// ---------- COSE 公鑰 → SPKI PEM ----------
export function coseToKey(map: Map<unknown, unknown>): { publicKey: string; alg: number } {
	const kty = map.get(1);
	const alg = map.get(3);
	let jwk: Record<string, unknown>;
	if (kty === 2 && alg === -7 && map.get(-1) === 1) {
		const x = map.get(-2);
		const y = map.get(-3);
		if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error(tr("不支援的 passkey 演算法"));
		jwk = { kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y) };
	} else if (kty === 3 && alg === -257) {
		const n = map.get(-1);
		const e = map.get(-2);
		if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || !n.length || !e.length) throw new Error(tr("不支援的 passkey 演算法"));
		jwk = { kty: "RSA", n: b64u(n), e: b64u(e) };
	} else {
		throw new Error(tr("不支援的 passkey 演算法"));
	}
	try {
		return { publicKey: createPublicKey({ key: jwk, format: "jwk" }).export({ type: "spki", format: "pem" }).toString(), alg };
	} catch {
		throw new Error(tr("不支援的 passkey 演算法"));
	}
}

// ---------- authenticatorData ----------
export type AuthData = {
	rpIdHash: Buffer;
	flags: number;
	up: boolean;
	uv: boolean;
	at: boolean;
	signCount: number;
	credentialId?: string;
	cose?: Map<unknown, unknown>;
};

export function parseAuthData(buf: Buffer): AuthData {
	if (buf.length < 37) throw new Error(tr("authenticator 資料不完整"));
	const flags = buf[32];
	const out: AuthData = {
		rpIdHash: Buffer.from(buf.subarray(0, 32)),
		flags,
		up: (flags & FLAG_UP) !== 0,
		uv: (flags & FLAG_UV) !== 0,
		at: (flags & FLAG_AT) !== 0,
		signCount: buf.readUInt32BE(33),
	};
	if (!out.at) return out;
	if (buf.length < 55) throw new Error(tr("authenticator 資料不完整"));
	const credIdLen = buf.readUInt16BE(53);
	const credStart = 55;
	if (buf.length < credStart + credIdLen) throw new Error(tr("authenticator 資料不完整"));
	out.credentialId = b64u(buf.subarray(credStart, credStart + credIdLen));
	const cose = decodeCbor(buf, credStart + credIdLen);
	if (cose.offset !== buf.length || !(cose.value instanceof Map)) throw new Error(tr("authenticator 資料不完整"));
	out.cose = cose.value as Map<unknown, unknown>;
	return out;
}

// ---------- challenge:記憶體存放,2 分鐘失效,用過即刪 ----------
type ChallengeKind = "register" | "login" | "device";
const challenges = new Map<string, { kind: ChallengeKind; sessionId?: string; until: number }>();

export function newChallenge(kind: ChallengeKind, sessionId?: string): string {
	const now = Date.now();
	for (const [value, c] of challenges) if (c.until <= now) challenges.delete(value);
	const value = randomBytes(32).toString("base64url");
	challenges.set(value, { kind, sessionId, until: now + CHALLENGE_MS });
	return value;
}

/** 取回並刪除 challenge;不存在、過期或類型不符都算失敗。 */
export function takeChallenge(value: unknown, kind?: ChallengeKind): boolean {
	return !!consumeChallenge(value, kind);
}

function consumeChallenge(value: unknown, kind?: ChallengeKind): { sessionId?: string } | undefined {
	if (typeof value !== "string") return;
	const record = challenges.get(value);
	challenges.delete(value);
	if (!record || record.until <= Date.now() || (kind && record.kind !== kind)) return;
	return record;
}

/** 檢查 clientDataJSON 的 type/challenge/origin;challenge 一律消耗掉,防重播。sessionId 給定时,登入只認發出這個 challenge 的那個 session。 */
function checkClientData(clientDataJSON: unknown, expected: { type: "webauthn.create" | "webauthn.get"; origin: string; challengeKind: "register" | "login"; sessionId?: string }): string | undefined {
	const raw = b64uBuf(clientDataJSON);
	if (!raw) return tr("passkey 資料格式不對");
	let data: { type?: unknown; challenge?: unknown; origin?: unknown };
	try {
		data = JSON.parse(raw.toString("utf8"));
	} catch {
		return tr("passkey 資料格式不對");
	}
	const record = consumeChallenge(data.challenge, expected.challengeKind);
	if (data.type !== expected.type) return tr("passkey 資料格式不對");
	if (!record) return tr("解鎖憑證已過期,請重試");
	if (data.origin !== expected.origin) return tr("passkey 資料格式不對");
	if (record.sessionId !== expected.sessionId) return tr("請從解鎖畫面重新開始");
}

// ---------- credentials.json ----------
export type Credential = {
	id: string;
	publicKey: string;
	alg: number;
	rpId: string;
	signCount: number;
	name: string;
	createdAt: string;
	lastUsedAt: string;
};
export type DeviceKey = {
	id: string;
	publicKey: string;
	name: string;
	createdAt: string;
	lastUsedAt: string;
};
type CredFile = { webauthn: Credential[]; userId?: string; devices: DeviceKey[] };

const CRED_FILE = join(DATA_DIR, "credentials.json");
const validCredential = (c: unknown): c is Credential => {
	const x = c as Credential;
	return !!x && typeof x.id === "string" && B64U.test(x.id) && typeof x.publicKey === "string" && typeof x.alg === "number"
		&& typeof x.rpId === "string" && Number.isInteger(x.signCount) && x.signCount >= 0 && typeof x.name === "string"
		&& typeof x.createdAt === "string" && typeof x.lastUsedAt === "string";
};
const validDeviceKey = (c: unknown): c is DeviceKey => {
	const x = c as DeviceKey;
	return !!x && typeof x.id === "string" && B64U.test(x.id) && typeof x.publicKey === "string" && typeof x.name === "string"
		&& typeof x.createdAt === "string" && typeof x.lastUsedAt === "string";
};
function loadCreds(): CredFile {
	try {
		const data = JSON.parse(readFileSync(CRED_FILE, "utf8"));
		const webauthn = Array.isArray(data?.webauthn) ? data.webauthn.filter(validCredential) : [];
		const userId = typeof data?.userId === "string" && B64U.test(data.userId) ? data.userId : undefined;
		const devices = Array.isArray(data?.devices) ? data.devices.filter(validDeviceKey) : [];
		return { webauthn, userId, devices };
	} catch {
		return { webauthn: [], devices: [] };
	}
}
let creds = loadCreds();
function saveCreds(): void {
	writePrivate(CRED_FILE, JSON.stringify({ webauthn: creds.webauthn, ...(creds.userId ? { userId: creds.userId } : {}), devices: creds.devices }));
}

/** passkey 的身分 id:第一次產生後固定,所有 passkey 共用。 */
export function userId(): string {
	if (!creds.userId) {
		creds.userId = randomBytes(16).toString("base64url");
		saveCreds();
	}
	return creds.userId;
}
export function listCredentials(rpId?: string): Credential[] {
	return creds.webauthn.filter((c) => !rpId || c.rpId === rpId).map((c) => ({ ...c }));
}
export function hasCredentialFor(rpId: string): boolean {
	return creds.webauthn.some((c) => c.rpId === rpId);
}
export function addCredential(c: Omit<Credential, "createdAt" | "lastUsedAt"> & { createdAt?: string; lastUsedAt?: string }): { ok: true } | { ok: false; error: string } {
	if (creds.webauthn.some((x) => x.id === c.id)) return { ok: false, error: tr("這組 passkey 已經存在") };
	const now = new Date().toISOString();
	creds.webauthn.push({ ...c, createdAt: c.createdAt ?? now, lastUsedAt: c.lastUsedAt ?? now });
	saveCreds();
	return { ok: true };
}
export function removeCredential(id: string): boolean {
	const before = creds.webauthn.length;
	creds.webauthn = creds.webauthn.filter((c) => c.id !== id);
	if (creds.webauthn.length === before) return false;
	saveCreds();
	return true;
}

// ---------- 裝置金鑰:未壓縮的 P-256 公鑰與 DER 簽章 ----------
export function listDeviceKeys(): DeviceKey[] {
	return creds.devices.map((c) => ({ ...c }));
}
export function hasDeviceKey(id: unknown): boolean {
	return typeof id === "string" && creds.devices.some((c) => c.id === id);
}
export function addDeviceKey(publicKey: unknown, name: string): { ok: true; id: string } | { ok: false; error: string } {
	const raw = b64uBuf(publicKey);
	if (!raw || raw.length !== 65 || raw[0] !== 0x04 || b64u(raw) !== publicKey) return { ok: false, error: tr("裝置公鑰格式不對") };
	let pem: string;
	try {
		const jwk = { kty: "EC", crv: "P-256", x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33, 65)) };
		pem = createPublicKey({ key: jwk, format: "jwk" }).export({ type: "spki", format: "pem" }).toString();
	} catch {
		return { ok: false, error: tr("裝置公鑰格式不對") };
	}
	const existing = creds.devices.find((c) => c.publicKey === pem);
	if (existing) return { ok: true, id: existing.id };
	const id = randomBytes(16).toString("base64url");
	const now = new Date().toISOString();
	creds.devices.push({ id, publicKey: pem, name, createdAt: now, lastUsedAt: now });
	saveCreds();
	return { ok: true, id };
}
export function removeDeviceKey(id: string): boolean {
	const before = creds.devices.length;
	creds.devices = creds.devices.filter((c) => c.id !== id);
	if (creds.devices.length === before) return false;
	saveCreds();
	return true;
}
export function verifyDeviceLogin(
	input: { id?: unknown; challenge?: unknown; signature?: unknown },
	sessionId?: string,
): { ok: true } | { ok: false; error: string } {
	const record = consumeChallenge(input.challenge, "device");
	const device = typeof input.id === "string" ? creds.devices.find((c) => c.id === input.id) : undefined;
	if (!device) return { ok: false, error: tr("找不到這把裝置金鑰") };
	if (!record) return { ok: false, error: tr("解鎖憑證已過期,請重試") };
	if (record.sessionId !== sessionId) return { ok: false, error: tr("請從解鎖畫面重新開始") };
	const signature = b64uBuf(input.signature);
	if (!signature) return { ok: false, error: tr("裝置驗證資料格式不對") };
	const message = Buffer.from(`steward-device-login\n${input.challenge}\n${device.id}`, "utf8");
	let verified = false;
	try {
		verified = cryptoVerify("sha256", message, { key: device.publicKey, dsaEncoding: "der" }, signature);
	} catch {
		verified = false;
	}
	if (!verified) return { ok: false, error: tr("裝置金鑰驗證失敗") };
	device.lastUsedAt = new Date().toISOString();
	saveCreds();
	return { ok: true };
}

// ---------- 註冊與登入驗證 ----------
export type VerifyExpected = { origin: string; rpId: string; challengeKind: "register" | "login"; sessionId?: string };

export function verifyRegistration(
	input: { clientDataJSON?: unknown; attestationObject?: unknown },
	expected: { origin: string; rpId: string; challengeKind: "register" | "login" },
): { ok: true; id: string; publicKey: string; alg: number; signCount: number } | { ok: false; error: string } {
	const bad = checkClientData(input.clientDataJSON, { type: "webauthn.create", origin: expected.origin, challengeKind: expected.challengeKind });
	if (bad) return { ok: false, error: bad };
	const attBuf = b64uBuf(input.attestationObject);
	if (!attBuf) return { ok: false, error: tr("passkey 資料格式不對") };
	let att: CborValue;
	try {
		att = decodeCbor(attBuf).value;
	} catch {
		return { ok: false, error: tr("passkey 資料格式不對") };
	}
	if (!(att instanceof Map)) return { ok: false, error: tr("passkey 資料格式不對") };
	// packed 也收,但忽略 attStmt,與 none 同等處理(不驗證硬體憑證鏈)
	const fmt = att.get("fmt");
	if (fmt !== "none" && fmt !== "packed") return { ok: false, error: tr("只支援 none 格式的 passkey 憑證") };
	const authDataBuf = att.get("authData");
	if (!Buffer.isBuffer(authDataBuf)) return { ok: false, error: tr("passkey 資料格式不對") };
	let ad: AuthData;
	let key: { publicKey: string; alg: number };
	try {
		ad = parseAuthData(authDataBuf);
		if (!ad.at || !ad.credentialId || !ad.cose) return { ok: false, error: tr("passkey 資料缺少憑證資訊") };
		key = coseToKey(ad.cose);
	} catch (e) {
		return { ok: false, error: (e as Error).message };
	}
	if (!timingSafeEqual(ad.rpIdHash, sha256(Buffer.from(expected.rpId)))) return { ok: false, error: tr("passkey 不屬於這個網域") };
	if (!ad.up || !ad.uv) return { ok: false, error: tr("驗證器沒有確認你的存在") };
	return { ok: true, id: ad.credentialId, publicKey: key.publicKey, alg: key.alg, signCount: ad.signCount };
}

export function verifyLogin(
	input: { id?: unknown; clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown },
	expected: VerifyExpected,
): { ok: true; credential: Credential } | { ok: false; error: string } {
	const cred = typeof input.id === "string" && B64U.test(input.id) ? creds.webauthn.find((c) => c.id === input.id) : undefined;
	if (!cred || cred.rpId !== expected.rpId) return { ok: false, error: tr("找不到這組 passkey") };
	const clientData = b64uBuf(input.clientDataJSON);
	if (!clientData) return { ok: false, error: tr("passkey 資料格式不對") };
	const bad = checkClientData(input.clientDataJSON, { type: "webauthn.get", origin: expected.origin, challengeKind: expected.challengeKind, sessionId: expected.sessionId });
	if (bad) return { ok: false, error: bad };
	const adBuf = b64uBuf(input.authenticatorData);
	const sigBuf = b64uBuf(input.signature);
	if (!adBuf || !sigBuf) return { ok: false, error: tr("passkey 資料格式不對") };
	let ad: AuthData;
	try {
		ad = parseAuthData(adBuf);
	} catch {
		return { ok: false, error: tr("passkey 資料格式不對") };
	}
	if (!timingSafeEqual(ad.rpIdHash, sha256(Buffer.from(expected.rpId)))) return { ok: false, error: tr("passkey 不屬於這個網域") };
	if (!ad.up || !ad.uv) return { ok: false, error: tr("驗證器沒有確認你的存在") };
	const signed = Buffer.concat([adBuf, sha256(clientData)]);
	let verified = false;
	try {
		if (cred.alg === -7) verified = cryptoVerify("sha256", signed, { key: cred.publicKey, dsaEncoding: "der" }, sigBuf);
		else if (cred.alg === -257) verified = cryptoVerify("sha256", signed, { key: cred.publicKey, padding: cryptoConstants.RSA_PKCS1_PADDING }, sigBuf);
	} catch {
		verified = false;
	}
	if (!verified) return { ok: false, error: tr("passkey 驗證失敗") };
	// 雙方都是 0(驗證器不實作計數)就不檢查,否則計數必須遞增
	if (!(ad.signCount === 0 && cred.signCount === 0) && ad.signCount <= cred.signCount) return { ok: false, error: tr("passkey 計數異常,拒絕解鎖") };
	cred.signCount = ad.signCount;
	cred.lastUsedAt = new Date().toISOString();
	saveCreds();
	return { ok: true, credential: { ...cred } };
}
