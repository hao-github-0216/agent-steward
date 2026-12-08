import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as PDFLib from "pdf-lib";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFString, decodePDFRawStream } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { applyAnnotations } from "../web/pdf-annot.js";
import { listInkStamps, loadInkFont, outlineLegacyText, vectorizeInkStamps } from "../src/pdf-ink.ts";

const dir = mkdtempSync(join(tmpdir(), "steward-pdf-ink-"));
const home = join(dir, "home"), data = join(dir, "data"), root = join(dir, "project");
for (const path of [home, data, root]) mkdirSync(path);
const previous = Object.fromEntries(["HOME", "USERPROFILE", "STEWARD_DATA_DIR"].map((key) => [key, process.env[key]]));
Object.assign(process.env, { HOME: home, USERPROFILE: home, STEWARD_DATA_DIR: data });
writeFileSync(join(data, "settings.json"), JSON.stringify({ ui: { lang: "zh-TW" }, access: { tailscale: { enabled: false } }, setupDone: true }));
after(() => {
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(dir, { recursive: true, force: true });
});
const { CodeError, officeStamp, pdfInkStamps, vectorizePdfInk } = await import("../src/code.ts");
const { officeVersionFile, officeVersions } = await import("../src/office-dav.ts");
const project = { root, id: "pdf-ink", name: "PDF ink", kind: "project", status: "active", private: false };
const name = PDFName.of;
const ak = Buffer.from("synthetic keyed archive, not user data").toString("base64");
const akHash = createHash("sha256").update(ak).digest("hex").slice(0, 16);
const rect = [30, 40, 190, 160];
const run = { rgb: [0.1, 0.2, 0.3], alpha: 1, width: 2.5, points: [40, 50, 75, 95, 180, 150] };

async function fixture(specs = [{}]) {
	const doc = await PDFDocument.create();
	const page = doc.addPage([300, 200]);
	page.setMediaBox(10, 20, 300, 200);
	const refs = [];
	for (const spec of specs) {
		const image = doc.context.register(doc.context.stream(new Uint8Array([0, 0, 0]), {
			Type: "XObject", Subtype: "Image", Width: 1, Height: 1, ColorSpace: "DeviceRGB", BitsPerComponent: 8,
		}));
		const appearance = doc.context.register(doc.context.flateStream("q 160 0 0 120 30 40 cm /Im0 Do Q", {
			Type: "XObject", Subtype: "Form", BBox: rect, Resources: { XObject: { Im0: image } },
		}));
		const annotation = doc.context.obj({
			Type: "Annot", Subtype: spec.subtype ?? "Stamp", Rect: rect, F: 4,
			M: PDFString.of("D:20260101000000Z"), T: PDFString.of("Synthetic test"),
			AP: { N: appearance },
		});
		if (!spec.noExtras) annotation.set(name("AAPL:AKExtras"), doc.context.obj({
			"AAPL:AKAnnotationV2": spec.hex ? PDFHexString.fromText(ak) : PDFString.of(ak),
			"Preserve": PDFHexString.of("00010afffe"), "Other": PDFString.of("unchanged (bytes) \\ value"),
		}));
		if (spec.marker) annotation.set(name("StewardVector"), PDFString.of(spec.marker));
		refs.push(doc.context.register(annotation));
	}
	page.node.set(name("Annots"), doc.context.obj(refs));
	return { bytes: await doc.save(), refs: refs.map((ref) => `${ref.objectNumber} ${ref.generationNumber}`) };
}

async function annotationAt(bytes, index = 0) {
	const doc = await PDFDocument.load(bytes, { updateMetadata: false });
	const annotations = doc.getPage(0).node.lookup(name("Annots"), PDFArray);
	const annotation = annotations.lookup(index, PDFDict);
	return { doc, annotation };
}

function appearance(annotation) {
	const form = annotation.lookup(name("AP"), PDFDict).lookup(name("N"), PDFRawStream);
	return { form, content: Buffer.from(decodePDFRawStream(form).decode()).toString("ascii") };
}

