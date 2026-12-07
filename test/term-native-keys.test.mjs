import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const start = html.indexOf("const softKbdOpen =");
const end = html.indexOf("/** 終端機載入時會自己聚焦", start);
assert.ok(start > 0 && end > start, "terminal key controller source seam");

function setup({ native = true, inApp = true } = {}) {
	const inputs = [], pastes = [], messages = [], images = [], toasts = [], listeners = new Map();
	let now = 1000, vibrations = 0;
	const classes = new Map();
	const buttons = new Map(["ctrl", "alt"].map((k) => [k, {
		classList: { toggle: (name, value) => classes.set(`${k}:${name}`, value) },
	}]));
	const bar = {
		querySelector: (selector) => buttons.get(selector.match(/data-k=(\w+)/)?.[1]),
		addEventListener: (type, handler) => listeners.set(type, handler),
		contains: () => true,
	};
	const panel = { hidden: true };
	const doc = { activeElement: null };
	const textarea = { ownerDocument: doc, inputMode: "none", blur() { doc.activeElement = null; this.inputMode = "none"; } };
	const core = { triggerDataEvent: (data) => inputs.push(data) };
	const terminal = {
		textarea, modes: {}, _core: { coreService: core },
		input: (data, userInput) => core.triggerDataEvent(data, userInput),
		paste: (text) => pastes.push(text),
		focus: () => { doc.activeElement = textarea; },
	};
	let context;
	const nodes = {
		tkeys: bar, tpanel: panel,
		fontUp: { click: () => context.fontSize++ },
		fontDown: { click: () => context.fontSize-- },
	};
	context = vm.createContext({
		$: (id) => nodes[id], xterm: () => terminal,
		inApp: () => inApp, toApp: (message) => messages.push({ ...message }),
		touchDevice: true, performance: { now: () => now },
		document: { addEventListener() {} },
		navigator: { vibrate: () => vibrations++ },
		setTimeout: () => 1, setInterval: () => 1, clearTimeout() {}, clearInterval() {},
		pasteImages: (t, files) => { assert.equal(t, terminal); images.push(...files); },
		toast: (message) => toasts.push(message), tr: (key, values) => values ? `${key}:${values.n}` : key,
		fontSize: 14, atob, File, Uint8Array,
	});
	context.window = context;
	context.stewardNativeKeys = native;
	vm.runInContext(html.slice(start, end), context, { filename: "terminal-key-controller.js" });
	const run = (source) => vm.runInContext(source, context);
	const pointer = (k) => {
		const button = { dataset: { k }, classList: { add() {}, remove() {} } };
		button.closest = (selector) => selector === "button[data-k]" || selector === "button" ? button : null;
		listeners.get("pointerdown")({ target: button, clientX: 100, clientY: 100 });
		listeners.get("pointerup")({});
		listeners.get("click")({ target: button });
	};
	return { run, inputs, pastes, messages, images, toasts, classes, textarea, terminal, pointer,
		advance: (ms) => { now += ms; }, vibrations: () => vibrations };
}

test("native send uses the existing terminal sequences", () => {
	const s = setup();
	s.run('termKeys.send("up"); termKeys.send("enter"); termKeys.send("stab"); termKeys.send("ctrlc")');
	assert.deepEqual(s.inputs, ["\x1b[A", "\r", "\x1b[Z", "\x03"]);
	s.terminal.modes.applicationCursorKeysMode = true;
	s.run('termKeys.send("left")');
	assert.equal(s.inputs.at(-1), "\x1bOD");
});

test("Ctrl applies once to t:/ and is consumed before the following character", () => {
	const s = setup();
	s.run('termKeys.mod("ctrl"); termKeys.send("t:/")');
	assert.equal(s.run("tmods.ctrl"), 0);
	s.run('termKeys.send("t:c")');
	assert.deepEqual(s.inputs, ["/", "c"]);
	assert.deepEqual(s.messages.at(-1), { type: "termMods", ctrl: 0, alt: 0 });
});

test("double-tapping Ctrl locks it until another tap", () => {
	const s = setup();
	s.run('termKeys.mod("ctrl")');
	s.advance(399);
	s.run('termKeys.mod("ctrl"); termKeys.send("t:/"); termKeys.send("t:c"); termKeys.send("t:c")');
	assert.equal(s.run("tmods.ctrl"), 2);
	assert.equal(s.classes.get("ctrl:lock"), true);
	assert.deepEqual(s.inputs, ["/", "\x03", "\x03"]);
	s.run('termKeys.mod("ctrl"); termKeys.send("t:c")');
	assert.equal(s.run("tmods.ctrl"), 0);
	assert.equal(s.inputs.at(-1), "c");
});

