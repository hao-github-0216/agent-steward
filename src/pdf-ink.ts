import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as PDFLib from "pdf-lib";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFObjectCopier, PDFRawStream, PDFRef, PDFStream, PDFString } from "pdf-lib";
import { applyAnnotations } from "../web/pdf-annot.js";

export interface InkStamp {
	ref: string;
	page: number;
	pageBox: { x: number; y: number; width: number; height: number };
	rect: number[];
	ak: string;
	akHash: string;
}

export interface InkRun {
	rgb: [number, number, number];
	alpha: number;
	width: number;
	points: number[];
	clip?: number;
}

export interface InkVectorItem {
	ref: string;
	akHash: string;
	clip?: number[][];
	runs: InkRun[];
}

const name = PDFName.of;
const hash = (ak: string) => createHash("sha256").update(ak).digest("hex").slice(0, 16);
// AKAnnotationV2 可能長達數十萬字;pdf-lib 的 decodeText 會用展開參數轉字串而爆堆疊,所以直接取位元組
const text = (value: unknown): string | undefined => value instanceof PDFString || value instanceof PDFHexString ? Buffer.from(value.asBytes()).toString("latin1") : undefined;

// 已轉成向量的記號放在外觀(AP /N)的 Form XObject 裡。Apple 標示會比對標註本身的欄位，
// 多了不認識的欄位就把手寫當成圖片、不能再編輯，所以記號不能放在標註上。
const appearance = (annotation: PDFDict) => {
	const ap = annotation.lookup(name("AP"));
	const normal = ap instanceof PDFDict ? ap.lookup(name("N")) : undefined;
	return normal instanceof PDFStream ? normal : undefined;
};
const vectorMarker = (annotation: PDFDict) => text(appearance(annotation)?.dict.lookup(name("StewardVector"))) ?? text(annotation.lookup(name("StewardVector")));

function stamps(doc: PDFDocument): { item: InkStamp; annotation: PDFDict }[] {
	const result: { item: InkStamp; annotation: PDFDict }[] = [];
	for (const [pageIndex, page] of doc.getPages().entries()) {
		const annotations = page.node.lookup(name("Annots"));
		if (!(annotations instanceof PDFArray)) continue;
		for (let i = 0; i < annotations.size(); i++) {
			const ref = annotations.get(i);
			if (!(ref instanceof PDFRef)) continue;
			const annotation = doc.context.lookup(ref);
			if (!(annotation instanceof PDFDict) || annotation.lookup(name("Subtype")) !== name("Stamp")) continue;
			const extras = annotation.lookup(name("AAPL:AKExtras"));
			if (!(extras instanceof PDFDict)) continue;
			const ak = text(extras.lookup(name("AAPL:AKAnnotationV2")));
			const rectArray = annotation.lookup(name("Rect"));
			if (!ak || !(rectArray instanceof PDFArray) || rectArray.size() !== 4) continue;
			const rect = rectArray.asArray().map((v) => doc.context.lookup(v));
			if (!rect.every((v) => v instanceof PDFNumber && Number.isFinite(v.asNumber()))) continue;
			result.push({
				item: {
					ref: `${ref.objectNumber} ${ref.generationNumber}`, page: pageIndex + 1,
					pageBox: page.getMediaBox(), rect: (rect as PDFNumber[]).map((v) => v.asNumber()), ak, akHash: hash(ak),
				},
				annotation,
			});
		}
	}
	return result;
}

function legacyAnnotations(doc: PDFDocument) {
	const result: { annotation: PDFDict; ref: PDFRef; page: number }[] = [];
	for (const [page, sheet] of doc.getPages().entries()) {
		const annotations = sheet.node.lookup(name("Annots"));
		if (!(annotations instanceof PDFArray)) continue;
		for (const ref of annotations.asArray()) {
			if (!(ref instanceof PDFRef)) continue;
			const annotation = doc.context.lookup(ref);
			if (!(annotation instanceof PDFDict) || annotation.lookup(name("Subtype")) !== name("FreeText") || text(annotation.lookup(name("T"))) !== "Agent Steward") continue;
			const ap = annotation.lookup(name("AP"));
			const normal = ap instanceof PDFDict ? ap.lookup(name("N")) : undefined;
			const resources = normal instanceof PDFRawStream ? normal.dict.lookup(name("Resources")) : undefined;
			const xobjects = resources instanceof PDFDict ? resources.lookup(name("XObject")) : undefined;
			if (!(xobjects instanceof PDFDict)) continue;
			if (xobjects.values().some((value) => {
				const object = doc.context.lookup(value);
				return object instanceof PDFRawStream && object.dict.lookup(name("Subtype")) === name("Image");
			})) result.push({ annotation, ref, page });
		}
	}
	return result;
}

