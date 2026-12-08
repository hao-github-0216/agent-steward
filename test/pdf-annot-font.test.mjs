import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as PDFLib from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { getDocumentProxy } from "unpdf";
import { applyAnnotations } from "../web/pdf-annot.js";

const { PDFDocument, PDFName, PDFArray, PDFDict, PDFRawStream, PDFHexString, PDFString, PDFNumber, decodePDFRawStream } = PDFLib;
const name = (value) => PDFName.of(value);
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEElEQVR4nGP4z8DwHwohFABFzAf5Zsv/OQAAAABJRU5ErkJggg==";
const fontPath = [
	process.env.STEWARD_TEST_CJK_FONT,
	"/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
	"/usr/share/fonts/truetype/noto/NotoSansTC-Regular.ttf",
	"/usr/share/fonts/opentype/noto/NotoSansCJKtc-Regular.otf",
	"/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf",
	"/usr/share/fonts/noto-cjk/NotoSansCJKtc-Regular.otf",
].find((path) => path && existsSync(path));
let fontBytes;
async function cjkOptions(t) {
	if (!fontPath) { t.skip("找不到中文字型"); return; }
	fontBytes ||= readFile(fontPath).then((bytes) => new Uint8Array(bytes));
	return { fontkit, cjkFont: await fontBytes };
}
async function fixture() {
	const doc = await PDFDocument.create();
	doc.addPage([300, 180]);
	return doc.save({ useObjectStreams: false });
}
const operation = (changes = {}) => ({ op: "add", page: 0, type: "freetext", rect: [20, 50, 280, 140], text: "中文標註 English\n第二行繁體中文", fontSize: 12, color: [0.2, 0.5, 1], png, ...changes });
const annotation = (doc, index = 0) => doc.getPage(0).node.lookup(name("Annots"), PDFArray).lookup(index, PDFDict);
const appearance = (annot) => annot.lookup(name("AP"), PDFDict).lookup(name("N"), PDFRawStream);
const commands = (ap) => Buffer.from(decodePDFRawStream(ap).decode()).toString();
const embeddedFonts = (doc) => doc.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFDict && ["FontFile", "FontFile2", "FontFile3"].some((key) => obj.has(name(key))));

test("中文 FreeText 用壓縮向量路徑繪製，沒有圖片或嵌入字型", async (t) => {
	const opts = await cjkOptions(t);
	if (!opts) return;
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [operation()], opts));
	const annot = annotation(doc), ap = appearance(annot), resources = ap.dict.lookup(name("Resources"), PDFDict);
	assert.equal(ap.dict.lookup(name("Filter")).toString(), "/FlateDecode");
	assert.ok(!resources.has(name("XObject")));
	assert.equal(embeddedFonts(doc).length, 0);
	assert.match(commands(ap), /\n[^\n]+ m\n/);
	assert.match(commands(ap), /\nf\n/);
	assert.doesNotMatch(commands(ap), /\bDo\b|\bTj\b/);
	assert.equal(annot.lookup(name("DA"), PDFString).decodeText(), "/Helv 12 Tf 0.2 0.5 1 rg");
	const background = resources.lookup(name("ExtGState"), PDFDict).lookup(name("BG"), PDFDict);
	assert.equal(background.lookup(name("ca"), PDFNumber).asNumber(), 0.8);
	assert.match(commands(ap), /q \/BG gs 1 1 1 rg 20 50 260 90 re f Q/);
	assert.match(commands(ap), /0\.5 w 20\.25 50\.25 259\.5 89\.5 re S/);
});

test("向量路徑 FreeText 在 Contents 及 unpdf 中保留中文原文", async (t) => {
	const opts = await cjkOptions(t);
	if (!opts) return;
	const op = operation();
	const bytes = await applyAnnotations(PDFLib, await fixture(), [op], opts);
	assert.equal(annotation(await PDFDocument.load(bytes)).lookup(name("Contents"), PDFHexString).decodeText(), op.text);
	const proxy = await getDocumentProxy(bytes.slice());
	try {
		const page = await proxy.getPage(1);
		const [annot] = await page.getAnnotations();
		assert.equal(annot.contentsObj.str, op.text);
		assert.equal(annot.defaultAppearanceData.fontSize, 12);
		assert.ok((await page.getOperatorList()).fnArray.length > 0);
	} finally { await proxy.loadingTask.destroy(); }
});