function preserved(annotation) {
	// Apple 標示會比對標註本身的欄位：除了外觀(AP),其他欄位一個都不能多、不能少、不能變
	return Object.fromEntries(annotation.entries().filter(([key]) => key.toString() !== "/AP")
		.map(([key, value]) => [key.toString(), Buffer.from(value.toString())]));
}

test("lists only Apple Stamp annotations that need vectorization", async () => {
	const { bytes, refs } = await fixture([{}, { subtype: "Ink" }, { subtype: "FreeText" }, { subtype: "Link" }, { noExtras: true }, { marker: akHash }, { marker: "previous-ak-hash", hex: true }]);
	const { items, legacyText } = await listInkStamps(bytes);
	assert.equal(legacyText, 0);
	assert.deepEqual(items.map((item) => item.ref), [refs[0], refs[6]]);
	assert.deepEqual(items[0], { ref: refs[0], page: 1, pageBox: { x: 10, y: 20, width: 300, height: 200 }, rect, ak, akHash });
});

test("replaces image appearance with a compressed vector Form and preserves all other annotation bytes", async () => {
	const { bytes } = await fixture();
	const { items: [item] } = await listInkStamps(bytes);
	const before = await annotationAt(bytes);
	const result = await vectorizeInkStamps(bytes, [{ ref: item.ref, akHash, runs: [run] }]);
	assert.equal(result.replaced, 1);
	const { annotation } = await annotationAt(result.bytes);
	assert.deepEqual(preserved(annotation), preserved(before.annotation));
	assert.deepEqual(annotation.lookup(name("Rect"), PDFArray).asArray().map((v) => v.asNumber()), rect);
	assert.equal(annotation.has(name("StewardVector")), false);
	const { form, content } = appearance(annotation);
	assert.equal(form.dict.lookup(name("StewardVector"), PDFString).decodeText(), akHash);
	assert.equal(form.dict.lookup(name("Subtype")), name("Form"));
	assert.equal(form.dict.lookup(name("Filter")), name("FlateDecode"));
	assert.deepEqual(form.dict.lookup(name("BBox"), PDFArray).asArray().map((v) => v.asNumber()), rect);
	assert.deepEqual(form.dict.lookup(name("Matrix"), PDFArray).asArray().map((v) => v.asNumber()), [1, 0, 0, 1, 0, 0]);
	assert.equal(form.dict.lookup(name("Resources"), PDFDict).has(name("XObject")), false);
	assert.match(content, /^1 J 1 j\n/);
	assert.match(content, /0\.1 0\.2 0\.3 RG\n2\.5 w\n40 50 m\n75 95 l\n180 150 l\nS\n/);
	assert.doesNotMatch(content, /\bDo\b|\/Image/);
	assert.deepEqual(await listInkStamps(result.bytes), { items: [], legacyText: 0 });
});

test("moves the old annotation-level marker into the appearance so Apple Markup can edit the ink again", async () => {
	const { bytes, refs } = await fixture([{ marker: akHash }, {}]);
	const before = await annotationAt(bytes);
	const result = await vectorizeInkStamps(bytes, []);
	assert.equal(result.replaced, 1);
	const { annotation } = await annotationAt(result.bytes);
	assert.equal(annotation.has(name("StewardVector")), false);
	const beforeFields = preserved(before.annotation);
	delete beforeFields["/StewardVector"];
	assert.deepEqual(preserved(annotation), beforeFields);
	assert.equal(appearance(annotation).form.dict.lookup(name("StewardVector"), PDFString).decodeText(), akHash);
	// 搬完仍算已轉換，只剩沒轉過的那一個
	assert.deepEqual((await listInkStamps(result.bytes)).items.map((v) => v.ref), [refs[1]]);
	// 再跑一次沒有東西要搬，不重寫檔案
	const again = await vectorizeInkStamps(result.bytes, []);
	assert.equal(again.replaced, 0);
	assert.equal(again.bytes, result.bytes);
});

