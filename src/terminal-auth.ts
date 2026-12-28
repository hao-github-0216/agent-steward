// 全站共用的登入與解鎖檢查;終端機只信任轉接層加上的 X-Steward-User。
import { tr } from "./i18n.ts";
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { notify } from "./notify.ts";
import { DATA_DIR, settings, updateSettings } from "./settings.ts";

function duration(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}
const FAIL_LIMIT = 5;
const LOCK_MS = duration("STEWARD_LOCK_MS", 5 * 60_000);
const MAX_LOCK_MS = 60 * 60_000;
const FAIL_RESET_MS = 24 * 3600_000;
const GLOBAL_WINDOW_MS = 3600_000;
const GLOBAL_FAIL_LIMIT = 20;
const GLOBAL_LOCK_MS = 15 * 60_000;
const SESSION_MS = 30 * 24 * 3600_000;
const IDLE_MS = duration("STEWARD_IDLE_MS", 14 * 24 * 3600_000);
const UNLOCK_MS = duration("STEWARD_UNLOCK_MS", 15 * 60_000);
const SESSION_SAVE_MS = 10 * 60_000;
export const COOKIE = "steward_session";

type Session = {
	who: string;
	how: "password" | "passkey" | "device" | "pairing" | "local";
	device: string;
	ua: string;
	createdAt: number;
	lastUsedAt: number;
	until: number;
	unlockedUntil: number;
};
export type AuthResult = { ok: true; user: string; how: Session["how"] | "local" | "desktop"; unlocked: boolean; session?: string }
	| { ok: false; status: 401 | 403; reason: string; login?: boolean };
type AuthFailure = { ok: false; status: 401 | 403; error: string; login?: boolean };

function header(req: IncomingMessage, name: string): string | undefined {
	const v = req.headers[name];
	return Array.isArray(v) ? v[0] : v;
}
const loopback = (a?: string) => !!a && /^(127\.|::1$|::ffff:127\.)/.test(a);
/** 連線來自本機 */
export function fromLoopback(req: IncomingMessage): boolean {
	return loopback(req.socket.remoteAddress);
}
/** 本機的程式直接連,不是經反向代理轉進來。 */
export function isPureLocal(req: IncomingMessage): boolean {
	return fromLoopback(req) && !header(req, "tailscale-user-login") && !header(req, "x-forwarded-for");
}

export function writePrivate(file: string, text: string): void {
	mkdirSync(DATA_DIR, { recursive: true });
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, file);
	try { chmodSync(file, 0o600); } catch { /* Windows */ }
}
const TOKEN_FILE = join(DATA_DIR, "local-token");
if (!existsSync(TOKEN_FILE)) writePrivate(TOKEN_FILE, randomBytes(32).toString("hex") + "\n");
const localToken = readFileSync(TOKEN_FILE, "utf8").trim();

function sameToken(got: string | undefined, want: string): boolean {
	if (!got || !want) return false;
	const a = Buffer.from(got);
	const b = Buffer.from(want);
	return a.length === b.length && timingSafeEqual(a, b);
}
/** 本機 agent 必須同時從本機連線並持有本機權杖。 */
export function hasLocalToken(req: IncomingMessage): boolean {
	return fromLoopback(req) && sameToken(header(req, "x-steward-local"), localToken);
}
export function hasDesktopToken(req: IncomingMessage): boolean {
	return process.env.STEWARD_DESKTOP === "1" && fromLoopback(req)
		&& sameToken(header(req, "x-steward-desktop"), process.env.STEWARD_DESKTOP_TOKEN ?? "");
}

