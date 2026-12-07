// 使用者設定:~/.agent-steward/settings.json(權限 600,只有自己讀得到)。
// 所有「每個人不一樣」的東西都放這裡,程式碼裡不寫死任何個人資料。
// 第一次執行(檔案不存在)時,從這台電腦自動偵測:Tailscale 帳號與網址、pi 的隱私清單、Hermes 推播路由。
import { tr } from "./i18n.ts";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const HOME = homedir();
export const DATA_DIR = process.env.STEWARD_DATA_DIR ?? join(HOME, ".agent-steward");
export const SETTINGS_PATH = join(DATA_DIR, "settings.json");
// 預設的推播中繼(relay/,Cloudflare Worker);設定 → 推播可以改成自己的或清空關閉
export const RELAY_DEFAULT = "https://agent-steward-push.agent-steward-push-relay.workers.dev";

/** 傳給桌面 App 的單行 JSON 訊息;服務模式不輸出。 */
export function desktopSignal(obj: { cmd: string; [key: string]: unknown }): void {
	if (process.env.STEWARD_DESKTOP === "1") process.stdout.write(`@@desktop ${JSON.stringify(obj)}\n`);
}

export type NotifyKind = "none" | "hermes" | "telegram" | "webhook";

/** pi-ai 內建的雲端服務(provider id 固定等於這個名字) */
export const BUILTINS = ["openai", "anthropic", "google", "openrouter", "deepseek", "groq", "mistral", "xai", "github-copilot", "kimi-coding", "meta"] as const;
export type Builtin = (typeof BUILTINS)[number];

/**
 * AI 接口:
 *  - builtin:pi-ai 內建的雲端服務,用 API 金鑰,或沿用 pi 的登入(ChatGPT / Claude 訂閱)
 *  - openai-compatible:任何 OpenAI 相容網址(Ollama、LM Studio、vLLM、自架)
 *  - pi-models:沿用 pi 的模型設定(~/.pi/agent/models.json 裡的某個 provider,pi 改了這裡跟著變)
 */
export interface ProviderConfig {
	id: string;
	type: "builtin" | "openai-compatible" | "pi-models" | "agent-cli";
	name: string;
	builtin?: Builtin;
	/** apiKey:API 金鑰;pi:沿用 pi 的登入;login:在專案管家裡用訂閱登入(存 ~/.agent-steward/auth.json) */
	auth?: "apiKey" | "pi" | "login";
	apiKey?: string;
	baseUrl?: string;
	models?: string[];
	piProvider?: string;
	/** agent-cli:用哪個 CLI(claude / codex / gemini / copilot / qwen) */
	cli?: string;
	/** 本地/自架(隱私專案可以用) */
	local?: boolean;
}
/** 模型代號:「接口 id/模型 id」,空字串 = 沒設定 */
export interface Route { primary: string; fallback: string }
export const ROLES = ["chat", "suggest", "digest", "judge", "commitmsg"] as const;
export type RouteRole = (typeof ROLES)[number];

