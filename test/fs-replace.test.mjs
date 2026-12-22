import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileBusyError, replaceFile } from "../src/fs-replace.ts";

const failure = (code) => Object.assign(new Error(`fixture ${code}`), { code });

test("replaceFile:EPERM 或 EACCES 前兩次失敗後成功", async () => {
	for (const code of ["EPERM", "EACCES"]) {
		let attempts = 0;
		const waits = [];
		await replaceFile("fixture.tmp", "fixture.docx", {
			rename(tmp, abs) {
				assert.equal(tmp, "fixture.tmp");
				assert.equal(abs, "fixture.docx");
				if (++attempts <= 2) throw failure(code);
			},
			wait: async (ms) => { waits.push(ms); },
		});
		assert.equal(attempts, 3);
		assert.deepEqual(waits, [20, 40]);
	}
});

test("replaceFile:持續 EBUSY 在五次重試後丟 FileBusyError 並保留原始錯誤", async () => {
	let attempts = 0;
	const waits = [];
	const error = failure("EBUSY");
	await assert.rejects(replaceFile("fixture.tmp", "fixture.pdf", {
		rename() { attempts++; throw error; },
		wait: async (ms) => { waits.push(ms); },
	}), (caught) => {
		assert.ok(caught instanceof FileBusyError);
		assert.equal(caught.name, "FileBusyError");
		assert.equal(caught.code, "EBUSY");
		assert.equal(caught.cause, error);
		return true;
	});
	assert.equal(attempts, 6);
	assert.deepEqual(waits, [20, 40, 80, 160, 320]);
	assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 1000);
});

test("replaceFile:ENOENT 與其他錯誤立刻拋出且不等待", async () => {
	for (const error of [failure("ENOENT"), failure("ENOSPC"), new Error("fixture unknown error")]) {
		let attempts = 0;
		await assert.rejects(replaceFile("fixture.tmp", "fixture.docx", {
			rename() { attempts++; throw error; },
			wait: async () => assert.fail("非鎖檔錯誤不應重試"),
		}), (caught) => caught === error);
		assert.equal(attempts, 1);
	}
});

test("WebDAV HTTP:GET 後 PUT 成功;持續 EPERM 回雙語 423、刪暫存並保留原檔", { timeout: 15000 }, async (t) => {
	const home = mkdtempSync(join(tmpdir(), "steward-fs-replace-"));
	const data = join(home, "data"), root = join(home, "project");
	mkdirSync(data);
	mkdirSync(root);
	const keys = ["HOME", "USERPROFILE", "STEWARD_DATA_DIR", "XDG_CONFIG_HOME", "APPDATA"];
	const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	Object.assign(process.env, { HOME: home, USERPROFILE: home, STEWARD_DATA_DIR: data, XDG_CONFIG_HOME: home, APPDATA: home });
	writeFileSync(join(data, "settings.json"), JSON.stringify({ ui: { lang: "zh-TW" }, access: { tailscale: { enabled: false } }, setupDone: true }));
	let server, mock;
	t.after(async () => {
		mock?.mock.restore();
		syncBuiltinESMExports();
		try {
			if (server) {
				server.closeAllConnections();
				await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
			}
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(home, { recursive: true, force: true });
		}
	});
	const { Store } = await import("../src/store.ts");
	const { handleDav, officeLink } = await import("../src/office-dav.ts");
	const { updateSettings } = await import("../src/settings.ts");
	const store = new Store(join(data, "state.json"));
	const project = store.addProject({ root, name: "Office fixture", kind: "project", status: "active", private: false });
	const abs = join(root, "example.docx");
	writeFileSync(abs, "original Office fixture");
	const token = officeLink(project, "example.docx");
	server = createServer((req, res) => {
		handleDav(req, res, store).then((handled) => {
			if (!handled) { res.writeHead(404); res.end(); }
		}).catch((error) => {
			if (!res.headersSent) res.writeHead(500);
			res.end(String(error));
		});
	});
	await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
	const { port } = server.address();
	assert.ok(![8791, 8792, 8793].includes(port));
	const url = `http://127.0.0.1:${port}/dav/${token}/example.docx`;
	const request = (init = {}) => fetch(url, { ...init, headers: { connection: "close" }, signal: AbortSignal.timeout(5000) });
	const get = await request();
	assert.equal(get.status, 200);
	assert.equal(await get.text(), "original Office fixture");
	const put = await request({ method: "PUT", body: "updated Office fixture" });
	assert.equal(put.status, 204, await put.text());
	assert.equal(readFileSync(abs, "utf8"), "updated Office fixture");
	assert.equal(existsSync(`${abs}.steward-tmp`), false);

	const rename = fs.renameSync;
	let attempts = 0;
	mock = t.mock.method(fs, "renameSync", (tmp, destination) => {
		if (String(tmp).endsWith(".steward-tmp")) {
			assert.equal(destination, `${String(tmp).slice(0, -".steward-tmp".length)}`);
			assert.equal(readFileSync(tmp, "utf8"), "must not replace original");
			attempts++;
			throw failure("EPERM");
		}
		return rename(tmp, destination);
	});
	syncBuiltinESMExports();
	for (const [lang, expected] of [
		["zh-TW", "檔案正被其他程式開著,請關閉後再試"],
		["en", "The file is open in another program. Close it and try again."],
	]) {
		updateSettings({ ui: { lang } });
		const response = await request({ method: "PUT", body: "must not replace original" });
		const text = await response.text();
		assert.equal(response.status, 423, text);
		assert.equal(text, expected);
		assert.equal(existsSync(`${abs}.steward-tmp`), false);
		assert.equal(readFileSync(abs, "utf8"), "updated Office fixture");
	}
	assert.equal(attempts, 12);
});