test("skips stale hashes, missing references and references that are no longer Stamp", async () => {
	const { bytes, refs } = await fixture([{}, { subtype: "FreeText" }]);
	const result = await vectorizeInkStamps(bytes, [
		{ ref: refs[0], akHash: "stale", runs: [run] },
		{ ref: "999999 0", akHash, runs: [run] },
		{ ref: refs[1], akHash, runs: [run] },
	]);
	assert.equal(result.replaced, 0);
	assert.equal(result.bytes, bytes);
	assert.equal((await listInkStamps(result.bytes)).items.length, 1);
});

test("one stale item does not prevent a matching item from being replaced", async () => {
	const { bytes, refs } = await fixture([{}, {}]);
	const result = await vectorizeInkStamps(bytes, [
		{ ref: refs[0], akHash: "stale", runs: [run] },
		{ ref: refs[1], akHash, runs: [run] },
	]);
	assert.equal(result.replaced, 1);
	assert.deepEqual((await listInkStamps(result.bytes)).items.map((v) => v.ref), [refs[0]]);
});

test("uses ExtGState for translucent runs and restores alpha before opaque runs", async () => {
	const { bytes, refs } = await fixture();
	const result = await vectorizeInkStamps(bytes, [{ ref: refs[0], akHash, runs: [{ ...run, alpha: 0.4 }, run, { ...run, alpha: 0.4 }] }]);
	const { annotation } = await annotationAt(result.bytes);
	const { form, content } = appearance(annotation);
	const states = form.dict.lookup(name("Resources"), PDFDict).lookup(name("ExtGState"), PDFDict);
	assert.equal(states.keys().length, 1);
	assert.equal(states.lookup(name("GS0"), PDFDict).lookup(name("CA")).asNumber(), 0.4);
	assert.equal(content.match(/\/GS0 gs/g).length, 2);
	assert.equal(content.match(/^q$/gm).length, 3);
	assert.equal(content.match(/^Q$/gm).length, 3);
	assert.match(content, /S\nQ\nq\n0\.1 0\.2 0\.3 RG/);
});

test("wraps a clipped run in a closed polygon and keeps a single point visible", async () => {
	const { bytes, refs } = await fixture();
	const result = await vectorizeInkStamps(bytes, [{ ref: refs[0], akHash, clip: [[30, 40, 190, 40, 190, 160, 30, 160]], runs: [{ ...run, clip: 0, points: [50.25, 60.75] }] }]);
	const { content } = appearance((await annotationAt(result.bytes)).annotation);
	assert.match(content, /q\n30 40 m\n190 40 l\n190 160 l\n30 160 l\nh W n\n/);
	assert.match(content, /50\.25 60\.75 m\n50\.25 60\.75 l\nS\nQ/);
});

test("a repeated conversion is a no-op, and an Apple edit becomes pending again", async () => {
	const { bytes, refs } = await fixture();
	const input = { ref: refs[0], akHash, runs: [run] };
	const first = await vectorizeInkStamps(bytes, [input]);
	const second = await vectorizeInkStamps(first.bytes, [input]);
	assert.equal(second.replaced, 0);
	assert.equal(second.bytes, first.bytes);
	const { doc, annotation } = await annotationAt(first.bytes);
	annotation.lookup(name("AAPL:AKExtras"), PDFDict).set(name("AAPL:AKAnnotationV2"), PDFString.of(ak + "changed"));
	const { items } = await listInkStamps(await doc.save());
	assert.equal(items.length, 1);
	assert.notEqual(items[0].akHash, akHash);
});

