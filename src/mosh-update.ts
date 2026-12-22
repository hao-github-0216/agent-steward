import { execFile } from "node:child_process";
import { tr } from "./i18n.ts";
import { moshBrewPath, moshStatus, type MoshSource } from "./mosh.ts";

export interface MoshUpdate {
	installed?: string;
	latest?: string;
	hasUpdate: boolean;
	source: MoshSource;
	canUpgrade: boolean;
	command?: string;
	error?: string;
}

export function parseMoshTag(tag: unknown): string | undefined {
	return typeof tag === "string" ? /^(?:mosh-|v)?(\d+\.\d+\.\d+)$/.exec(tag)?.[1] : undefined;
}
export function newerMoshVersion(latest: string, installed: string): boolean {
	if (!parseMoshTag(latest) || !parseMoshTag(installed)) return false;
	const a = latest.split(".").map(Number), b = installed.split(".").map(Number);
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return false;
}
export function moshUpgradeCommand(source: MoshSource): string | undefined {
	return source === "brew" ? "brew upgrade mosh" : source === "apt" ? "sudo apt-get install --only-upgrade mosh"
		: source === "dnf" ? "sudo dnf upgrade mosh" : undefined;
}

type Release = { latest?: string; error?: string };
let cache: { url: string; at: number; result: Release } | undefined;
let query: { url: string; result: Promise<Release> } | undefined;
async function latestRelease(force: boolean): Promise<Release> {
	const url = process.env.STEWARD_MOSH_RELEASE_URL ?? "https://api.github.com/repos/mobile-shell/mosh/releases/latest";
	if (!force && cache?.url === url && Date.now() - cache.at < 86_400_000) return cache.result;
	if (query?.url === url) return query.result;
	const result = (async () => {
		try {
			const response = await fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "agent-steward" }, signal: AbortSignal.timeout(10_000) });
			if (!response.ok) throw new Error(tr("GitHub 回應 {status}", { status: response.status }));
			const release = await response.json() as { tag_name?: unknown };
			const latest = parseMoshTag(release.tag_name);
			if (!latest) throw new Error(tr("無法辨識 mosh 上游版本"));
			return { latest };
		} catch (error) {
			return { error: tr("查不到最新版本:{error}", { error: (error as Error).message }) };
		}
	})().then((value) => {
		cache = { url, at: Date.now(), result: value };
		return value;
	}).finally(() => { if (query?.result === result) query = undefined; });
	query = { url, result };
	return result;
}

export async function checkMoshUpdate(force = false): Promise<MoshUpdate> {
	const status = await moshStatus();
	const source = status.source ?? "other";
	const base = { installed: status.version, hasUpdate: false, source, canUpgrade: source === "brew", command: moshUpgradeCommand(source) };
	if (!status.available) return base;
	const release = await latestRelease(force);
	return { ...base, ...release, hasUpdate: !!(status.version && release.latest && newerMoshVersion(release.latest, status.version)) };
}

export interface MoshUpgradeResult { ok: boolean; version?: string; output?: string; error?: string }
let upgrading = false;
export async function upgradeMosh(): Promise<MoshUpgradeResult> {
	if (upgrading) return { ok: false, error: tr("mosh 正在更新中") };
	upgrading = true;
	try {
		const status = await moshStatus();
		if (status.source !== "brew" || !status.path) return { ok: false, error: tr("只有 Homebrew 安裝的 mosh 可以在這裡更新") };
		const brew = await moshBrewPath(status.path);
		if (!brew) return { ok: false, error: tr("找不到安裝 mosh 的 Homebrew 指令") };
		const result = await new Promise<{ ok: boolean; output: string }>((done) => {
			execFile(brew, ["upgrade", "mosh"], { encoding: "utf8", timeout: 600_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
				done({ ok: !error, output: (stdout + stderr).trim().slice(-4000) });
			});
		});
		const updated = await moshStatus(true);
		return { ...result, version: updated.version, ...(result.ok ? {} : { error: tr("mosh 更新失敗,請在終端機檢查 Homebrew") }) };
	} finally { upgrading = false; }
}
