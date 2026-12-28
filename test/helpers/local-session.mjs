import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 用隔離資料目錄的權杖取得本機瀏覽器 cookie,不輸出權杖與票券。 */
export async function localSession(base, dataDir, { headers = {}, fetch: request = globalThis.fetch } = {}) {
	const token = readFileSync(join(dataDir, "local-token"), "utf8").trim();
	const issued = await request(`${base}/api/auth/ticket`, { method: "POST", headers: { connection: "close", "x-steward-local": token, ...headers } });
	assert.equal(issued.status, 200, "本機權杖應能取得票券");
	const { ticket } = await issued.json();
	assert.equal(typeof ticket, "string", "沒設密碼時應發出票券");
	assert.ok(/^[a-f0-9]{64}$/.test(ticket), "票券格式應為 64 個 hex");
	const redeemed = await request(`${base}/api/auth/ticket/redeem`, { method: "POST", headers: { connection: "close", "content-type": "application/json", ...headers }, body: JSON.stringify({ ticket }) });
	assert.equal(redeemed.status, 200, "本機票券應能換取 cookie");
	const cookie = redeemed.headers.get("set-cookie")?.split(";")[0];
	assert.ok(cookie?.startsWith("steward_session="), "兌換應設定登入 cookie");
	return cookie;
}