test("invalid or empty geometry does not replace the image appearance", async () => {
	const { bytes, refs } = await fixture();
	for (const runs of [[], [{ ...run, width: -1 }], [{ ...run, points: [0, NaN] }], [{ ...run, rgb: ["0", 0, 0] }], [{ ...run, clip: 0 }]]) {
		const result = await vectorizeInkStamps(bytes, [{ ref: refs[0], akHash, runs }]);
		assert.equal(result.replaced, 0);
		assert.equal(result.bytes, bytes);
	}
});

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEElEQVR4nGP4z8DwHwohFABFzAf5Zsv/OQAAAABJRU5ErkJggg==";
const fontPath = [process.env.STEWARD_TEST_CJK_FONT, "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
	"/usr/share/fonts/truetype/noto/NotoSansTC-Regular.ttf", "/usr/share/fonts/opentype/noto/NotoSansCJKtc-Regular.otf",
	"/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf", "/usr/share/fonts/noto-cjk/NotoSansCJKtc-Regular.otf",
].find((path) => path && existsSync(path));
function cjkOptions(t) {
	if (!fontPath) { t.skip("找不到中文字型"); return; }
	return { fontkit, cjkFont: new Uint8Array(readFileSync(fontPath)) };
}
async function legacyFixture(base) {
	base ??= (await fixture([])).bytes;
	return applyAnnotations(PDFLib, base, [{ op: "add", page: 0, type: "freetext", rect,
		text: "中文標註 English\n第二行", fontSize: 14, color: [0.3, 0.4, 0.5], png }]);
}

test("legacy FreeText is outlined through the shared renderer without changing annotation metadata", async (t) => {
	const options = cjkOptions(t);
	if (!options) return;
	const bytes = await legacyFixture();
	assert.deepEqual(await listInkStamps(bytes), { items: [], legacyText: 1 });
	const before = (await annotationAt(bytes)).annotation;
	const result = await outlineLegacyText(bytes, options);
	assert.equal(result.replaced, 1);
	const after = (await annotationAt(result.bytes)).annotation;
	assert.deepEqual(preserved(after), preserved(before));
	const { form, content } = appearance(after);
	assert.equal(form.dict.lookup(name("Resources"), PDFDict).has(name("XObject")), false);
	assert.match(content, /\nf\n/);
	assert.match(content, /0\.3 0\.4 0\.5 rg/);
	assert.match(content, /\/Helv 14 Tf/);
	assert.doesNotMatch(content, /\bDo\b|\bTj\b/);
	assert.deepEqual(await listInkStamps(result.bytes), { items: [], legacyText: 0 });
	const second = await outlineLegacyText(result.bytes, options);
	assert.equal(second.replaced, 0);
	assert.equal(second.bytes, result.bytes);
});

test("FreeText from another author and an already-vector FreeText remain untouched", async (t) => {
	const options = cjkOptions(t);
	if (!options) return;
	const original = await legacyFixture();
	const { doc, annotation } = await annotationAt(original);
	annotation.set(name("T"), PDFString.of("Another PDF app"));
	const other = await doc.save();
	assert.deepEqual(await listInkStamps(other), { items: [], legacyText: 0 });
	const result = await outlineLegacyText(other, options);
	assert.equal(result.replaced, 0);
	assert.equal(result.bytes, other);
	const vector = await applyAnnotations(PDFLib, (await fixture([])).bytes,
		[{ op: "add", page: 0, type: "freetext", rect, text: "中文", fontSize: 12, color: [0, 0, 0] }], options);
	assert.equal((await listInkStamps(vector)).legacyText, 0);
	assert.equal((await outlineLegacyText(vector, options)).replaced, 0);
});