export type PluginId = "latex" | "notebook" | "office";
export interface Settings {
	version: 1;
	/** 管家怎麼稱呼使用者(空白 = 「使用者」) */
	user: { name: string };
	ui: { lang: "" | "zh-TW" | "en" };
	desktop: { herdrCli: boolean; herdrConfig: boolean; autostart: boolean; autoUpdate: boolean; notify: boolean };
	cards: { defaultAgent: string };
	/** 定期巡檢:管家定時看專案 repo,發現該做的事就開提案卡 */
	patrol: {
		enabled: boolean;
		/** 同一個專案最少隔幾小時巡一次 */
		everyHours: number;
		/** 一次巡檢最多開幾張提案卡 */
		maxCards: number;
		checks: { docs: boolean; untracked: boolean; ci: boolean; state: boolean };
		/** 使用者另外想讓管家注意的事 */
		extra: string;
	};
	verification: {
		/** 在開場簡報與派工指示附上驗證規則 */
		rules: boolean;
		/** 讀 commit 的 Verified-by 標註,顯示驗證狀況 */
		track: boolean;
	};
	code: {
		/** 自動抓取遠端更新:ask = 先詢問,on = 開啟,off = 關閉 */
		autoFetch: "ask" | "on" | "off";
		/** 自動抓取的間隔(分鐘) */
		autoFetchMinutes: number;
	};
	server: {
		port: number;
		terminalPort: number;
		/** 伺服器要聽哪些位址(本機永遠包含 127.0.0.1) */
		hosts: string[];
		tailnetBindReviewed: boolean;
		/** 給人點的網址(推播訊息、從 http 轉到 https 用);空白 = http://127.0.0.1:port/ */
		publicUrl: string;
	};
	access: {
		/** 管理密碼(scrypt 雜湊;空白 = 還沒設定,只有本機能進來) */
		passwordHash: string;
		/** 本機 agent 整合必須帶本機權杖;關閉時保留一版過渡期 */
		requireLocalToken: boolean;
		/** Tailscale 遠端存取:經 Tailscale serve 的 https 進來 */
		tailscale: { enabled: boolean };
		/** 保留舊設定的帳號清單,不再用來免密碼放行 */
		tailscaleUsers: string[];
		/** 區網存取:同一個 Wi-Fi 的裝置用密碼登入(要重新啟動) */
		lan: { enabled: boolean };
	};
	paths: {
		/** 「建立專案」瀏覽資料夾的起點 */
		createRoot: string;
		/** 隱私路徑:這些資料夾底下的專案只用本地模型 */
		privacy: string[];
		/** 同時沿用 pi 的隱私清單(~/.pi/agent/privacy-paths.json) */
		usePiPrivacy: boolean;
	};
	/** 已經自動偵測過 AI 接口(使用者刪光之後不再自動加回來) */
	aiDetected: boolean;
	/** 第一次設定精靈已經走完(或略過) */
	setupDone: boolean;
	/** 內建外掛的開關(設定 → 外掛);相依軟體裝在 ~/.agent-steward/tools */
	plugins: Record<PluginId, { enabled: boolean }> & { notebook: { enabled: boolean; pythons: string[] } };
	providers: ProviderConfig[];
	routing: Record<RouteRole, Route> & { privacy: string; embedding: string };
	push: { relay: string };
	notify: {
		kind: NotifyKind;
		hermes: { url: string; route: string };
		telegram: { botToken: string; chatId: string };
		webhook: { url: string };
	};
}

export const DEFAULTS: Settings = {
	version: 1,
	user: { name: "" },
	ui: { lang: "" },
	desktop: { herdrCli: true, herdrConfig: true, autostart: true, autoUpdate: true, notify: true },
	cards: { defaultAgent: "" },
	patrol: { enabled: true, everyHours: 24, maxCards: 2, checks: { docs: true, untracked: true, ci: true, state: true }, extra: "" },
	verification: { rules: true, track: true },
	code: { autoFetch: "ask", autoFetchMinutes: 3 },
	server: { port: 8791, terminalPort: 8792, hosts: ["127.0.0.1"], tailnetBindReviewed: false, publicUrl: "" },
	access: { passwordHash: "", requireLocalToken: false, tailscale: { enabled: false }, tailscaleUsers: [], lan: { enabled: false } },
	paths: { createRoot: "~", privacy: [], usePiPrivacy: false },
	aiDetected: false,
	setupDone: false,
	plugins: { latex: { enabled: false }, notebook: { enabled: false, pythons: [] }, office: { enabled: true } },
	providers: [],
	routing: {
		chat: { primary: "", fallback: "" },
		suggest: { primary: "", fallback: "" },
		digest: { primary: "", fallback: "" },
		judge: { primary: "", fallback: "" },
		commitmsg: { primary: "", fallback: "" },
		privacy: "",
		embedding: "",
	},
	push: { relay: RELAY_DEFAULT },
	notify: {
		kind: "none",
		hermes: { url: "", route: "steward" },
		telegram: { botToken: "", chatId: "" },
		webhook: { url: "" },
	},
};