// ---------- 管理密碼與首次設定碼 ----------
export function hasPassword(): boolean {
	return !!settings().access.passwordHash;
}
const SETUP_FILE = join(DATA_DIR, "setup-code");
let setupCode: string | undefined;
if (!hasPassword()) {
	setupCode = String(randomInt(100_000_000)).padStart(8, "0");
	writePrivate(SETUP_FILE, setupCode + "\n");
	console.log(tr("首次設定碼:已存入 {path}", { path: SETUP_FILE }));
}
export function hasSetupCode(code: string): boolean {
	return !!setupCode && sameToken(code, setupCode);
}
// 本機票券只留雜湊,六十秒內兌換一次。
const localTickets = new Map<string, number>();
const ticketId = (ticket: string) => createHash("sha256").update(ticket).digest("hex");
function pruneTickets(): void {
	const now = Date.now();
	for (const [id, until] of localTickets) if (until <= now) localTickets.delete(id);
}
export function issueLocalTicket(req: IncomingMessage): { ok: true; ticket: string | null } | AuthFailure {
	if (!isPureLocal(req) || (!hasLocalToken(req) && !hasDesktopToken(req))) return { ok: false, status: 403, error: tr("需要有效的本機權杖或桌面權杖") };
	if (hasPassword()) return { ok: true, ticket: null };
	pruneTickets();
	const ticket = randomBytes(32).toString("hex");
	localTickets.set(ticketId(ticket), Date.now() + 60_000);
	return { ok: true, ticket };
}
export function redeemLocalTicket(req: IncomingMessage, proof: { ticket?: string; setupCode?: string }): { ok: true; cookie: string } | AuthFailure {
	if (!isPureLocal(req)) return { ok: false, status: 403, error: tr("本機登入只接受這台電腦的直接連線") };
	if (hasPassword()) return { ok: false, status: 403, error: tr("本機登入只在尚未設定管理密碼時可用") };
	const failed: AuthFailure = { ok: false, status: 401, error: tr("票券或設定碼不正確或已失效,請重新開啟專案管家") };
	// 票券夠長,猜不到,所以不計失敗次數:別的帳號亂試設定碼時,本人仍能用票券登入
	if (proof.ticket) {
		pruneTickets();
		if (!/^[a-f0-9]{64}$/.test(proof.ticket) || !localTickets.delete(ticketId(proof.ticket))) return failed;
	} else {
		const denied = passwordAllowed(req);
		if (denied) return denied;
		if (!hasSetupCode(proof.setupCode ?? "")) {
			recordFailure(req);
			return failed;
		}
	}
	return { ok: true, cookie: sessionCookie(req, createSession(req, "local")) };
}
function hashPassword(pw: string): string {
	const salt = randomBytes(16);
	const hash = scryptSync(pw, salt, 32);
	return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}
function checkPassword(pw: string): boolean {
	const [kind, salt, hash] = settings().access.passwordHash.split("$");
	if (kind !== "scrypt" || !salt || !hash) return false;
	const got = scryptSync(pw, Buffer.from(salt, "hex"), 32);
	const want = Buffer.from(hash, "hex");
	return got.length === want.length && timingSafeEqual(got, want);
}
export function setPassword(current: string, next: string): { ok: true } | { ok: false; error: string } {
	if (next.length < 8) return { ok: false, error: tr("密碼至少 8 個字") };
	if (hasPassword() && !checkPassword(current)) return { ok: false, error: tr("目前的密碼不對") };
	updateSettings({ access: { passwordHash: hashPassword(next) } });
	sessions.clear(); // 改密碼後所有裝置都要重新登入。
	localTickets.clear();
	saveSessions();
	setupCode = undefined;
	rmSync(SETUP_FILE, { force: true });
	return { ok: true };
}