test("legacy text uses DA rather than C, accepts gray/CMYK, and defaults to 12 pt black", async (t) => {
	const options = cjkOptions(t);
	if (!options) return;
	for (const [da, color, size] of [["/Helv 18 Tf 0.6 g", "0.6 0.6 0.6 rg", 18],
		["/Helv 10 Tf 0.1 0.2 0.3 0.4 k", "0.5 0.3999999999999999 0.30000000000000004 rg", 10],
		[null, "0 0 0 rg", 12], ["invalid DA", "0 0 0 rg", 12]]) {
		const { doc, annotation } = await annotationAt(await legacyFixture());
		if (da === null) annotation.delete(name("DA"));
		else annotation.set(name("DA"), PDFString.of(da));
		const bytes = await doc.save();
		const outlined = await outlineLegacyText(bytes, options);
		assert.equal(outlined.replaced, 1);
		const after = (await annotationAt(outlined.bytes)).annotation;
		assert.deepEqual(preserved(after), preserved(annotation));
		const { content } = appearance(after);
		assert.ok(content.includes(color), content.slice(0, 100));
		assert.ok(content.includes(`/Helv ${size} Tf`));
	}
});

test("unavailable or invalid fonts skip text while ink is still converted", async () => {
	const fixtureInk = await fixture();
	const bytes = await legacyFixture(fixtureInk.bytes);
	for (const options of [{ fontkit, cjkFont: null }, { fontkit: null, cjkFont: new Uint8Array([1]) }, { fontkit, cjkFont: new Uint8Array([1, 2, 3]) }]) {
		const result = await outlineLegacyText(bytes, options);
		assert.equal(result.replaced, 0);
		assert.equal(result.bytes, bytes);
	}
	const ink = await vectorizeInkStamps(bytes, [{ ref: fixtureInk.refs[0], akHash, runs: [run] }]);
	const text = await outlineLegacyText(ink.bytes, { fontkit, cjkFont: null });
	assert.equal(ink.replaced, 1);
	assert.equal(text.replaced, 0);
	assert.deepEqual(await listInkStamps(text.bytes), { items: [], legacyText: 1 });
});

test("the server font loader fetches only the fixed URL once and caches the bytes locally", async (t) => {
	const options = cjkOptions(t);
	if (!options) return;
	const fixedURL = "https://fonts.gstatic.com/s/notosanstc/v40/-nFuOG829Oofr2wohFbTp9ifNAn722rq0MXz76Cy_Co.ttf";
	assert.ok(readFileSync(new URL("../web/code.js", import.meta.url), "utf8").includes(`const CJK_FONT_URL = "${fixedURL}"`));
	const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
		assert.equal(url, fixedURL);
		assert.equal(options.redirect, "error");
		assert.ok(options.signal instanceof AbortSignal);
		return new Response(readFileSync(fontPath));
	});
	const [first, second] = await Promise.all([loadInkFont(), loadInkFont()]);
	assert.deepEqual(first, options.cjkFont);
	assert.equal(first, second);
	assert.equal(fetch.mock.callCount(), 1);
	assert.deepEqual(readFileSync(join(data, "fonts", "NotoSansTC.ttf")), Buffer.from(options.cjkFont));
});

test("ink and legacy text conversion share one write and one backup, including text-only requests", async (t) => {
	const options = cjkOptions(t);
	if (!options) return;
	const bytes = await legacyFixture((await fixture()).bytes);
	writeFileSync(join(root, "combined.pdf"), bytes);
	const listed = await pdfInkStamps(project, "combined.pdf");
	assert.equal(listed.legacyText, 1);
	const items = listed.items.map((item) => ({ ref: item.ref, akHash: item.akHash, runs: [run] }));
	const result = await vectorizePdfInk(project, "combined.pdf", listed.hash, items);
	assert.equal(result.replaced, 1);
	assert.equal(result.text, 1);
	assert.equal(officeVersions(project, "combined.pdf").length, 1);
	assert.deepEqual(await listInkStamps(readFileSync(join(root, "combined.pdf"))), { items: [], legacyText: 0 });
	writeFileSync(join(root, "text-only.pdf"), await legacyFixture());
	const only = await pdfInkStamps(project, "text-only.pdf");
	assert.equal(only.items.length, 0);
	assert.equal(only.legacyText, 1);
	const text = await vectorizePdfInk(project, "text-only.pdf", only.hash, []);
	assert.equal(text.replaced, 0);
	assert.equal(text.text, 1);
	assert.equal(officeVersions(project, "text-only.pdf").length, 1);
});

