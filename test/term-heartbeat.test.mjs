import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const en = JSON.parse(readFileSync(new URL("../web/i18n/en.json", import.meta.url), "utf8"));
function slice(from, to) {
	const start = html.indexOf(from), end = html.indexOf(to, start);
	assert.ok(start > 0 && end > start, `source seam: ${from}`);
	return html.slice(start + from.length, end);
}
const source = slice("// ---------- 終端機心跳與連線品質 ----------", "// ---------- 終端機心跳與連線品質結束 ----------");
const clipboard = slice("// ---------- 終端機輸出與剪貼簿掛鉤 ----------", "// ---------- 終端機輸出與剪貼簿掛鉤結束 ----------");
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function setup({ info = { termHeartbeat: true, client: { via: "local" }, peer: null }, lang = "zh" } = {}) {
	let now = 100000, nextTimer = 0, terminal;
	const timers = new Map(), docEvents = new Map(), winEvents = new Map();
	const inputs = [], reloads = [], keys = [], logs = [], requests = [];
	let response = { ok: true, info, fail: false };
	const classes = new Set(["term"]);
	const netq = { hidden: true, dataset: {}, title: "", innerHTML: "" };
	const frame = { contentWindow: null };
	Object.defineProperty(frame, "src", { get: () => reloads.at(-1)?.src || "", set: (src) => reloads.push({ src, at: now }) });
	const listen = (events) => (name, fn) => { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); };
	const doc = { hidden: false, body: { classList: { contains: (name) => classes.has(name) } }, addEventListener: listen(docEvents) };
	const timer = (fn, ms, interval = 0) => { const id = ++nextTimer; timers.set(id, { fn, at: now + ms, interval }); return id; };
	class FakeDate extends Date { static now() { return now; } }
	class FakeEvent { constructor(type, opts = {}) { this.type = type; Object.assign(this, opts); } }
	const context = vm.createContext({
		$: (id) => ({ term: frame, netq })[id], xterm: () => terminal,
		document: doc, navigator: { onLine: true, userAgent: "test", platform: "test" }, location: { protocol: "https:", host: "test" },
		addEventListener: listen(winEvents), Date: FakeDate, performance: { now: () => now }, KeyboardEvent: FakeEvent,
		setTimeout: (fn, ms) => timer(fn, ms), clearTimeout: (id) => timers.delete(id),
		setInterval: (fn, ms) => timer(fn, ms, ms), clearInterval: (id) => timers.delete(id),
		fetch: async (url, options) => {
			assert.equal(url, "/api/connection"); requests.push({ url, options, at: now });
			if (response.fail) throw new Error("offline");
			const r = response;
			return { ok: r.ok, json: async () => r.info };
		},
		tr: (key, values = {}) => (lang === "en" ? en[key] ?? key : key).replace(/\{([^{}]+)\}/g, (m, k) => values[k] ?? m),
		esc: (s) => String(s).replace(/[&<>\"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]),
		clog: (event, detail = {}) => logs.push({ event, ...detail }),
		fontSize: 15, termSpace: null, perf: { termBytes: 0, wheel: 0, wheelPx: 0 },
		hookTermMods() {}, applyFont() {}, hookTouchScroll() {}, blurTermOnTouch() {}, pollTerminalCurrent() {}, resetViewport() {},
	});
	context.window = context;
	const replaceTerminal = () => {
		const handlers = new Map(), styles = new Map();
		terminal = {
			element: { children: [] }, options: { fontSize: 15 },
			textarea: { dispatchEvent: (ev) => keys.push(ev) }, handlers,
			parser: { registerOscHandler: (id, fn) => { assert.ok(!handlers.has(id)); handlers.set(id, fn); } },
			input: (data, userInput) => inputs.push({ data, userInput }), onResize() {}, write() {}, onData() {},
		};
		frame.contentWindow = {
			term: terminal, Event: FakeEvent, navigator: {}, dispatchEvent() {},
			document: {
				getElementById: (id) => styles.get(id), createElement: () => ({}),
				head: { appendChild: (node) => styles.set(node.id, node) }, addEventListener() {},
			},
		};
		return terminal;
	};
	replaceTerminal();
	vm.runInContext(source + "\n" + clipboard, context, { filename: "term-heartbeat-controller.js" });
	context.hookClipboard();
	const run = (code) => vm.runInContext(code, context);
	const advance = async (ms) => {
		const target = now + ms;
		await flush();
		while (true) {
			const due = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
			if (!due) break;
			const [id, t] = due; now = t.at;
			if (t.interval) t.at += t.interval; else timers.delete(id);
			t.fn(); await flush();
		}
		now = target; await flush();
	};
	const pong = (data, t = terminal) => t.handlers.get(7777)(data);
	const lastId = () => inputs.at(-1).data.match(/steward-ping;([0-9]+)\x07$/)[1];
	const measure = async (ms) => {
		const p = run("termPing(5000)"); await advance(ms);
		assert.equal(pong(`steward-pong;${lastId()}`), true); await flush();
		return p;
	};
	return {
		run, advance, inputs, reloads, keys, logs, requests, doc, netq, context, pong, lastId, measure, replaceTerminal,
		get terminal() { return terminal; },
		read: () => run("readTermConnection()"),
		respond: (info, options = {}) => { response = { ok: true, info, fail: false, ...options }; },
		emitDoc: (name) => { for (const fn of docEvents.get(name) || []) fn(); },
		emitWindow: (name) => { for (const fn of winEvents.get(name) || []) fn(); },
		mode: (on) => { const wasTerm = classes.has("term"); if (on) classes.add("term"); else classes.delete("term"); context.termNetMode(on, wasTerm); },
		text: () => netq.innerHTML.replace(/<[^>]*>/g, ""),
	};
}

test("only an explicit termHeartbeat:true response enables terminal input", async () => {
	const s = setup();
	assert.equal(await s.run("termPing(3000)"), null);
	for (const info of [null, {}, { termHeartbeat: false }, { termHeartbeat: 1 }, { termHeartbeat: "true" }]) {
		s.respond(info); await s.read();
		assert.equal(await s.run("termPing(3000)"), null);
	}
	assert.deepEqual(s.inputs, []);
});

test("failed or non-OK connection requests disable a previously supported heartbeat", async () => {
	for (const options of [{ fail: true }, { ok: false }]) {
		const s = setup(); await s.read();
		s.respond({ termHeartbeat: true }, options); await s.read();
		assert.equal(await s.run("termPing(3000)"), null);
		assert.deepEqual(s.inputs, []);
		s.emitWindow("pageshow"); await s.advance(3300);
		assert.equal(s.inputs.length, 0); assert.equal(s.reloads.length, 0);
	}
});

test("ping uses the exact OSC protocol, increasing decimal IDs, and non-user input", async () => {
	const s = setup(); await s.read();
	const p = s.run("termPing(3000)");
	assert.deepEqual(s.inputs, [{ data: "\x1b]7777;steward-ping;1\x07", userInput: false }]);
	assert.equal(s.run("termPing(3000)"), p, "overlapping callers share one ping");
	await s.advance(123);
	assert.equal(s.pong("steward-pong;1"), true);
	assert.equal(await p, 123);
	assert.deepEqual(s.logs.filter((x) => x.event === "term-ping"), [{ event: "term-ping", ms: 123, ok: true }]);
	const next = s.run("termPing(3000)");
	assert.equal(s.inputs.at(-1).data, "\x1b]7777;steward-ping;2\x07");
	assert.match(s.lastId(), /^[0-9]{1,16}$/);
	s.pong("steward-pong;2"); assert.equal(await next, 0);
	await s.advance(3000);
	assert.equal(s.logs.filter((x) => x.event === "term-ping").length, 2, "resolved ping timers are cleared");
});

test("unmatched or malformed OSC data is consumed; a timed-out ping returns null", async () => {
	const s = setup(); await s.read();
	const p = s.run("termPing(3000)");
	for (const data of ["steward-pong;2", "steward-pong;1;extra", "steward-pong;0001", "steward-pong;12345678901234567", "unrelated"]) assert.equal(s.pong(data), true);
	await s.advance(2999);
	assert.equal(s.run("termNet.pending.id"), "1");
	await s.advance(1); assert.equal(await p, null);
	assert.deepEqual(s.logs.filter((x) => x.event === "term-ping"), [{ event: "term-ping", ms: null, ok: false }]);
	assert.equal(s.pong("steward-pong;1"), true);
	assert.equal(s.logs.filter((x) => x.event === "term-ping").length, 1);
});

test("hookClipboard reattaches OSC 7777 on a new xterm and ignores pongs from the old one", async () => {
	const s = setup(); await s.read();
	const old = s.terminal, first = s.run("termPing(3000)");
	s.replaceTerminal();
	const second = s.run("termPing(3000)");
	assert.equal(await first, null);
	assert.ok(s.terminal.handlers.has(7777));
	assert.equal(s.pong("steward-pong;2", old), true);
	assert.equal(s.run("termNet.pending.id"), "2");
	assert.equal(s.pong("steward-pong;1"), true);
	assert.equal(s.run("termNet.pending.id"), "2");
	await s.advance(75); s.pong("steward-pong;2");
	assert.equal(await second, 75);
});

for (const event of ["visibilitychange", "pageshow", "online"]) {
	test(`${event}: foreground ping waits 300ms, reloads after 3s, and observes a 10s cooldown`, async () => {
		const s = setup(); await s.read();
		const emit = () => event === "visibilitychange" ? s.emitDoc(event) : s.emitWindow(event);
		emit(); assert.equal(s.requests.length, 2, "connection info is requested immediately");
		await s.advance(299); assert.equal(s.inputs.length, 0);
		await s.advance(1); assert.equal(s.inputs.length, 1);
		await s.advance(2999); assert.equal(s.reloads.length, 0);
		await s.advance(1); assert.equal(s.reloads.length, 1);
		assert.equal(s.reloads[0].src, "/terminal/"); assert.equal(s.text(), "重新連線中…");
		assert.deepEqual(s.logs.filter((x) => x.event === "term-reload"), [{ event: "term-reload", why: "foreground" }]);
		emit(); emit(); await s.advance(3300);
		assert.equal(s.reloads.length, 1, "no repeated reload within 10 seconds");
		await s.advance(6700); emit(); await s.advance(3300);
		assert.equal(s.reloads.length, 2, "reload is allowed after the cooldown");
	});
}

test("foreground events share one heartbeat check and a pong prevents a reload", async () => {
	const s = setup(); await s.read();
	s.emitWindow("pageshow"); s.emitWindow("online"); s.emitDoc("visibilitychange");
	await s.advance(300); assert.equal(s.inputs.length, 1);
	await s.advance(90); s.pong(`steward-pong;${s.lastId()}`); await flush();
	await s.advance(3000);
	assert.equal(s.reloads.length, 0); assert.equal(s.text(), "90ms");
});

test("Press Enter screens use the existing reconnect path without sending heartbeat input", async () => {
	for (const supported of [true, false]) {
		const s = setup({ info: { termHeartbeat: supported } }); await s.read();
		s.terminal.element.children = [{ textContent: "Press ⏎ to Reconnect" }];
		s.emitWindow("online"); await s.advance(400);
		assert.equal(s.inputs.length, 0); assert.ok(s.keys.length > 0);
		assert.equal(s.keys[0].key, "Enter"); assert.equal(s.keys[0].keyCode, 13);
		assert.equal(s.reloads.length, 0);
	}
});

test("periodic heartbeats reload only after two consecutive 5s timeouts", async () => {
	const s = setup(); await s.read();
	await s.advance(15000); assert.equal(s.inputs.length, 1); assert.equal(s.reloads.length, 0);
	await s.advance(4999); assert.equal(s.reloads.length, 0);
	await s.advance(1); assert.equal(s.reloads.length, 0); assert.equal(s.netq.dataset.quality, "bad");
	await s.advance(10000); assert.equal(s.inputs.length, 2);
	await s.advance(5000); assert.equal(s.reloads.length, 1);
	assert.deepEqual(s.logs.filter((x) => x.event === "term-reload"), [{ event: "term-reload", why: "heartbeat" }]);
});

test("a successful periodic ping resets consecutive failures", async () => {
	const s = setup(); await s.read();
	await s.advance(20000);
	await s.advance(10000); await s.advance(100); s.pong(`steward-pong;${s.lastId()}`); await flush();
	assert.equal(s.run("termNet.misses"), 0); assert.equal(s.text(), "100ms");
	await s.advance(19900); assert.equal(s.reloads.length, 0);
	assert.equal(s.run("termNet.misses"), 1);
});

test("periodic pings require visible terminal mode, network access, and server support", async () => {
	for (const gate of ["hidden", "mode", "offline", "unsupported"]) {
		const s = setup(); await s.read();
		if (gate === "hidden") s.doc.hidden = true;
		if (gate === "mode") s.mode(false);
		if (gate === "offline") s.context.navigator.onLine = false;
		if (gate === "unsupported") { s.respond({}); await s.read(); }
		await s.advance(60000);
		assert.equal(s.inputs.length, 0, gate); assert.equal(s.reloads.length, 0, gate);
	}
});

test("hiding cancels an in-flight ping; returning starts a fresh foreground check", async () => {
	const s = setup(); await s.read();
	await s.advance(15000); assert.equal(s.inputs.length, 1);
	s.doc.hidden = true; s.emitDoc("visibilitychange");
	s.doc.hidden = false; s.emitDoc("visibilitychange");
	await s.advance(300); assert.equal(s.inputs.length, 2);
	await s.advance(60); s.pong(`steward-pong;${s.lastId()}`); await flush();
	await s.advance(5000);
	assert.equal(s.reloads.length, 0); assert.equal(s.text(), "60ms");
});

test("foreground checks replace a periodic ping instead of waiting for its longer timeout", async () => {
	const s = setup(); await s.read();
	await s.advance(15000); assert.equal(s.inputs.length, 1);
	s.emitWindow("online"); await s.advance(300); assert.equal(s.inputs.length, 2);
	await s.advance(3000); assert.equal(s.reloads.length, 1);
});

test("connection info refreshes on mode entry and every visible 30 seconds", async () => {
	const s = setup();
	s.mode(false); s.mode(true); await flush(); assert.equal(s.requests.length, 1);
	await s.advance(30000); assert.equal(s.requests.length, 2);
	s.doc.hidden = true; s.emitDoc("visibilitychange"); await s.advance(30000);
	assert.equal(s.requests.length, 2);
	s.doc.hidden = false; s.emitDoc("visibilitychange"); assert.equal(s.requests.length, 3);
	assert.ok(s.requests.every((r) => r.options.cache === "no-store"));
	assert.match(html, /window\.termNetMode\?\.\(term, wasTerm\)/);
});

for (const [via, peer, expected, quality, title] of [
	["tailscale", { direct: true, relay: null }, "80ms · 直連", "ok", "Tailscale 直連\n終端機來回延遲 80ms"],
	["tailscale", { direct: false, relay: "hkg" }, "80ms · 中繼 hkg", "warn", "目前經 Tailscale 中繼伺服器(hkg)轉送,延遲較高。換一個網路(例如從 Wi-Fi 換成行動網路)或關掉其他 VPN,常能打通直連。\n終端機來回延遲 80ms"],
	["tailscale", { direct: false, relay: null }, "80ms · 中繼", "warn", "目前經 Tailscale 中繼伺服器轉送,延遲較高。換一個網路(例如從 Wi-Fi 換成行動網路)或關掉其他 VPN,常能打通直連。\n終端機來回延遲 80ms"],
	["local", { direct: false, relay: "hkg" }, "80ms", "ok", "終端機來回延遲 80ms"],
	["other", null, "80ms", "ok", "終端機來回延遲 80ms"],
]) {
	test(`connection quality text and tooltip: ${via}, ${JSON.stringify(peer)}`, async () => {
		const s = setup({ info: { termHeartbeat: true, client: { via }, peer } }); await s.read();
		assert.equal(await s.measure(80), 80);
		assert.equal(s.text(), expected); assert.equal(s.netq.dataset.quality, quality);
		assert.equal(s.netq.title, title); assert.equal(s.netq.hidden, false);
	});
}

test("latency thresholds, a failed heartbeat, and recovery update the quality dot", async () => {
	const s = setup(); await s.read();
	assert.equal(s.netq.hidden, true);
	for (const [ms, quality] of [[149, "ok"], [150, "warn"], [400, "warn"], [401, "bad"]]) {
		await s.measure(ms); assert.equal(s.netq.dataset.quality, quality);
	}
	const p = s.run("termPing(5000)"); await s.advance(5000); assert.equal(await p, null);
	assert.equal(s.netq.dataset.quality, "bad");
	await s.measure(40); assert.equal(s.netq.dataset.quality, "ok");
});

test("reconnection status clears after the new terminal answers a heartbeat", async () => {
	const s = setup(); await s.read(); s.run('reloadTerm("foreground")');
	assert.equal(s.text(), "重新連線中…"); assert.equal(s.netq.title, "重新連線中…");
	s.replaceTerminal(); s.run("hookClipboard()"); await s.advance(300);
	assert.equal(s.inputs.length, 1);
	await s.advance(55); s.pong(`steward-pong;${s.lastId()}`); await flush();
	assert.equal(s.text(), "55ms"); assert.equal(s.netq.dataset.quality, "ok");
});

test("quality strings are translated, relay labels are escaped, and narrow screens hide route/state text", async () => {
	const s = setup({ lang: "en", info: { termHeartbeat: true, client: { via: "tailscale" }, peer: { direct: false, relay: "hkg" } } }); await s.read();
	await s.measure(70); assert.equal(s.text(), "70ms · Relay hkg");
	assert.match(s.netq.title, /Tailscale relay server \(hkg\)/);
	assert.match(s.netq.title, /Terminal round-trip latency: 70ms/);
	s.respond({ termHeartbeat: true, client: { via: "tailscale" }, peer: { direct: false, relay: "<hkg>" } }); await s.read();
	assert.match(s.netq.innerHTML, /&lt;hkg&gt;/); assert.ok(!s.netq.innerHTML.includes("<hkg>"));
	s.run('reloadTerm("foreground")'); assert.equal(s.text(), "Reconnecting…");
	const css = html.slice(html.indexOf("@media (max-width: 800px) {\n\t.seg button"));
	assert.match(css.slice(0, css.indexOf("\n}")), /\.netq \.netroute, \.netq \.netstate \{ display: none; \}/);
	s.mode(false); assert.equal(s.netq.hidden, true);
});
