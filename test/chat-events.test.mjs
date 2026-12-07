import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previousDataDir = process.env.STEWARD_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "chat-events-"));
process.env.STEWARD_DATA_DIR = dataDir;
const { appendChat, updateChat, clearChat, readChat, onChatChange } = await import("../src/chat-log.ts");
after(() => {
	rmSync(dataDir, { recursive: true, force: true });
	if (previousDataDir === undefined) delete process.env.STEWARD_DATA_DIR;
	else process.env.STEWARD_DATA_DIR = previousDataDir;
});

test("appendChat 寫入後通知正確的專案 id", (t) => {
	const events = [];
	const off = onChatChange((pid) => events.push({ pid, items: readChat(pid).items }));
	t.after(off);
	const firstPid = 'append/專案"一';
	const first = appendChat(firstPid, { role: "me", text: "第一個專案" });
	const second = appendChat("append-two", { role: "bot", text: "第二個專案" });
	assert.deepEqual(events, [
		{ pid: firstPid, items: [first] },
		{ pid: "append-two", items: [second] },
	]);
});

test("updateChat 寫入變更後通知正確的專案 id", (t) => {
	const pid = "update-project";
	const entry = appendChat(pid, { role: "bot", text: "原本內容" });
	const events = [];
	t.after(onChatChange((project) => events.push({ project, items: readChat(project).items })));
	const updated = updateChat(pid, entry.id, { text: "更新內容", shared: true });
	assert.deepEqual(updated, { ...entry, text: "更新內容", shared: true });
	assert.deepEqual(events, [{ project: pid, items: [updated] }]);
});

test("clearChat 清除後通知正確的專案 id", (t) => {
	const pid = "clear-project";
	appendChat(pid, { role: "me", text: "待清除" });
	const events = [];
	t.after(onChatChange((project) => events.push({ project, total: readChat(project).total })));
	clearChat(pid);
	assert.deepEqual(events, [{ project: pid, total: 0 }]);
});

test("updateChat 找不到 id 或沒有實際變更時不通知", (t) => {
	const pid = "unchanged-project";
	const entry = appendChat(pid, { role: "me", text: "原本內容", quote: { path: "a.ts", text: "引用" } });
	const events = [];
	t.after(onChatChange((project) => events.push(project)));
	assert.equal(updateChat(pid, "missing", { text: "找不到" }), undefined);
	assert.equal(updateChat("missing-project", entry.id, { text: "找不到" }), undefined);
	assert.deepEqual(updateChat(pid, entry.id, {}), entry);
	assert.deepEqual(updateChat(pid, entry.id, { text: entry.text }), entry);
	assert.deepEqual(updateChat(pid, entry.id, { quote: { text: "引用", path: "a.ts" } }), entry);
	assert.deepEqual(updateChat(pid, entry.id, { id: "不能改", at: "不能改" }), entry);
	assert.deepEqual(readChat(pid).items, [entry]);
	assert.deepEqual(events, []);
});

test("onChatChange 取消訂閱後不再收到通知", (t) => {
	const pid = "unsubscribe-project";
	const events = [];
	const off = onChatChange((project) => events.push(project));
	t.after(off);
	const entry = appendChat(pid, { role: "me", text: "訂閱中" });
	assert.deepEqual(events, [pid]);
	off();
	updateChat(pid, entry.id, { text: "已取消" });
	clearChat(pid);
	appendChat(pid, { role: "bot", text: "仍已取消" });
	assert.deepEqual(events, [pid]);
});

test("onChatChange 監聽者拋錯不影響寫入或其他監聽者", (t) => {
	const pid = "throwing-project";
	let throws = 0;
	t.after(onChatChange(() => { throws++; throw new Error("監聽失敗"); }));
	const first = [], second = [];
	t.after(onChatChange((project) => first.push({ project, items: readChat(project).items })));
	t.after(onChatChange((project) => second.push(project)));
	const entry = appendChat(pid, { role: "me", text: "新增成功" });
	assert.deepEqual(readChat(pid).items, [entry]);
	const updated = updateChat(pid, entry.id, { text: "更新成功" });
	assert.deepEqual(readChat(pid).items, [updated]);
	clearChat(pid);
	assert.equal(readChat(pid).total, 0);
	assert.equal(throws, 3);
	assert.deepEqual(first, [
		{ project: pid, items: [entry] },
		{ project: pid, items: [updated] },
		{ project: pid, items: [] },
	]);
	assert.deepEqual(second, [pid, pid, pid]);
});