test("file conversion protects hashes, creates a backup, and does not write a no-op", async () => {
	const { bytes } = await fixture();
	const path = join(root, "save.pdf");
	writeFileSync(path, bytes);
	const listed = await pdfInkStamps(project, "save.pdf");
	assert.equal(listed.hash, officeStamp(statSync(path)));
	const items = listed.items.map((item) => ({ ref: item.ref, akHash: item.akHash, runs: [run] }));
	await assert.rejects(vectorizePdfInk(project, "save.pdf", "stale", items), (error) => {
		assert.ok(error instanceof CodeError);
		assert.equal(error.status, 409);
		assert.deepEqual(error.disk, { hash: listed.hash });
		return true;
	});
	assert.equal(officeVersions(project, "save.pdf").length, 0);
	const unchanged = await vectorizePdfInk(project, "save.pdf", listed.hash, [{ ...items[0], akHash: "stale" }]);
	assert.deepEqual(unchanged, { hash: listed.hash, replaced: 0, text: 0 });
	assert.deepEqual(readFileSync(path), Buffer.from(bytes));
	assert.equal(officeVersions(project, "save.pdf").length, 0);
	const saved = await vectorizePdfInk(project, "save.pdf", listed.hash, items);
	assert.equal(saved.replaced, 1);
	assert.equal(saved.hash, officeStamp(statSync(path)));
	const versions = officeVersions(project, "save.pdf");
	assert.equal(versions.length, 1);
	assert.deepEqual(readFileSync(officeVersionFile(project, "save.pdf", versions[0].id)), Buffer.from(bytes));
	assert.deepEqual((await pdfInkStamps(project, "save.pdf")).items, []);
	assert.deepEqual(await vectorizePdfInk(project, "save.pdf", saved.hash, items), { hash: saved.hash, replaced: 0, text: 0 });
	assert.equal(officeVersions(project, "save.pdf").length, 1);
	assert.deepEqual(readdirSync(root).filter((f) => f.includes(".pdfsave-")), []);
});

test("both file operations enforce project paths, PDF extension and LaTeX protection", async () => {
	const { bytes } = await fixture();
	writeFileSync(join(dir, "outside.pdf"), bytes);
	writeFileSync(join(root, "latex.pdf"), bytes);
	writeFileSync(join(root, "latex.tex"), "synthetic source");
	writeFileSync(join(root, "text.txt"), "synthetic text");
	mkdirSync(join(root, "folder.pdf"));
	symlinkSync(join(dir, "outside.pdf"), join(root, "linked.pdf"));
	for (const [rel, status] of [["../outside.pdf", 400], ["linked.pdf", 400], ["text.txt", 400], ["missing.pdf", 404], ["folder.pdf", 400], ["latex.pdf", 403]]) {
		for (const operation of [() => pdfInkStamps(project, rel), () => vectorizePdfInk(project, rel, "stale", [])]) {
			await assert.rejects(operation(), (error) => error instanceof CodeError && error.status === status);
		}
	}
	assert.deepEqual(readFileSync(join(root, "latex.pdf")), Buffer.from(bytes));
});