test("a second tap after 400 ms switches the modifier off instead of locking", () => {
	const s = setup();
	s.run('termKeys.mod("alt")');
	s.advance(400);
	s.run('termKeys.mod("alt")');
	assert.equal(s.run("tmods.alt"), 0);
});

test("herdr and closeTab send their unmodified Ctrl+B sequences", () => {
	const s = setup();
	s.run('termKeys.mod("alt"); termKeys.herdr("n"); termKeys.closeTab()');
	assert.deepEqual(s.inputs, ["\x02n", "\x02X"]);
	assert.equal(s.run("tmods.alt"), 1);
});

test("renderMods reports native modifier state only inside the App", () => {
	for (const options of [{ native: true, inApp: true }, { native: false, inApp: true }, { native: true, inApp: false }]) {
		const s = setup(options);
		s.run('termKeys.mod("ctrl"); termKeys.mod("alt")');
		assert.equal(s.messages.length, options.native && options.inApp ? 2 : 0);
		if (s.messages.length) assert.deepEqual(s.messages.at(-1), { type: "termMods", ctrl: 1, alt: 1 });
	}
});

test("soft-keyboard input consumes a one-shot modifier and reports the updated state", () => {
	const s = setup();
	s.run('hookTermMods(xterm()); termKeys.mod("ctrl")');
	s.terminal._core.coreService.triggerDataEvent("c", true);
	s.terminal._core.coreService.triggerDataEvent("c", true);
	assert.deepEqual(s.inputs, ["\x03", "c"]);
	assert.deepEqual(s.messages.at(-1), { type: "termMods", ctrl: 0, alt: 0 });
});

test("native paste sends text without applying modifiers, and decodes image bytes", async () => {
	const s = setup();
	s.run('termKeys.mod("ctrl"); termKeys.paste("hello \\\"world\\\"\\n")');
	assert.deepEqual(s.pastes, ['hello "world"\n']);
	assert.equal(s.run("tmods.ctrl"), 1);
	s.run('termKeys.pasteImage("AAEC/w==", "image/png")');
	assert.equal(s.images.length, 1);
	assert.equal(s.images[0].type, "image/png");
	assert.deepEqual([...new Uint8Array(await s.images[0].arrayBuffer())], [0, 1, 2, 255]);
});

test("native font and keyboard methods use the existing controls", () => {
	const s = setup();
	s.run("termKeys.font(1); termKeys.font(-1)");
	assert.deepEqual(s.toasts, ["字體 {n}:15", "字體 {n}:14"]);
	// 原生按鈕叫不出網頁鍵盤:只把輸入框設成可打字並提示,不自己聚焦
	assert.equal(s.run("termKeys.kbd()"), true);
	assert.equal(s.textarea.inputMode, "text");
	assert.equal(s.textarea.ownerDocument.activeElement, null);
	assert.equal(s.toasts.at(-1), "點一下終端機叫出鍵盤");
	// 已經聚焦(但鍵盤沒開)時先移開,下一次點終端機才會跳出鍵盤
	s.terminal.focus(); s.textarea.inputMode = "none";
	assert.equal(s.run("termKeys.kbd()"), true);
	assert.equal(s.textarea.ownerDocument.activeElement, null);
	assert.equal(s.textarea.inputMode, "text");
	// 使用者點了終端機、鍵盤打開後,再按一次就收起
	s.terminal.focus();
	assert.equal(s.run("termKeys.kbd()"), false);
	assert.equal(s.textarea.inputMode, "none");
});

test("browser pointer handlers keep shared modifiers, key output, and haptic feedback", () => {
	const s = setup({ native: false });
	s.pointer("ctrl");
	s.pointer("ctrl");
	s.pointer("up");
	s.pointer("t:c");
	assert.deepEqual(s.inputs, ["\x1b[1;5A", "\x03"]);
	assert.equal(s.run("tmods.ctrl"), 2);
	assert.equal(s.vibrations(), 4);
	assert.deepEqual(s.messages, []);
});

test("the native flag hides only the web key bar and restores terminal and banner space", () => {
	assert.match(html, /if \(window\.stewardNativeKeys\) document\.documentElement\.classList\.add\("nativekeys"\)/);
	assert.match(html, /html\.nativekeys \.tkeys \{ display: none !important; \}/);
	assert.match(html, /html\.nativekeys body\.term #term \{ height: 100%; \}/);
	assert.match(html, /html\.nativekeys body\.term #banners \{ bottom: 16px; \}/);
});
