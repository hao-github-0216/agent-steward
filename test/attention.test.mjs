import "./helpers/data-dir.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { attentionCounts, WaitAlerts } from "../src/attention.ts";

const pane = (status, extra = {}) => ({ pane_id: "p1", tab_id: "t1", workspace_id: "w1", agent: "claude", agent_status: status, ...extra });

test("WaitAlerts:working 轉成 blocked 時提醒", () => {
	const alerts = new WaitAlerts(300_000);
	assert.deepEqual(alerts.check([pane("working")], 0), []);
	const blocked = pane("blocked");
	assert.deepEqual(alerts.check([blocked], 10_000), [blocked]);
});

test("WaitAlerts:首次看到 blocked 就提醒", () => {
	const alerts = new WaitAlerts(300_000);
	const blocked = pane("blocked");
	assert.deepEqual(alerts.check([blocked], 0), [blocked]);
});

test("WaitAlerts:持續 blocked 不重複提醒", () => {
	const alerts = new WaitAlerts(300_000);
	const blocked = pane("blocked");
	assert.deepEqual(alerts.check([blocked], 0), [blocked]);
	assert.deepEqual(alerts.check([blocked], 10_000), []);
	assert.deepEqual(alerts.check([blocked], 600_000), []);
});

test("WaitAlerts:五分鐘內再次 blocked 不提醒，超過五分鐘的新轉換才提醒", () => {
	const alerts = new WaitAlerts(300_000);
	const blocked = pane("blocked");
	assert.deepEqual(alerts.check([blocked], 0), [blocked]);
	assert.deepEqual(alerts.check([pane("working")], 10_000), []);
	assert.deepEqual(alerts.check([blocked], 20_000), []);
	assert.deepEqual(alerts.check([blocked], 300_000), []);
	assert.deepEqual(alerts.check([pane("working")], 310_000), []);
	assert.deepEqual(alerts.check([blocked], 320_000), [blocked]);
});

test("WaitAlerts:消失再出現算首次看到", () => {
	const alerts = new WaitAlerts(300_000);
	const blocked = pane("blocked");
	assert.deepEqual(alerts.check([blocked], 0), [blocked]);
	assert.deepEqual(alerts.check([], 10_000), []);
	assert.deepEqual(alerts.check([blocked], 20_000), [blocked]);
});

test("WaitAlerts:沒有 agent 不提醒", () => {
	const alerts = new WaitAlerts(300_000);
	assert.deepEqual(alerts.check([pane("blocked", { agent: undefined })], 0), []);
});

test("attentionCounts:只計有 agent 的 blocked 窗格與 active 專案的 blocked 卡", () => {
	const projects = { active: { status: "active" }, archived: { status: "archived" }, pending: { status: "pending" } };
	const store = {
		cards: () => [
			{ projectId: "active", column: "blocked" },
			{ projectId: "active", column: "blocked" },
			{ projectId: "active", column: "running" },
			{ projectId: "active", column: "done" },
			{ projectId: "archived", column: "blocked" },
			{ projectId: "pending", column: "blocked" },
			{ projectId: "missing", column: "blocked" },
		],
		project: (id) => projects[id],
	};
	assert.deepEqual(attentionCounts(store, [
		pane("blocked"),
		pane("blocked", { pane_id: "p2", agent: "pi" }),
		pane("blocked", { pane_id: "p3", agent: undefined }),
		pane("working", { pane_id: "p4" }),
		pane("idle", { pane_id: "p5" }),
		pane(undefined, { pane_id: "p6" }),
	]), { waiting: 2, blocked: 2 });
});
