import type { PushMessage } from "./apns.ts";
import type { ChatEntry } from "./chat-log.ts";
import { tr } from "./i18n.ts";
import type { Project } from "./store.ts";

const away = new Map<string, Map<string, number>>();
const TTL = 15 * 60_000;

export function markAway(pid: string, token: string, now = Date.now()): void {
	let tokens = away.get(pid);
	if (!tokens) {
		tokens = new Map();
		away.set(pid, tokens);
	}
	tokens.set(token, now + TTL);
}

export function clearAway(pid: string, token: string): void {
	const tokens = away.get(pid);
	if (!tokens) return;
	tokens.delete(token);
	if (!tokens.size) away.delete(pid);
}

export function takeAway(pid: string, now = Date.now()): string[] {
	const tokens = away.get(pid);
	away.delete(pid);
	return tokens ? [...tokens].filter(([, expires]) => expires > now).map(([token]) => token) : [];
}

export function chatReplyPush(project: Project, entry: ChatEntry): PushMessage {
	const error = entry.error === true;
	const title = project.private
		? error ? tr("⚠️ 隱私專案的問題沒有回答") : tr("💬 隱私專案的問題回答好了")
		: error ? tr("⚠️ 管家沒有回答({project})", { project: project.name }) : tr("💬 管家回答了({project})", { project: project.name });
	const body = project.private
		? tr("打開 App 查看")
		: entry.text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[#*`>]/g, "").replace(/\s+/g, " ").trim().slice(0, 100);
	return { title, body, link: `agentsteward://project/${project.id}/chat`, thread: project.id };
}