export async function listInkStamps(bytes: Uint8Array): Promise<{ items: InkStamp[]; legacyText: number }> {
	const doc = await PDFDocument.load(bytes, { updateMetadata: false });
	return {
		items: stamps(doc).filter(({ item, annotation }) => vectorMarker(annotation) !== item.akHash).map(({ item }) => item),
		legacyText: legacyAnnotations(doc).length,
	};
}

const CJK_FONT_URL = "https://fonts.gstatic.com/s/notosanstc/v40/-nFuOG829Oofr2wohFbTp9ifNAn722rq0MXz76Cy_Co.ttf";
let fontPromise: Promise<Uint8Array | null> | undefined;
export function loadInkFont(): Promise<Uint8Array | null> {
	return fontPromise ??= (async () => {
		const { DATA_DIR } = await import("./settings.ts");
		const directory = join(DATA_DIR, "fonts"), file = join(directory, "NotoSansTC.ttf"), tmp = `${file}.tmp-${process.pid}`;
		try {
			try { return new Uint8Array(await readFile(file)); } catch { /* 首次使用時下載固定字型。 */ }
			const response = await fetch(CJK_FONT_URL, { signal: AbortSignal.timeout(30_000), redirect: "error" });
			if (!response.ok) return null;
			const bytes = new Uint8Array(await response.arrayBuffer());
			await mkdir(directory, { recursive: true });
			await writeFile(tmp, bytes);
			await rename(tmp, file);
			return bytes;
		} catch { return null; }
		finally { await unlink(tmp).catch(() => {}); }
	})();
}

interface TextOutlineOptions {
	fontkit?: { create(data: Uint8Array): unknown } | null;
	cjkFont?: Uint8Array | ArrayBuffer | null;
}