/** 把讀進來的設定補齊預設值(新版本多了欄位時,舊檔也能用) */
function merge<T>(base: T, over: unknown): T {
	if (Array.isArray(base)) return (Array.isArray(over) ? over : base) as T;
	if (base && typeof base === "object") {
		const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
		if (over && typeof over === "object") for (const [k, v] of Object.entries(over)) out[k] = k in out ? merge(out[k], v) : v;
		return out as T;
	}
	return (over === undefined || over === null || typeof over !== typeof base ? base : over) as T;
}

// ---------- 第一次執行:從這台電腦偵測 ----------
/** 電腦上有沒有 latexmk(MacTeX / TeX Live) */
export function hasSystemTex(): boolean {
	const cands = process.platform === "win32" ? [] : ["/Library/TeX/texbin/latexmk", "/usr/bin/latexmk", "/usr/local/bin/latexmk"];
	if (cands.some((p) => existsSync(p))) return true;
	try { execFileSync(process.platform === "win32" ? "where" : "which", ["latexmk"], { stdio: "ignore", timeout: 5000 }); return true; } catch { return false; }
}
/** 系統的 python 有沒有 ipykernel */
export function hasSystemJupyter(): boolean {
	for (const py of process.platform === "win32" ? ["python", "py"] : ["python3", "python"]) {
		try { execFileSync(py, ["-c", "import ipykernel, jupyter_client"], { stdio: "ignore", timeout: 15000 }); return true; } catch { /* 試下一個 */ }
	}
	return false;
}
export function findTailscale(): string | undefined {
	const candidates = process.platform === "win32"
		? ["C:\\Program Files\\Tailscale\\tailscale.exe"]
		: ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/bin/tailscale"];
	return candidates.find((p) => existsSync(p));
}

function tailscaleJson(args: string[]): any {
	const bin = findTailscale();
	if (!bin) return undefined;
	try {
		return JSON.parse(execFileSync(bin, [...args, "--json"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }));
	} catch {
		return undefined;
	}
}

export function detect(ts: (args: string[]) => any = tailscaleJson): Settings {
	const s: Settings = structuredClone(DEFAULTS);
	// Tailscale:本人帳號、已經設好的 https 轉接網址
	const st = ts(["status"]);
	if (st?.Self) {
		const login = st.User?.[String(st.Self.UserID)]?.LoginName;
		if (login) s.access.tailscaleUsers = [String(login).toLowerCase()];
		const dns = String(st.Self.DNSName ?? "").replace(/\.$/, "");
		const serve = ts(["serve", "status"]);
		// 找出「轉到本機管家埠」的那個 https 入口
		for (const [hostPort, web] of Object.entries<any>(serve?.Web ?? {})) {
			const target = JSON.stringify(web?.Handlers ?? {});
			if (target.includes(`127.0.0.1:${s.server.port}`) || target.includes(`localhost:${s.server.port}`)) {
				const port = hostPort.split(":").pop();
				s.server.publicUrl = `https://${dns || hostPort.split(":")[0]}${port && port !== "443" ? `:${port}` : ""}/`;
				s.access.tailscale.enabled = true;
				break;
			}
		}
	}
	// 外掛:電腦上已經有 TeX / Jupyter 的直接開啟
	s.plugins = { latex: { enabled: hasSystemTex() }, notebook: { enabled: hasSystemJupyter(), pythons: [] }, office: { enabled: true } };
	// pi 的隱私清單
	if (existsSync(join(HOME, ".pi", "agent", "privacy-paths.json"))) s.paths.usePiPrivacy = true;
	// Hermes 推播路由
	try {
		const subs = JSON.parse(readFileSync(join(HOME, ".hermes", "webhook_subscriptions.json"), "utf8"));
		if (subs?.steward || subs?.routes?.steward) s.notify.kind = "hermes";
	} catch {
		/* 沒有 Hermes */
	}
	return s;
}

// ---------- AI 接口:偵測 pi(訂閱登入、模型設定),並給一組合理的預設路由 ----------
const PI_DIR = join(HOME, ".pi", "agent");
function readJson(path: string): any {
	try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}
