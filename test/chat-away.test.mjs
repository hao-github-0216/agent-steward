import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previousEnv = { HOME: process.env.HOME, STEWARD_DATA_DIR: process.env.STEWARD_DATA_DIR };
const temp = mkdtempSync(join(tmpdir(), "chat-away-"));
process.env.HOME = join(temp, "home");
process.env.STEWARD_DATA_DIR = join(temp, "data");
mkdirSync(process.env.HOME);
mkdirSync(process.env.STEWARD_DATA_DIR);
writeFileSync(join(process.env.STEWARD_DATA_DIR, "settings.json"), JSON.stringify({
	ui: { lang: "zh-TW" }, access: { tailscale: { enabled: false } },
	plugins: { notebook: { pythons: [] } }, setupDone: true,
}));
const { markAway, clearAway, takeAway, chatReplyPush } = await import("../src/chat-away.ts");
const { appendChat, readChat, updateChat, clearChat, onChatAppend, onChatChange } = await import("../src/chat-log.ts");
const { settings } = await import("../src/settings.ts");
after(() => {
	rmSync(temp, { recursive: true, force: true });
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const project = { id: "project-one", name: "專案名", private: false };
const entry = { id: "reply-one", at: "2026-12-07T00:00:00.000Z", role: "bot", text: "回答內容" };
const ttl = 15 * 60_000;

test("markAway/takeAway 收集各 token、去重，取完清空", () => {
	markAway("take", "device-one", 100);
	markAway("take", "device-two", 100);
	markAway("take", "device-one", 100);
	assert.deepEqual(takeAway("take", 101), ["device-one", "device-two"]);
	assert.deepEqual(takeAway("take", 101), []);
	assert.deepEqual(takeAway("unknown", 101), []);
});

test("markAway 每筆在 15 分鐘到期，重新登記會更新期限", () => {
	markAway("expiry", "expired", 100);
	markAway("expiry", "renewed", 100);
	markAway("expiry", "renewed", 200);
	markAway("expiry", "recent", 300);
	assert.deepEqual(takeAway("expiry", 100 + ttl), ["renewed", "recent"]);
	assert.deepEqual(takeAway("expiry", 100 + ttl), []);
	markAway("expiry-boundary", "device", 0);
	assert.deepEqual(takeAway("expiry-boundary", ttl - 1), ["device"]);
	markAway("expiry-boundary", "device", 0);
	assert.deepEqual(takeAway("expiry-boundary", ttl), []);
});

test("clearAway 只清除指定 token，重複清除或未知專案不拋錯", () => {
	markAway("clear", "remove", 0);
	markAway("clear", "keep", 0);
	clearAway("clear", "remove");
	clearAway("clear", "remove");
	clearAway("missing", "remove");
	assert.deepEqual(takeAway("clear", 1), ["keep"]);
	markAway("clear-last", "remove", 0);
	clearAway("clear-last", "remove");
	assert.deepEqual(takeAway("clear-last", 1), []);
});

test("markAway/clearAway/takeAway 不影響其他專案", () => {
	markAway("isolation-one", "same-device", 0);
	markAway("isolation-two", "same-device", 0);
	clearAway("isolation-one", "same-device");
	assert.deepEqual(takeAway("isolation-one", 1), []);
	assert.deepEqual(takeAway("isolation-two", 1), ["same-device"]);
});

test("chatReplyPush 產生標題、純文字 body、聊天連結與 thread", () => {
	const text = "# 小標題\n**粗體** `程式`\n> [連結](https://example.test/private)\n\n下一行";
	assert.deepEqual(chatReplyPush(project, { ...entry, text }), {
		title: "💬 管家回答了(專案名)", body: "小標題 粗體 程式 連結 下一行",
		link: "agentsteward://project/project-one/chat", thread: "project-one",
	});
});

test("chatReplyPush 在去 Markdown 與壓空白後截取前 100 字", () => {
	const text = `# **回答**\n\n${"字".repeat(120)}`;
	assert.equal(chatReplyPush(project, { ...entry, text }).body, `回答 ${"字".repeat(97)}`);
	assert.equal(chatReplyPush(project, { ...entry, text }).body.length, 100);
});

test("chatReplyPush 錯誤使用警告標題與錯誤文字前 100 字", () => {
	const text = "錯誤".repeat(70);
	const push = chatReplyPush(project, { ...entry, text, error: true });
	assert.equal(push.title, "⚠️ 管家沒有回答(專案名)");
	assert.equal(push.body, text.slice(0, 100));
	assert.equal(push.link, "agentsteward://project/project-one/chat");
	assert.equal(push.thread, project.id);
	assert.equal(chatReplyPush(project, { ...entry, error: false }).title, "💬 管家回答了(專案名)");
});

test("chatReplyPush 隱私專案成功和錯誤均不洩漏名稱或內容", () => {
	const privateProject = { ...project, name: "機密專案名稱", private: true };
	for (const error of [false, true]) {
		const push = chatReplyPush(privateProject, { ...entry, text: "機密回答內容", error });
		assert.deepEqual(push, {
			title: error ? "⚠️ 隱私專案的問題沒有回答" : "💬 隱私專案的問題回答好了",
			body: "打開 App 查看", link: "agentsteward://project/project-one/chat", thread: project.id,
		});
		assert.ok(!JSON.stringify(push).includes(privateProject.name));
		assert.ok(!JSON.stringify(push).includes("機密回答內容"));
	}
});

test("chatReplyPush 所有固定通知文字使用英文翻譯", (t) => {
	const s = settings();
	const lang = s.ui.lang;
	s.ui.lang = "en";
	t.after(() => { s.ui.lang = lang; });
	assert.equal(chatReplyPush(project, entry).title, "💬 The steward answered (專案名)");
	assert.equal(chatReplyPush(project, { ...entry, error: true }).title, "⚠️ The steward did not answer (專案名)");
	const privateProject = { ...project, private: true };
	assert.equal(chatReplyPush(privateProject, entry).title, "💬 A question in a private project has been answered");
	assert.equal(chatReplyPush(privateProject, { ...entry, error: true }).title, "⚠️ A question in a private project was not answered");
	assert.equal(chatReplyPush(privateProject, entry).body, "Open the App to view");
});

test("onChatAppend 寫入後傳回正確 pid 與完整紀錄，保留 onChatChange", (t) => {
	const events = [], changes = [];
	t.after(onChatAppend((pid, entry) => events.push({ pid, entry, saved: readChat(pid).items })));
	t.after(onChatChange((pid) => changes.push(pid)));
	const pid = 'append/專案"一';
	const input = { role: "bot", text: "完整紀錄", error: true, retryable: true, alt: "model", quote: { text: "引用" }, files: ["file.ts"] };
	const result = appendChat(pid, input);
	assert.deepEqual(events, [{ pid, entry: result, saved: [result] }]);
	assert.deepEqual(changes, [pid]);
	assert.deepEqual(result, { ...input, id: result.id, at: result.at });
	assert.ok(result.id);
	assert.ok(Number.isFinite(Date.parse(result.at)));
	assert.strictEqual(events[0].entry, result);
});

test("onChatAppend 取消註冊後不再通知", (t) => {
	const events = [];
	const off = onChatAppend((pid, entry) => events.push({ pid, entry }));
	t.after(off);
	const first = appendChat("unsubscribe", { role: "me", text: "訂閱中" });
	off();
	appendChat("unsubscribe", { role: "bot", text: "已取消" });
	assert.deepEqual(events, [{ pid: "unsubscribe", entry: first }]);
});

test("onChatAppend 監聽者丟錯不影響寫入及其他監聽者", (t) => {
	let throws = 0;
	t.after(onChatAppend(() => { throws++; throw new Error("監聽失敗"); }));
	const events = [];
	t.after(onChatAppend((pid, entry) => events.push({ pid, entry })));
	const result = appendChat("throwing", { role: "bot", text: "仍會存檔" });
	assert.deepEqual(readChat("throwing").items, [result]);
	assert.equal(throws, 1);
	assert.deepEqual(events, [{ pid: "throwing", entry: result }]);
});

test("onChatAppend 不通知 updateChat 或 clearChat，onChatChange 仍通知", (t) => {
	const result = appendChat("update-clear", { role: "bot", text: "原文" });
	const events = [], changes = [];
	t.after(onChatAppend((pid, entry) => events.push({ pid, entry })));
	t.after(onChatChange((pid) => changes.push(pid)));
	updateChat("update-clear", result.id, { text: "修改" });
	clearChat("update-clear");
	assert.deepEqual(events, []);
	assert.deepEqual(changes, ["update-clear", "update-clear"]);
});
