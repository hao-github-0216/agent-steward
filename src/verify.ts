// 唯讀統計最近的 commit 有沒有標註驗證方式。
import { execFileSync } from "node:child_process";

export interface VerifyStats {
	head: string;
	total: number;
	verified: number;
	none: number;
	missing: number;
	at: string;
}

export function verifyStats(root: string, n = 20): VerifyStats | undefined {
	const git = (...args: string[]) => execFileSync("git", args, {
		cwd: root, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
	});
	try {
		const head = git("rev-parse", "HEAD").trim();
		// 專案是大 repo 底下的子資料夾時,只算動到這個資料夾的 commit
		const sub = git("rev-parse", "--show-prefix").trim() ? ["--", "."] : [];
		const log = git("log", "--no-merges", "-n", String(Math.max(1, Math.min(20, Math.floor(n)))), "--format=%H%x00%(trailers:key=Verified-by,valueonly,separator=%x1f)%x1e", head, ...sub);
		const commits = log.split("\x1e").map((entry) => entry.trim()).filter(Boolean);
		if (!commits.length) return undefined;
		const stats: VerifyStats = { head, total: commits.length, verified: 0, none: 0, missing: 0, at: new Date().toISOString() };
		for (const commit of commits) {
			const values = commit.slice(commit.indexOf("\0") + 1).split("\x1f").map((value) => value.trim()).filter(Boolean);
			if (!values.length) stats.missing++;
			else if (values.some((value) => !/^none/i.test(value))) stats.verified++;
			else stats.none++;
		}
		return stats;
	} catch { return undefined; }
}