test("50 字中文文字框的壓縮外觀小於 150 KB", async (t) => {
	const opts = await cjkOptions(t);
	if (!opts) return;
	const text = Array.from({ length: 50 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [operation({ text })], opts));
	const ap = appearance(annotation(doc));
	assert.match(commands(ap), /\nf\n/);
	assert.ok(ap.getContents().length < 150_000, `${ap.getContents().length} bytes`);
});

test("不傳字型時中文 FreeText 仍用 PNG 後備", async () => {
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [operation()]));
	const ap = appearance(annotation(doc));
	const image = ap.dict.lookup(name("Resources"), PDFDict).lookup(name("XObject"), PDFDict).lookup(name("Im1"), PDFRawStream);
	assert.equal(image.dict.lookup(name("Subtype")).toString(), "/Image");
	assert.match(commands(ap), /\/Im1 Do/);
});

test("純英文 FreeText 有字型時也畫成向量路徑，跟中文用同一套字形", async (t) => {
	const opts = await cjkOptions(t);
	if (!opts) return;
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [operation({ text: "Plain English\nSecond line" })], opts));
	const ap = appearance(annotation(doc)), resources = ap.dict.lookup(name("Resources"), PDFDict);
	assert.ok(!resources.has(name("XObject")));
	assert.equal(embeddedFonts(doc).length, 0);
	assert.match(commands(ap), /\nf\n/);
	assert.doesNotMatch(commands(ap), /\bTj\b/);
});

test("沒有字型也沒有 PNG 時，純英文 FreeText 用 Helvetica", async () => {
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [operation({ text: "Plain English\nSecond line", png: undefined })]));
	const ap = appearance(annotation(doc)), resources = ap.dict.lookup(name("Resources"), PDFDict);
	assert.ok(resources.lookup(name("Font"), PDFDict).has(name("Helv")));
	assert.ok(!resources.has(name("XObject")));
	assert.equal(embeddedFonts(doc).length, 0);
	assert.match(commands(ap), /\/Helv 12 Tf/);
	assert.equal((commands(ap).match(/ Tj/g) || []).length, 2);
});

test("字型無法讀取時仍可用 PNG 存檔", async () => {
	const opts = { fontkit, cjkFont: new Uint8Array([1, 2, 3]) };
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [operation()], opts));
	assert.match(commands(appearance(annotation(doc))), /\/Im1 Do/);
});

test("中文字型缺少 emoji 時仍可存檔並保留原文", async (t) => {
	const opts = await cjkOptions(t);
	if (!opts) return;
	const op = operation({ text: "中文🙂🚀標註" });
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [op], opts));
	assert.equal(annotation(doc).lookup(name("Contents"), PDFHexString).decodeText(), op.text);
	assert.match(commands(appearance(annotation(doc))), /\nf\n/);
});

test("中文向量路徑依字型寬度換行，左上內距 2pt，行高為字級的 1.2 倍", async (t) => {
	const opts = await cjkOptions(t);
	if (!opts) return;
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [operation({ text: "中文標註", rect: [10, 10, 38, 110] })], opts));
	const transforms = [...commands(appearance(annotation(doc))).matchAll(/^q ([\d.]+) 0 0 ([\d.]+) ([-\d.]+) ([-\d.]+) cm$/gm)];
	assert.equal(transforms.length, 4);
	assert.deepEqual(transforms.map((m) => m.slice(3).map(Number)), [[12, 96], [24, 96], [12, 81.6], [24, 81.6]]);
});

test("同一份 PDF 的多個中文標註只讀取一次字型，接受 ArrayBuffer", async (t) => {
	const opts = await cjkOptions(t);
	if (!opts) return;
	let loads = 0;
	const options = { fontkit: { create(data) { loads++; return fontkit.create(data); } }, cjkFont: opts.cjkFont.slice().buffer };
	const doc = await PDFDocument.load(await applyAnnotations(PDFLib, await fixture(), [operation(), operation({ text: "另一個中文標註" })], options));
	assert.equal(loads, 1);
	for (const i of [0, 1]) assert.match(commands(appearance(annotation(doc, i))), /\nf\n/);
});