export function detectPiProviders(): ProviderConfig[] {
	const out: ProviderConfig[] = [];
	const auth = readJson(join(PI_DIR, "auth.json")) ?? {};
	const label: Record<string, string> = { openai: "ChatGPT 訂閱", anthropic: "Claude 訂閱" };
	for (const id of Object.keys(auth)) {
		if ((BUILTINS as readonly string[]).includes(id)) out.push({ id, type: "builtin", builtin: id as Builtin, auth: "pi", name: `${label[id] ?? id}(沿用 pi 的登入)` });
	}
	const models = readJson(join(PI_DIR, "models.json"))?.providers ?? {};
	for (const [id, cfg] of Object.entries<any>(models)) {
		if ((BUILTINS as readonly string[]).includes(id) || !cfg?.baseUrl || !cfg?.models?.length) continue;
		const host = String(cfg.baseUrl);
		const local = /localhost|127\.0\.0\.1|\/\/10\.|\/\/192\.168\.|\/\/172\.(1[6-9]|2\d|3[01])\.|\/\/100\./.test(host);
		out.push({ id, type: "pi-models", piProvider: id, name: `${id}(沿用 pi 的模型設定)`, local });
	}
	return out;
}
/** 依現有接口給預設路由:有本地模型 → 聊天、建議、整理、提交訊息、隱私都用本地;提案檢查用雲端;聊天備用雲端 */
export function defaultRouting(providers: ProviderConfig[], firstModel: (p: ProviderConfig) => string | undefined): Settings["routing"] {
	const ref = (p?: ProviderConfig) => { const m = p && firstModel(p); return p && m ? `${p.id}/${m}` : ""; };
	const local = providers.find((p) => p.local);
	const cloud = providers.find((p) => p.type === "builtin");
	const l = ref(local), c = ref(cloud);
	const main = l || c;
	return {
		chat: { primary: main, fallback: l && c ? c : "" },
		suggest: { primary: main, fallback: "" },
		digest: { primary: main, fallback: l && c ? c : "" },
		judge: { primary: c || l, fallback: c && l ? l : "" },
		commitmsg: { primary: main, fallback: "" },
		privacy: l,
		embedding: "",
	};
}

// ---------- 讀寫 ----------
let current: Settings | null = null;
const listeners = new Set<(s: Settings) => void>();

function write(s: Settings): void {
	mkdirSync(DATA_DIR, { recursive: true });
	const tmp = `${SETTINGS_PATH}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(s, null, "\t")}\n`, { mode: 0o600 });
	renameSync(tmp, SETTINGS_PATH);
	try { chmodSync(SETTINGS_PATH, 0o600); } catch { /* Windows */ }
}

export function settings(): Settings {
	if (current) return current;
	if (existsSync(SETTINGS_PATH)) {
		try {
			const raw = JSON.parse(readFileSync(SETTINGS_PATH, "utf8"));
			current = merge(DEFAULTS, raw);
			// 舊設定檔沒有 Tailscale 開關:有允許帳號就當作已開啟(維持原本的行為)
			if (!raw.access?.tailscale) {
				current.access.tailscale.enabled = current.access.tailscaleUsers.length > 0;
				write(current);
			}
			// 外掛出現之前就在用的人:原本就能用的功能維持開啟(LaTeX 要電腦上有 TeX)
			if (raw.plugins === undefined) {
				current.plugins = { latex: { enabled: hasSystemTex() }, notebook: { enabled: true, pythons: [] }, office: { enabled: true } };
				write(current);
			}
			if (raw.plugins?.notebook?.pythons === undefined) {
				current.plugins.notebook.pythons = [];
				write(current);
			}
			// 有精靈之前就在用的人:不再跳出第一次設定
			if (raw.setupDone === undefined) {
				current.setupDone = true;
				write(current);
			}
		} catch (e) {
			console.error(new Date().toISOString(), "[settings] 讀不了設定檔,先用預設值", e);
			current = structuredClone(DEFAULTS);
		}
	} else {
		current = detect();
		write(current);
		console.error(new Date().toISOString(), "[settings] 第一次執行:已建立", SETTINGS_PATH);
	}
	if (current.ui.lang === "") {
		const lang = readJson(join(DATA_DIR, "install.json"))?.lang;
		if (lang === "zh-TW" || lang === "en") {
			current.ui.lang = lang;
			write(current);
		}
	}
	return current;
}