export async function outlineLegacyText(bytes: Uint8Array, { fontkit, cjkFont }: TextOutlineOptions): Promise<{ bytes: Uint8Array; replaced: number }> {
	if (!fontkit || !cjkFont) return { bytes, replaced: 0 };
	const doc = await PDFDocument.load(bytes, { updateMetadata: false });
	const legacy = legacyAnnotations(doc);
	if (!legacy.length) return { bytes, replaced: 0 };
	let font;
	try { font = fontkit.create(cjkFont instanceof Uint8Array ? cjkFont : new Uint8Array(cjkFont)); }
	catch { return { bytes, replaced: 0 }; }
	const decoded = (value: unknown) => value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : "";
	const numeric = "([-+]?(?:\\d+\\.?\\d*|\\.\\d+))";
	const ops = legacy.map(({ annotation, ref, page }) => {
		const da = decoded(annotation.lookup(name("DA")));
		const sizes = [...da.matchAll(new RegExp(`${numeric}\\s+Tf\\b`, "g"))];
		const size = Number(sizes.at(-1)?.[1]);
		let color = [0, 0, 0];
		const colors = new RegExp(`${numeric}(?:\\s+${numeric})?(?:\\s+${numeric})?(?:\\s+${numeric})?\\s+(rg|g|k)\\b`, "g");
		for (const match of da.matchAll(colors)) {
			const values = match.slice(1, 5).filter((value) => value !== undefined).map(Number);
			if ((match[5] === "rg" && values.length === 3) || (match[5] === "g" && values.length === 1) || (match[5] === "k" && values.length === 4)) color = values;
		}
		return { op: "update", ref: `${ref.objectNumber}R${ref.generationNumber || ""}`, page, type: "freetext",
			text: decoded(annotation.lookup(name("Contents"))), fontSize: Number.isFinite(size) && size > 0 ? size : 12, color };
	});
	const updated = await PDFDocument.load(await applyAnnotations(PDFLib, bytes, ops, { fontkit: { create: () => font }, cjkFont }), { updateMetadata: false });
	const copier = PDFObjectCopier.for(updated.context, doc.context);
	let replaced = 0;
	for (const { annotation, ref } of legacy) {
		const changed = updated.context.lookup(ref, PDFDict);
		const ap = changed.lookup(name("AP"), PDFDict);
		const normal = ap.lookup(name("N"));
		if (!(normal instanceof PDFRawStream) || normal.dict.lookup(name("Filter")) !== name("FlateDecode")) continue;
		// 只取共用流程產生的外觀，原標註的內容、日期與其他鍵保持原樣。
		annotation.set(name("AP"), copier.copy(ap));
		replaced++;
	}
	return { bytes: replaced ? await doc.save() : bytes, replaced };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const coordinates = (value: unknown, min: number): value is number[] => Array.isArray(value) && value.length >= min && value.length % 2 === 0 && value.every(finite);

function validItem(item: InkVectorItem): boolean {
	if (!item || !Array.isArray(item.runs) || !item.runs.length) return false;
	if (item.clip !== undefined && (!Array.isArray(item.clip) || !item.clip.every((poly) => coordinates(poly, 6)))) return false;
	return item.runs.every((run) => run && Array.isArray(run.rgb) && run.rgb.length === 3 && run.rgb.every((v) => finite(v) && v >= 0 && v <= 1)
		&& finite(run.alpha) && run.alpha >= 0 && run.alpha <= 1 && finite(run.width) && run.width >= 0 && coordinates(run.points, 2)
		&& (run.clip === undefined || (Number.isInteger(run.clip) && run.clip >= 0 && !!item.clip?.[run.clip])));
}

// PDF numbers use decimal notation, including for very small or large coordinates.
const number = (value: number) => PDFNumber.of(value).toString();
function path(points: number[]): string {
	const commands = [`${number(points[0])} ${number(points[1])} m`];
	for (let i = 2; i < points.length; i += 2) commands.push(`${number(points[i])} ${number(points[i + 1])} l`);
	return commands.join("\n");
}

export async function vectorizeInkStamps(bytes: Uint8Array, items: InkVectorItem[]): Promise<{ bytes: Uint8Array; replaced: number }> {
	const doc = await PDFDocument.load(bytes, { updateMetadata: false });
	const all = stamps(doc);
	const byRef = new Map(all.map((stamp) => [stamp.item.ref, stamp]));
	let replaced = 0;
	// 舊版把記號寫在標註本身，Apple 標示因此不能再編輯：搬進外觀裡
	for (const { annotation } of all) {
		const legacy = annotation.lookup(name("StewardVector"));
		if (legacy === undefined) continue;
		const form = appearance(annotation);
		if (form && text(legacy)) form.dict.set(name("StewardVector"), PDFString.of(text(legacy)!));
		annotation.delete(name("StewardVector"));
		replaced++;
	}
	for (const item of items) {
		const stamp = byRef.get(item?.ref);
		if (!stamp || stamp.item.akHash !== item.akHash || !validItem(item)) continue;
		const { annotation } = stamp;
		if (vectorMarker(annotation) === item.akHash) continue;
		const states = doc.context.obj({});
		const alphas = new Map<number, string>();
		const commands = ["1 J 1 j"];
		for (const run of item.runs) {
			commands.push("q");
			if (run.clip !== undefined) commands.push(path(item.clip![run.clip]), "h W n");
			if (run.alpha < 1) {
				let key = alphas.get(run.alpha);
				if (!key) {
					key = `GS${alphas.size}`;
					alphas.set(run.alpha, key);
					states.set(name(key), doc.context.obj({ Type: "ExtGState", CA: run.alpha }));
				}
				commands.push(`/${key} gs`);
			}
			commands.push(`${run.rgb.map(number).join(" ")} RG`, `${number(run.width)} w`, path(run.points));
			if (run.points.length === 2) commands.push(`${number(run.points[0])} ${number(run.points[1])} l`);
			commands.push("S", "Q");
		}
		const form = doc.context.flateStream(commands.join("\n") + "\n", {
			Type: "XObject", Subtype: "Form", FormType: 1, BBox: stamp.item.rect, Matrix: [1, 0, 0, 1, 0, 0],
			Resources: alphas.size ? { ExtGState: states } : {}, StewardVector: PDFString.of(item.akHash),
		});
		annotation.set(name("AP"), doc.context.obj({ N: doc.context.register(form) }));
		replaced++;
	}
	return { bytes: replaced ? await doc.save() : bytes, replaced };
}
