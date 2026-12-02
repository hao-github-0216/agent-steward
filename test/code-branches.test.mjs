import "./helpers/git-isolation.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "steward-data-"));
process.env.STEWARD_DATA_DIR = data;
const { gitAction } = await import("../src/code.ts");
after(() => rmSync(data, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const proj = (root) => ({ id: "x", root, name: "x", kind: "project", status: "active", private: false });

function fixture(t) {
	const base = realpathSync.native(mkdtempSync(join(tmpdir(), "steward-code-branches-")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const origin = join(base, "origin.git");
	const work = join(base, "work");
	const root = join(base, "clone");
	mkdirSync(origin);
	git(origin, "init", "--bare", "-q", "-b", "main");
	mkdirSync(work);
	git(work, "init", "-q", "-b", "main");
	git(work, "config", "user.email", "t@t");
	git(work, "config", "user.name", "t");
	writeFileSync(join(work, "file.txt"), "init\n");
	git(work, "add", "file.txt");
	git(work, "commit", "-qm", "init");
	git(work, "remote", "add", "origin", origin);
	git(work, "push", "-q", "-u", "origin", "main");
	git(work, "branch", "alice/sandbox");
	git(work, "push", "-q", "origin", "alice/sandbox");
	git(base, "clone", "-q", origin, root);
	git(root, "branch", "team/foo");
	return { root, p: proj(root) };
}

test("分支清單略過遠端 HEAD,區分本機與遠端分支", async (t) => {
	const { root, p } = fixture(t);
	assert.equal(git(root, "symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/main");
	const branches = await gitAction(p, "branches", {});
	assert.ok(!branches.some((b) => b.name === "origin" || b.name.endsWith("/HEAD")));
	assert.equal(branches.find((b) => b.name === "team/foo")?.remote, false);
	const main = branches.find((b) => b.name === "main");
	assert.equal(main?.current, true);
	assert.equal(main?.upstream, "origin/main");
	const sandbox = branches.find((b) => b.name === "origin/alice/sandbox");
	assert.equal(sandbox?.remote, true);
	assert.equal(sandbox?.current, false);
	assert.equal(sandbox?.localName, "alice/sandbox");
	assert.equal(sandbox?.hasLocal, false);
	assert.equal(branches.find((b) => b.name === "origin/main")?.hasLocal, true);
});

for (const track of [true, "1", "true"]) {
	test(`追蹤遠端分支並切換:track=${JSON.stringify(track)}`, async (t) => {
		const { root, p } = fixture(t);
		await gitAction(p, "checkout", { branch: "origin/alice/sandbox", track });
		assert.equal(git(root, "branch", "--show-current"), "alice/sandbox");
		assert.equal(git(root, "rev-parse", "--abbrev-ref", "alice/sandbox@{upstream}"), "origin/alice/sandbox");
		const branches = await gitAction(p, "branches", {});
		assert.equal(branches.find((b) => b.name === "origin/alice/sandbox")?.hasLocal, true);
	});
}

test("追蹤不存在的遠端分支回傳 400", async (t) => {
	const { root, p } = fixture(t);
	await assert.rejects(gitAction(p, "checkout", { branch: "origin/nope", track: true }), (e) => e.status === 400);
	assert.equal(git(root, "branch", "--show-current"), "main");
});