/** 部分更新(深層合併)並存檔;回傳新設定 */
export function updateSettings(patch: unknown): Settings {
	const push = (patch as { push?: { relay?: unknown } } | null)?.push;
	if (push && Object.hasOwn(push, "relay")) {
		const relay = push.relay;
		let valid = relay === "";
		if (typeof relay === "string" && relay.startsWith("https://")) {
			try {
				const url = new URL(relay);
				valid = url.protocol === "https:" && !!url.hostname && !url.username && !url.password && !relay.includes("?") && !relay.includes("#");
			} catch { /* 網址格式不正確 */ }
		}
		if (!valid) throw new TypeError(tr("推播中繼必須是空字串或不含帳密、查詢與片段的 HTTPS 網址"));
	}
	const desktop = (patch as { desktop?: { autoUpdate?: unknown; notify?: unknown } } | null)?.desktop;
	if (desktop && Object.hasOwn(desktop, "autoUpdate") && typeof desktop.autoUpdate !== "boolean") throw new TypeError("desktop.autoUpdate must be a boolean");
	if (desktop && Object.hasOwn(desktop, "notify") && typeof desktop.notify !== "boolean") throw new TypeError("desktop.notify must be a boolean");
	const notebook = (patch as { plugins?: { notebook?: { pythons?: unknown } } } | null)?.plugins?.notebook;
	if (notebook && Object.hasOwn(notebook, "pythons")) {
		const pythons = notebook.pythons;
		if (!Array.isArray(pythons) || !pythons.every((p) => typeof p === "string" && isAbsolute(p))) throw new TypeError(tr("Notebook Python 必須是絕對路徑的字串陣列"));
		if (pythons.length > 20) throw new TypeError(tr("最多只能加入 20 個 Python"));
	}
	const next = merge(settings(), patch);
	next.plugins.notebook.pythons = [...new Set(next.plugins.notebook.pythons)];
	next.version = 1;
	if (!next.server.hosts.includes("127.0.0.1")) next.server.hosts = ["127.0.0.1", ...next.server.hosts];
	write(next);
	current = next;
	for (const fn of listeners) fn(next);
	return next;
}

export function onSettingsChange(fn: (s: Settings) => void): void {
	listeners.add(fn);
}

/** 內建接口的顯示名稱;設定檔裡保留原來的名稱。 */
export function providerLabel(p: ProviderConfig): string {
	for (const [type, suffix, key] of [
		["builtin", "(沿用 pi 的登入)", "{name}(沿用 pi 的登入)"],
		["pi-models", "(沿用 pi 的模型設定)", "{name}(沿用 pi 的模型設定)"],
		["agent-cli", "(電腦上的 CLI)", "{name}(電腦上的 CLI)"],
	]) {
		if (p.type === type && p.name.endsWith(suffix)) return tr(key, { name: tr(p.name.slice(0, -suffix.length)) });
	}
	return p.type === "builtin" ? tr(p.name) : p.name;
}

/** 給網頁看的版本:密碼、token 只露出後四碼 */
export function publicSettings(s: Settings = settings()): Settings {
	const out = structuredClone(s);
	const mask = (v: string) => (v ? `••••${v.slice(-4)}` : "");
	out.access.passwordHash = out.access.passwordHash ? "set" : "";
	out.notify.telegram.botToken = mask(out.notify.telegram.botToken);
	for (const p of out.providers) {
		p.name = providerLabel(p);
		if (p.apiKey) p.apiKey = mask(p.apiKey);
	}
	return out;
}

/** 從網頁送回來的更新:遮罩過的欄位(••••開頭)代表「沒改」,不要覆蓋 */
export function stripMasked(patch: any): any {
	if (patch && typeof patch === "object") {
		for (const [k, v] of Object.entries(patch)) {
			if (typeof v === "string" && v.startsWith("••••")) delete patch[k];
			else stripMasked(v);
		}
	}
	return patch;
}

export function expandHome(p: string): string {
	return p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p;
}