test("HTTP GET/POST pdf-ink enforce authorization, conflicts and the 8 MB body limit", { timeout: 30_000 }, async () => {
	const { bytes } = await fixture();
	writeFileSync(join(root, "api.pdf"), bytes);
	const serverURL = new URL("../src/server.ts", import.meta.url).href;
	const storeURL = new URL("../src/store.ts", import.meta.url).href;
	const script = `
		import assert from 'node:assert/strict';
		import { createServer } from 'node:net';
		import { readFileSync, writeFileSync } from 'node:fs';
		import { join } from 'node:path';
		import { Readable } from 'node:stream';
		const probe = createServer();
		await new Promise((done, fail) => { probe.once('error', fail); probe.listen(0, '127.0.0.1', done); });
		const port = probe.address().port;
		await new Promise((done) => probe.close(done));
		process.env.STEWARD_PORT = String(port);
		process.env.STEWARD_HOSTS = '127.0.0.1';
		const { Store } = await import(${JSON.stringify(storeURL)});
		const { startServer } = await import(${JSON.stringify(serverURL)});
		const { setPassword } = await import(${JSON.stringify(new URL("../src/terminal-auth.ts", import.meta.url).href)});
		assert.equal(setPassword('', 'synthetic-ink-test-password').ok, true);
		const store = new Store(join(process.env.STEWARD_DATA_DIR, 'ink-api-state.json'));
		const project = store.addProject({ root: ${JSON.stringify(root)}, name: 'Ink API', kind: 'project', status: 'active', private: false });
		const close = startServer(store, {}, {});
		await new Promise((done) => setImmediate(done));
		const endpoint = 'http://127.0.0.1:' + port + '/api/code/' + project.id + '/pdf-ink?';
		const headers = { connection: 'close', 'x-steward-local': readFileSync(join(process.env.STEWARD_DATA_DIR, 'local-token'), 'utf8').trim() };
		const get = async (params = { path: 'api.pdf' }) => {
			const res = await fetch(endpoint + new URLSearchParams(params), { headers, signal: AbortSignal.timeout(5000) });
			return { status: res.status, data: await res.json() };
		};
		const post = async (baseHash, body, extra = {}) => {
			const res = await fetch(endpoint + new URLSearchParams({ path: 'api.pdf', baseHash }), { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(5000), ...extra });
			return { status: res.status, data: await res.json() };
		};
		try {
			assert.equal((await fetch(endpoint + 'path=api.pdf', { headers: { connection: 'close' } })).status, 401);
			const login = await fetch('http://127.0.0.1:' + port + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ password: 'synthetic-ink-test-password' }) });
			assert.equal(login.status, 200);
			headers.cookie = login.headers.get('set-cookie').split(';')[0];
			const listed = await get();
			assert.equal(listed.status, 200);
			assert.equal(listed.data.items.length, 1);
			assert.equal(listed.data.legacyText, 0);
			const items = listed.data.items.map((item) => ({ ref: item.ref, akHash: item.akHash, runs: [${JSON.stringify(run)}] }));
			const conflict = await post('stale', JSON.stringify({ items }));
			assert.equal(conflict.status, 409);
			assert.deepEqual(conflict.data.disk, { hash: listed.data.hash });
			assert.equal((await post(listed.data.hash, '{invalid-json')).status, 400);
			assert.equal((await post(listed.data.hash, '{}')).status, 400);
			const huge = ' '.repeat(8 * 1024 * 1024 + 1);
			assert.equal((await post(listed.data.hash, huge)).status, 413);
			assert.equal((await post(listed.data.hash, Readable.from([huge]), { duplex: 'half' })).status, 413);
			const saved = await post(listed.data.hash, JSON.stringify({ items }));
			assert.equal(saved.status, 200);
			assert.equal(saved.data.replaced, 1);
			assert.equal(saved.data.text, 0);
			const after = await get();
			assert.equal(after.data.hash, saved.data.hash);
			assert.deepEqual(after.data.items, []);
			assert.deepEqual((await post(saved.data.hash, JSON.stringify({ items: [] }))).data, { hash: saved.data.hash, replaced: 0, text: 0 });
			assert.equal((await get({ path: '../outside.pdf' })).status, 400);
			writeFileSync(join(project.root, 'api.tex'), 'synthetic source');
			assert.equal((await get()).status, 403);
			assert.equal((await post(saved.data.hash, JSON.stringify({ items }))).status, 403);
		} finally { await close(); }
		process.exit(0);
	`;
	execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { env: process.env, encoding: "utf8", timeout: 25_000 });
});