// ---------- 登入狀態:cookie 留原始權杖,磁碟與記憶體只留雜湊 ----------
const SESS_FILE = join(DATA_DIR, "sessions.json");
const sessions = new Map<string, Session>();
let sessionsSavedAt = Date.now();
const sessionId = (token: string) => createHash("sha256").update(token).digest("hex");
const expired = (s: Session, now: number) => s.until <= now || s.lastUsedAt + IDLE_MS <= now;
export function sessionLive(id: string): boolean {
	const s = sessions.get(id);
	return !!s && !expired(s, Date.now()) && (s.how !== "local" || !hasPassword());
}
try {
	if (existsSync(SESS_FILE)) {
		let dropped = false;
		for (const [id, s] of Object.entries<Session>(JSON.parse(readFileSync(SESS_FILE, "utf8")))) {
			if (!/^[a-f0-9]{64}$/.test(id) || !s || !Number.isFinite(s.createdAt) || !Number.isFinite(s.lastUsedAt)
				|| !Number.isFinite(s.until) || !Number.isFinite(s.unlockedUntil) || expired(s, Date.now())
				|| !["password", "passkey", "device", "pairing", "local"].includes(s.how) || (s.how === "local" && hasPassword()) || typeof s.who !== "string" || typeof s.device !== "string" || typeof s.ua !== "string") {
				dropped = true;
				continue;
			}
			sessions.set(id, s);
		}
		if (dropped) saveSessions();
	}
} catch { /* 從頭建立登入狀態 */ }
function saveSessions(force = true): void {
	if (!force && Date.now() - sessionsSavedAt < SESSION_SAVE_MS) return;
	try {
		writePrivate(SESS_FILE, JSON.stringify(Object.fromEntries(sessions)));
		sessionsSavedAt = Date.now();
	} catch { /* 寫不了就只留在記憶體 */ }
}
function cookieToken(req: IncomingMessage): string | undefined {
	const c = header(req, "cookie") ?? "";
	return c.split(/;\s*/).find((x) => x.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
}
function sessionFor(req: IncomingMessage): { id: string; value: Session } | undefined {
	const token = cookieToken(req);
	if (!token) return;
	const id = sessionId(token);
	const s = sessions.get(id);
	if (!s) return;
	if (s.how === "local" && (hasPassword() || !isPureLocal(req))) return;
	if (expired(s, Date.now())) {
		sessions.delete(id);
		saveSessions(false);
		return;
	}
	s.lastUsedAt = Date.now();
	return { id, value: s };
}

// ---------- 密碼失敗限制:每個來源逐次加倍,並保留全域暫停狀態 ----------
type Fail = { n: number; until: number; locks: number; lastFailureAt: number };
const FAIL_FILE = join(DATA_DIR, "auth-fails.json");
const fails = new Map<string, Fail>();
let recentFails: number[] = [];
let globalUntil = 0;
export function clientAddress(req: IncomingMessage): string {
	return fromLoopback(req) ? (header(req, "x-forwarded-for") ?? req.socket.remoteAddress ?? "?").split(",")[0].trim() : req.socket.remoteAddress ?? "?";
}
const clientKey = (req: IncomingMessage) => (fromLoopback(req) ? (header(req, "x-forwarded-for") ?? "local").split(",")[0].trim() : req.socket.remoteAddress ?? "?");
try {
	const data = JSON.parse(readFileSync(FAIL_FILE, "utf8"));
	for (const [key, f] of Object.entries<Fail>(data.sources ?? {})) {
		if (f && [f.n, f.until, f.locks, f.lastFailureAt].every(Number.isFinite) && f.lastFailureAt + FAIL_RESET_MS > Date.now()) fails.set(key, f);
	}
	recentFails = (Array.isArray(data.recent) ? data.recent : []).filter((at: unknown) => typeof at === "number" && at + GLOBAL_WINDOW_MS > Date.now());
	globalUntil = Number.isFinite(data.until) ? data.until : 0;
} catch { /* 沒有失敗紀錄 */ }
function saveFails(): void {
	writePrivate(FAIL_FILE, JSON.stringify({ sources: Object.fromEntries(fails), recent: recentFails, until: globalUntil }));
}
function passwordAllowed(req: IncomingMessage): AuthFailure | undefined {
	const now = Date.now();
	if (globalUntil > now) return { ok: false, status: 403, error: tr("有人一直輸錯管家密碼,密碼登入暫停 15 分鐘") };
	const key = clientKey(req);
	const f = fails.get(key);
	if (f && f.lastFailureAt + FAIL_RESET_MS <= now) fails.delete(key);
	else if (f && f.until > now) return { ok: false, status: 403, error: tr("密碼錯太多次,{minutes} 分鐘後再試", { minutes: Math.ceil((f.until - now) / 60000) }) };
}
function recordFailure(req: IncomingMessage): void {
	const now = Date.now();
	const key = clientKey(req);
	const f = fails.get(key) ?? { n: 0, until: 0, locks: 0, lastFailureAt: now };
	f.n++;
	f.lastFailureAt = now;
	if (f.n >= FAIL_LIMIT) {
		f.n = 0;
		f.locks++;
		f.until = now + Math.min(MAX_LOCK_MS, LOCK_MS * 2 ** (f.locks - 1));
	}
	fails.set(key, f);
	recentFails = recentFails.filter((at) => at + GLOBAL_WINDOW_MS > now);
	recentFails.push(now);
	const paused = recentFails.length >= GLOBAL_FAIL_LIMIT && globalUntil <= now;
	if (paused) globalUntil = now + GLOBAL_LOCK_MS;
	saveFails();
	if (paused) {
		const text = tr("有人一直輸錯管家密碼,密碼登入暫停 15 分鐘");
		console.warn(text);
		void notify(text).catch(() => undefined);
	}
}
function verifyPassword(req: IncomingMessage, password: string): AuthFailure | undefined {
	if (!hasPassword()) return { ok: false, status: 403, error: tr("還沒設定管理密碼(到設定 → 存取)") };
	const denied = passwordAllowed(req);
	if (denied) return denied;
	if (!checkPassword(password)) {
		recordFailure(req);
		return { ok: false, status: 401, error: tr("密碼不對") };
	}
	const f = fails.get(clientKey(req));
	if (f) {
		f.n = 0;
		f.until = 0;
		saveFails();
	}
}

/** 密碼登入成功後,同時建立已解鎖的登入狀態。 */
export function login(req: IncomingMessage, password: string): { ok: true; cookie: string } | AuthFailure {
	const denied = verifyPassword(req, password);
	if (denied) return denied;
	const token = createSession(req, "password");
	return { ok: true, cookie: sessionCookie(req, token) };
}
function createSession(req: IncomingMessage, how: Session["how"], deviceName?: string): string {
	const token = randomBytes(32).toString("hex");
	const now = Date.now();
	const who = clientKey(req);
	const device = deviceName ?? (fromLoopback(req) ? header(req, "tailscale-user-login") ?? who : who);
	sessions.set(sessionId(token), { who, how, device, ua: header(req, "user-agent") ?? "", createdAt: now, lastUsedAt: now, until: now + SESSION_MS, unlockedUntil: now + UNLOCK_MS });
	saveSessions();
	return token;
}
function sessionCookie(req: IncomingMessage, token: string): string {
	const secure = fromLoopback(req) && (header(req, "x-forwarded-proto") === "https" || !!header(req, "tailscale-user-login"));
	return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure ? "; Secure" : ""}`;
}
/** passkey、裝置驗證或配對成功後,直接建立已解鎖的 session。 */
export function issueSession(req: IncomingMessage, how: "passkey" | "device" | "pairing", deviceName?: string): { ok: true; cookie: string } {
	return { ok: true, cookie: sessionCookie(req, createSession(req, how, deviceName)) };
}
/** passkey 驗證成功後,把現有 session 解鎖(不重新檢查密碼)。 */
export function unlockSession(req: IncomingMessage): { ok: true } | AuthFailure {
	const s = sessionFor(req);
	if (!s) return { ok: false, status: 401, error: tr("請先登入"), login: true };
	s.value.unlockedUntil = Date.now() + UNLOCK_MS;
	saveSessions();
	return { ok: true };
}
/** 目前所有有效 session;id 只暴露前 16 個 hex,供逐一登出用。 */
export function listSessions(req: IncomingMessage) {
	const token = cookieToken(req);
	const currentId = token ? sessionId(token) : "";
	const now = Date.now();
	return [...sessions.entries()]
		.filter(([, s]) => !expired(s, now))
		.map(([id, s]) => ({ id: id.slice(0, 16), how: s.how, device: s.device, ua: s.ua, createdAt: new Date(s.createdAt).toISOString(), lastUsedAt: new Date(s.lastUsedAt).toISOString(), current: id === currentId }))
		.sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt));
}
/** 用 session id 前綴登出(對應 listSessions 暴露的短 id)。 */
export function revokeSession(shortId: string): { ok: true; revoked: number } {
	const hits = [...sessions.keys()].filter((id) => /^[a-f0-9]{16}$/.test(shortId) && id.slice(0, 16) === shortId);
	for (const id of hits) sessions.delete(id);
	if (hits.length) saveSessions();
	return { ok: true, revoked: hits.length };
}
/** 登出除目前瀏覽器以外的所有裝置。 */
export function revokeOthers(req: IncomingMessage): { ok: true; revoked: number } {
	const token = cookieToken(req);
	const keep = token ? sessionId(token) : "";
	let revoked = 0;
	for (const id of [...sessions.keys()]) if (id !== keep) { sessions.delete(id); revoked++; }
	if (revoked) saveSessions();
	return { ok: true, revoked };
}
export function logout(req: IncomingMessage): string {
	const t = cookieToken(req);
	if (t && sessions.delete(sessionId(t))) saveSessions();
	return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
export function unlock(req: IncomingMessage, password: string): { ok: true } | AuthFailure {
	const s = sessionFor(req);
	if (!s) return { ok: false, status: 401, error: tr("請先登入"), login: true };
	const denied = verifyPassword(req, password);
	if (denied) return denied;
	s.value.unlockedUntil = Date.now() + UNLOCK_MS;
	saveSessions();
	return { ok: true };
}
export function lock(req: IncomingMessage): { ok: true } | AuthFailure {
	const s = sessionFor(req);
	if (!s) return { ok: false, status: 401, error: tr("請先登入"), login: true };
	s.value.unlockedUntil = 0;
	saveSessions();
	return { ok: true };
}

/** 登入與解鎖分開判斷;背景請求不延長解鎖時間。 */
export async function authorize(req: IncomingMessage, opts: { active?: boolean } = {}): Promise<AuthResult> {
	if (hasDesktopToken(req)) return { ok: true, user: "desktop", how: "desktop", unlocked: true };
	const s = sessionFor(req);
	if (s) {
		const now = Date.now();
		const unlocked = s.value.how === "local" || s.value.unlockedUntil > now;
		if (unlocked && opts.active !== false && header(req, "x-steward-active") === "1") s.value.unlockedUntil = now + UNLOCK_MS;
		saveSessions(false);
		return { ok: true, user: s.value.who, how: s.value.how, unlocked, session: s.id };
	}
	if (!hasPassword()) {
		return { ok: false, status: 403, reason: tr("還沒設定管理密碼:請在這台電腦上打開專案管家,到「設定 → 存取」設定密碼"), login: false };
	}
	return { ok: false, status: 401, reason: tr("請先登入"), login: true };
}
/** 終端機與程式碼頁沿用同一套登入檢查。 */
export const authorizeTerminal = authorize;
// passkey 登入與密碼共用同一套失敗限制:驗證前先查、驗證失敗就記一次。
export { passwordAllowed as authAllowed, recordFailure as recordAuthFailure };
