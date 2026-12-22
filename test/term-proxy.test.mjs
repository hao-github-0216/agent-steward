import "./helpers/git-isolation.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { connect, createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { constants, createDeflateRaw, createInflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";
import { bridgeTerminalSocket, deflateMessage, encodeFrame, FrameParser, MessageAssembler, terminalHeartbeat } from "../src/term-proxy.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "steward-term-proxy-"));
Object.assign(process.env, { HOME, USERPROFILE: HOME, STEWARD_DATA_DIR: HOME, XDG_CONFIG_HOME: HOME, APPDATA: HOME });
after(() => rmSync(HOME, { recursive: true, force: true }));
const { DEFAULTS } = await import("../src/settings.ts");
const TAIL = Buffer.from([0, 0, 255, 255]);
const unpack = (payload) => inflateRawSync(Buffer.concat([payload, TAIL]), { finishFlush: constants.Z_SYNC_FLUSH });
const pack = (payload) => deflateRawSync(payload, { finishFlush: constants.Z_SYNC_FLUSH }).subarray(0, -4);

function mailbox() {
	const values = [], waiters = [];
	let error;
	return {
		put(value) { if (waiters.length) waiters.shift().resolve(value); else values.push(value); },
		fail(e) { error = e; for (const w of waiters.splice(0)) w.reject(e); },
		next() {
			if (values.length) return Promise.resolve(values.shift());
			if (error) return Promise.reject(error);
			return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
		},
	};
}

async function within(promise, ms = 5000) {
	let timer;
	try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out")), ms); })]); }
	finally { clearTimeout(timer); }
}

function inflateMessage(stream, payload) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		const data = (chunk) => chunks.push(chunk);
		const error = (e) => { stream.off("data", data); reject(e); };
		stream.on("data", data);
		stream.once("error", error);
		stream.write(Buffer.concat([payload, TAIL]));
		stream.flush(constants.Z_SYNC_FLUSH, () => {
			stream.off("data", data);
			stream.off("error", error);
			resolve(Buffer.concat(chunks));
		});
	});
}

// 端對端的編碼器與讀取器不使用轉接模組的 frame 函式。
function wireFrame(payload, { opcode = 2, fin = true, rsv1 = false, masked = true } = {}) {
	const extra = payload.length < 126 ? 0 : payload.length < 65536 ? 2 : 8;
	const header = Buffer.alloc(2 + extra + (masked ? 4 : 0));
	header[0] = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | opcode;
	header[1] = (masked ? 0x80 : 0) | (extra === 0 ? payload.length : extra === 2 ? 126 : 127);
	if (extra === 2) header.writeUInt16BE(payload.length, 2);
	if (extra === 8) header.writeBigUInt64BE(BigInt(payload.length), 2);
	const body = Buffer.from(payload);
	if (masked) {
		const key = randomBytes(4);
		key.copy(header, header.length - 4);
		for (let i = 0; i < body.length; i++) body[i] ^= key[i % 4];
	}
	return Buffer.concat([header, body]);
}

function readWireFrame(buffer) {
	if (buffer.length < 2) return;
	let size = buffer[1] & 0x7f, offset = 2;
	if (size === 126) {
		if (buffer.length < 4) return;
		size = buffer.readUInt16BE(2); offset = 4;
	} else if (size === 127) {
		if (buffer.length < 10) return;
		size = Number(buffer.readBigUInt64BE(2)); offset = 10;
	}
	const masked = !!(buffer[1] & 0x80);
	const key = masked ? buffer.subarray(offset, offset + 4) : null;
	if (masked) offset += 4;
	if (buffer.length < offset + size) return;
	const payload = Buffer.from(buffer.subarray(offset, offset + size));
	if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= key[i % 4];
	return { opcode: buffer[0] & 15, fin: !!(buffer[0] & 128), rsv1: !!(buffer[0] & 64), masked, payload, size: offset + size };
}

async function listen(t, server) {
	const sockets = new Set();
	server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		if (server.listening) await new Promise((resolve) => server.close(resolve));
	});
	await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
	const { port } = server.address();
	assert.ok(![8791, 8792, 8793].includes(port));
	return port;
}

async function freePort() {
	const server = netServer();
	await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	assert.ok(![8791, 8792, 8793].includes(port));
	return port;
}

async function proxy(t, upstreamPort) {
	const server = httpServer((_, res) => { res.writeHead(404); res.end(); });
	server.on("upgrade", (req, socket, head) => {
		bridgeTerminalSocket(socket, head, connect(upstreamPort, "127.0.0.1"), req, "steward");
	});
	return listen(t, server);
}

async function fakeTtyd(t, onFrame) {
	const received = [], frames = mailbox(), upgrades = mailbox();
	const server = netServer((socket) => {
		let buffer = Buffer.alloc(0), upgraded = false;
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (!upgraded) {
				const end = buffer.indexOf("\r\n\r\n");
				if (end < 0) return;
				const lines = buffer.subarray(0, end).toString().split("\r\n");
				const headers = Object.fromEntries(lines.slice(1).map((line) => { const colon = line.indexOf(":"); return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()]; }));
				upgrades.put(headers);
				const accept = createHash("sha1").update(headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
				socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n");
				socket.write(`Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: tty\r\n\r\n`);
				buffer = buffer.subarray(end + 4);
				upgraded = true;
			}
			for (let frame; (frame = readWireFrame(buffer));) {
				buffer = buffer.subarray(frame.size);
				received.push(frame);
				frames.put(frame);
				if (onFrame) onFrame(frame, socket);
				else if (frame.opcode < 8) socket.write(wireFrame(Buffer.from(frame.payload.toString().repeat(200)), { masked: false }));
			}
		});
	});
	return { port: await listen(t, server), received, frames, upgrades };
}

async function client(t, port, { compression = true, head = Buffer.alloc(0) } = {}) {
	const socket = connect(port, "127.0.0.1"), headers = mailbox(), frames = mailbox();
	t.after(() => socket.destroy());
	let buffer = Buffer.alloc(0), upgraded = false;
	socket.on("error", (e) => { headers.fail(e); frames.fail(e); });
	socket.on("close", () => { const e = new Error("Client closed"); headers.fail(e); frames.fail(e); });
	socket.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		if (!upgraded) {
			const end = buffer.indexOf("\r\n\r\n");
			if (end < 0) return;
			headers.put(buffer.subarray(0, end).toString());
			buffer = buffer.subarray(end + 4);
			upgraded = true;
		}
		for (let frame; (frame = readWireFrame(buffer));) {
			buffer = buffer.subarray(frame.size);
			frames.put(frame);
		}
	});
	await once(socket, "connect");
	const upgrade = ["GET /terminal/ws HTTP/1.1", `Host: 127.0.0.1:${port}`, "Upgrade: websocket", "Connection: Upgrade",
		`Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "Sec-WebSocket-Protocol: tty",
		"Authorization: forged-password", "X-Steward-User: forged-user", "X-Steward-Local: forged-local", "X-Steward-Desktop: forged-desktop", "X-Steward-Custom: forged-custom"];
	if (compression) upgrade.push("Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits");
	socket.write(Buffer.concat([Buffer.from(upgrade.join("\r\n") + "\r\n\r\n"), head]));
	return { socket, headers: await within(headers.next()), next: () => within(frames.next()), send: (payload, options) => socket.write(wireFrame(payload, options)) };
}

test("frame 組裝與逐段解析往返:7/16/64 位元長度、遮罩與多個 frame", () => {
	for (const length of [0, 1, 31, 125, 126, 255, 65535, 65536, 70000]) for (const masked of [false, true]) {
		const payload = Buffer.alloc(length);
		for (let i = 0; i < length; i++) payload[i] = i % 251;
		const encoded = encodeFrame({ opcode: 2, payload, masked });
		assert.equal(encoded[1] & 127, length < 126 ? length : length < 65536 ? 126 : 127);
		const parser = new FrameParser(masked);
		for (let i = 0; i < encoded.length; i += 997) {
			parser.push(encoded.subarray(i, i + 997));
			if (i + 997 < encoded.length) assert.equal(parser.next(), undefined);
		}
		assert.deepEqual(parser.next(), { opcode: 2, payload, masked, fin: true, rsv1: false });
		assert.equal(parser.next(), undefined);
		parser.push(Buffer.concat([encoded, encoded]));
		assert.deepEqual(parser.next().payload, payload);
		assert.deepEqual(parser.next().payload, payload);
		assert.equal(parser.next(), undefined);
	}
});

test("frame 拒絕錯誤遮罩、保留位元、控制 frame 與超過 16MB 的長度", () => {
	for (const encoded of [wireFrame(Buffer.from("x"), { masked: false }), Buffer.from([0xa2, 0x80, 0, 0, 0, 0]), wireFrame(Buffer.alloc(126), { opcode: 9 })]) {
		const parser = new FrameParser(true);
		parser.push(encoded);
		assert.throws(() => parser.next(), (e) => e.code === 1002);
	}
	for (const length of [16n * 1024n * 1024n + 1n, 1n << 63n]) {
		const header = Buffer.alloc(10);
		header[0] = 0x82; header[1] = 0xff; header.writeBigUInt64BE(length, 2);
		const parser = new FrameParser(true);
		parser.push(header);
		assert.throws(() => parser.next(), (e) => e.code === 1009);
	}
});

test("分段訊息組回,中間的控制 frame 不改變資料或壓縮旗標", () => {
	const parser = new FrameParser(false), assembler = new MessageAssembler(true);
	parser.push(Buffer.concat([
		wireFrame(Buffer.from("first"), { masked: false, opcode: 1, fin: false, rsv1: true }),
		wireFrame(Buffer.from("ping"), { masked: false, opcode: 9 }),
		wireFrame(Buffer.from("second"), { masked: false, opcode: 0 }),
	]));
	assert.equal(assembler.push(parser.next()), undefined);
	assert.equal(assembler.push(parser.next()).opcode, 9);
	assert.deepEqual(assembler.push(parser.next()), { opcode: 1, rsv1: true, payload: Buffer.from("firstsecond") });
	assert.throws(() => assembler.push({ opcode: 0, fin: true, rsv1: false, payload: Buffer.alloc(0) }), (e) => e.code === 1002);
});

test("permessage-deflate 多則訊息保留 context,同一個 inflater 依序還原", async (t) => {
	const deflater = createDeflateRaw(), inflater = createInflateRaw();
	t.after(() => { deflater.destroy(); inflater.destroy(); });
	const original = randomBytes(4096);
	const first = await deflateMessage(deflater, original);
	assert.deepEqual(unpack(first), original);
	assert.deepEqual(await inflateMessage(inflater, first), original);
	const second = await deflateMessage(deflater, original);
	assert.ok(second.length < first.length / 3);
	assert.deepEqual(await inflateMessage(inflater, second), original);
	const third = Buffer.from("terminal output ".repeat(300));
	assert.deepEqual(await inflateMessage(inflater, await deflateMessage(deflater, third)), third);
});

test("心跳只接受完整 ttyd INPUT、1 到 16 位數字,不接受前後多餘內容", () => {
	for (const id of ["0", "123", "0000000000000000", "1234567890123456"]) assert.equal(terminalHeartbeat(Buffer.from(`0\x1b]7777;steward-ping;${id}\x07`)), id);
	for (const text of ["0\x1b]7777;steward-ping;\x07", "0\x1b]7777;steward-ping;12345678901234567\x07", "0\x1b]7777;steward-ping;-1\x07",
		"0\x1b]7777;steward-ping;a\x07", "\x1b]7777;steward-ping;123\x07", "0\x1b]7777;steward-pong;123\x07", "x0\x1b]7777;steward-ping;123\x07",
		"0\x1b]7777;steward-ping;123\x07\n", "0\x1b]7777;steward-ping;123\x07x", "0\x1b]7777;steward-ping;１２３\x07"]) assert.equal(terminalHeartbeat(Buffer.from(text)), undefined, JSON.stringify(text));
});

test("假 ttyd 端對端:壓縮、解壓、header 過濾、text/binary 心跳不轉送", { timeout: 15000 }, async (t) => {
	const ttyd = await fakeTtyd(t), port = await proxy(t, ttyd.port), c = await client(t, port);
	assert.match(c.headers, /Sec-WebSocket-Extensions: permessage-deflate; client_no_context_takeover\r?$/im);
	const headers = await ttyd.upgrades.next();
	assert.equal(headers["sec-websocket-extensions"], undefined);
	assert.equal(headers.authorization, undefined);
	assert.deepEqual(Object.keys(headers).filter((key) => key.startsWith("x-steward-")), ["x-steward-user"]);
	assert.equal(headers["x-steward-user"], "steward");
	assert.equal(headers["sec-websocket-protocol"], "tty");
	const inflater = createInflateRaw();
	t.after(() => inflater.destroy());

	c.send(Buffer.from("0xyz"));
	const first = await c.next(), expected = Buffer.from("0xyz".repeat(200));
	assert.equal(first.rsv1, true);
	assert.equal(first.masked, false);
	assert.equal(first.fin, true);
	assert.ok(first.payload.length < expected.length / 3);
	assert.deepEqual(unpack(first.payload), expected);
	assert.deepEqual(await inflateMessage(inflater, first.payload), expected);
	await ttyd.frames.next();

	const input = Buffer.from("0compressed client input".repeat(8));
	c.send(pack(input), { opcode: 1, rsv1: true });
	const forwarded = await ttyd.frames.next();
	assert.deepEqual(forwarded.payload, input);
	assert.equal(forwarded.rsv1, false);
	assert.equal(forwarded.masked, true);
	assert.equal(forwarded.opcode, 1);
	const echoed = await c.next();
	assert.deepEqual(await inflateMessage(inflater, echoed.payload), Buffer.from(input.toString().repeat(200)));

	for (const [id, opcode, compressed] of [["123", 1, false], ["1234567890123456", 2, true]]) {
		const heartbeat = Buffer.from(`0\x1b]7777;steward-ping;${id}\x07`);
		c.send(compressed ? pack(heartbeat) : heartbeat, { opcode, rsv1: compressed });
		const pong = await c.next();
		assert.equal(pong.opcode, 2);
		assert.equal(pong.rsv1, compressed);
		assert.deepEqual(pong.rsv1 ? await inflateMessage(inflater, pong.payload) : pong.payload, Buffer.from(`0\x1b]7777;steward-pong;${id}\x07`));
	}
	c.send(Buffer.from("0barrier"));
	assert.equal((await ttyd.frames.next()).payload.toString(), "0barrier");
	const barrier = await c.next();
	assert.deepEqual(await inflateMessage(inflater, barrier.payload), Buffer.from("0barrier".repeat(200)));
	assert.equal(ttyd.received.length, 3);
});

test("沒有 permessage-deflate:不壓縮,心跳有效,upgrade head 也會解析", { timeout: 10000 }, async (t) => {
	const ttyd = await fakeTtyd(t), port = await proxy(t, ttyd.port);
	const c = await client(t, port, { compression: false, head: wireFrame(Buffer.from("0head")) });
	assert.doesNotMatch(c.headers, /sec-websocket-extensions/i);
	const echoed = await c.next();
	assert.equal(echoed.rsv1, false);
	assert.deepEqual(echoed.payload, Buffer.from("0head".repeat(200)));
	c.send(Buffer.from("0\x1b]7777;steward-ping;123\x07"));
	const pong = await c.next();
	assert.equal(pong.rsv1, false);
	assert.equal(pong.opcode, 2);
	assert.equal(pong.payload.toString(), "0\x1b]7777;steward-pong;123\x07");
	c.send(Buffer.from("0after"));
	await c.next();
	assert.deepEqual(ttyd.received.map((f) => f.payload.toString()), ["0head", "0after"]);
});

test("兩個方向的 continuation 都組成完整訊息,客戶端的 ping/pong 重新加遮罩", { timeout: 10000 }, async (t) => {
	const expected = Buffer.from("0fragmented-output".repeat(200));
	const ttyd = await fakeTtyd(t, (frame, socket) => {
		if (frame.opcode < 8) socket.write(Buffer.concat([
			wireFrame(expected.subarray(0, 23), { masked: false, fin: false }),
			wireFrame(expected.subarray(23), { masked: false, opcode: 0 }),
		]));
	});
	const port = await proxy(t, ttyd.port), c = await client(t, port);
	const input = Buffer.from("0fragmented-client".repeat(20)), compressed = pack(input), middle = Math.floor(compressed.length / 2);
	c.socket.write(Buffer.concat([
		wireFrame(compressed.subarray(0, middle), { fin: false, rsv1: true }),
		wireFrame(Buffer.from("ping"), { opcode: 9 }),
		wireFrame(Buffer.from("pong"), { opcode: 10 }),
		wireFrame(compressed.subarray(middle), { opcode: 0 }),
	]));
	for (const opcode of [9, 10, 2]) {
		const frame = await ttyd.frames.next();
		assert.equal(frame.opcode, opcode);
		assert.equal(frame.masked, true);
		assert.equal(frame.rsv1, false);
		if (opcode === 2) assert.deepEqual(frame.payload, input);
	}
	const echoed = await c.next();
	assert.equal(echoed.fin, true);
	assert.equal(echoed.rsv1, true);
	assert.deepEqual(unpack(echoed.payload), expected);
});

test("控制 frame 與非同步壓縮資料共用送出佇列,close 前不插隊", { timeout: 10000 }, async (t) => {
	const a = Buffer.from("0first-output".repeat(1000)), b = Buffer.from("0second-output".repeat(1000)), code = Buffer.from([3, 232]);
	const ttyd = await fakeTtyd(t, (_, socket) => socket.write(Buffer.concat([
		wireFrame(a, { masked: false }), wireFrame(Buffer.from("ping"), { masked: false, opcode: 9 }),
		wireFrame(b, { masked: false }), wireFrame(Buffer.from("pong"), { masked: false, opcode: 10 }), wireFrame(code, { masked: false, opcode: 8 }),
	])));
	const port = await proxy(t, ttyd.port), c = await client(t, port), inflater = createInflateRaw();
	t.after(() => inflater.destroy());
	c.send(Buffer.from("0burst"));
	for (const [opcode, payload] of [[2, a], [9, Buffer.from("ping")], [2, b], [10, Buffer.from("pong")], [8, code]]) {
		const frame = await c.next();
		assert.equal(frame.opcode, opcode);
		assert.equal(frame.rsv1, opcode === 2);
		assert.deepEqual(frame.rsv1 ? await inflateMessage(inflater, frame.payload) : frame.payload, payload);
	}
});

test("不是 101 時保留原始 HTTP 回應,之後雙向原始 pipe", { timeout: 10000 }, async (t) => {
	const response = Buffer.from("HTTP/1.1 403 Forbidden\r\nX-Raw: \xff\r\nContent-Length: 6\r\n\r\ndenied", "latin1");
	const upstream = netServer((socket) => {
		let header = Buffer.alloc(0), upgraded = false;
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			if (upgraded) { socket.write(chunk); return; }
			header = Buffer.concat([header, chunk]);
			if (header.includes("\r\n\r\n")) { upgraded = true; socket.write(response); }
		});
	});
	const port = await proxy(t, await listen(t, upstream)), socket = connect(port, "127.0.0.1"), received = mailbox();
	t.after(() => socket.destroy());
	socket.on("data", (chunk) => received.put(chunk));
	socket.on("error", (e) => received.fail(e));
	await once(socket, "connect");
	socket.write(`GET /terminal/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
	let raw = Buffer.alloc(0);
	while (raw.length < response.length) raw = Buffer.concat([raw, await within(received.next())]);
	assert.deepEqual(raw, response);
	socket.write("raw-pipe-marker");
	let marker = Buffer.alloc(0);
	while (marker.length < 15) marker = Buffer.concat([marker, await within(received.next())]);
	assert.equal(marker.toString(), "raw-pipe-marker");
});

test("錯誤 frame 或壓縮訊息會送 close 並關閉兩邊", { timeout: 15000 }, async (t) => {
	const ttyd = await fakeTtyd(t), port = await proxy(t, ttyd.port);
	const oversized = Buffer.alloc(10);
	oversized[0] = 0x82; oversized[1] = 0xff; oversized.writeBigUInt64BE(16n * 1024n * 1024n + 1n, 2);
	for (const [name, input, code, compression] of [
		["unmasked", wireFrame(Buffer.from("0input"), { masked: false }), 1002, true],
		["oversized", oversized, 1009, true],
		["invalid deflate", wireFrame(Buffer.from([255, 255, 255, 255]), { rsv1: true }), 1007, true],
		["inflate limit", wireFrame(pack(Buffer.alloc(4 * 1024 * 1024 + 1, 65)), { rsv1: true }), 1009, true],
		["unnegotiated compression", wireFrame(pack(Buffer.from("0input")), { rsv1: true }), 1002, false],
	]) await t.test(name, async (t) => {
		const c = await client(t, port, { compression }), closed = once(c.socket, "close");
		c.socket.write(input);
		const frame = await c.next();
		assert.equal(frame.opcode, 8);
		assert.equal(frame.rsv1, false);
		assert.equal(frame.payload.readUInt16BE(), code);
		await within(closed);
	});
	assert.equal(ttyd.received.length, 0);
});

test("背壓:兩個方向 write 回 false 時暫停來源,drain 後恢復", { timeout: 10000 }, async (t) => {
	class ControlledSocket extends Duplex {
		writes = mailbox();
		hold = false;
		constructor() { super({ writableHighWaterMark: 1 }); }
		_read() {}
		_write(data, _, done) { this.writes.put({ data: Buffer.from(data), done }); if (!this.hold) done(); }
	}
	const browser = new ControlledSocket(), upstream = new ControlledSocket();
	t.after(() => { browser.destroy(); upstream.destroy(); });
	browser.hold = true;
	bridgeTerminalSocket(browser, Buffer.alloc(0), upstream, { method: "GET", url: "/terminal/ws", headers: {}, rawHeaders: [] }, "steward");
	await upstream.writes.next();
	upstream.push(Buffer.from("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"));
	const handshake = await browser.writes.next();
	assert.equal(upstream.isPaused(), true);
	const clientResumed = once(browser, "resume");
	handshake.done();
	await clientResumed;

	upstream.push(wireFrame(Buffer.alloc(1024, 65), { masked: false }));
	const output = await browser.writes.next();
	assert.equal(upstream.isPaused(), true);
	const upResumed = once(upstream, "resume");
	output.done();
	await upResumed;

	upstream.hold = true;
	browser.push(wireFrame(Buffer.from("0input")));
	const input = await upstream.writes.next();
	assert.equal(browser.isPaused(), true);
	const resumed = once(browser, "resume");
	input.done();
	await resumed;
});

async function launchSteward(t) {
	const data = join(HOME, "data"), port = await freePort(), terminalPort = await freePort();
	mkdirSync(data);
	const config = structuredClone(DEFAULTS), password = "term-connection-test", salt = randomBytes(16);
	config.aiDetected = true;
	config.setupDone = true;
	config.server.tailnetBindReviewed = true;
	config.patrol.enabled = false;
	config.access.passwordHash = ["scrypt", salt.toString("hex"), scryptSync(password, salt, 32).toString("hex")].join("$");
	writeFileSync(join(data, "settings.json"), JSON.stringify(config));
	const herdr = join(HOME, process.platform === "win32" ? "herdr.cmd" : "herdr");
	writeFileSync(herdr, process.platform === "win32" ? "@echo off\r\necho {}\r\n" : "#!/bin/sh\nprintf '{}\\n'\n", { mode: 0o755 });
	const env = { ...process.env, STEWARD_DATA_DIR: data, STEWARD_HOSTS: "127.0.0.1", STEWARD_PORT: String(port), STEWARD_TERMINAL_PORT: String(terminalPort),
		STEWARD_DESKTOP: "1", STEWARD_APP_DIR: ROOT, HERDR_BIN_PATH: herdr, HERDR_SOCKET_PATH: join(HOME, "no-herdr.sock") };
	delete env.STEWARD_DESKTOP_TOKEN;
	for (const key of Object.keys(env)) if (key.startsWith("HERDR_") && !["HERDR_BIN_PATH", "HERDR_SOCKET_PATH"].includes(key)) delete env[key];
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src/main.ts")], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
	let output = "", readyResolve, readyReject;
	const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
	const collect = (chunk) => { output += chunk; if (output.includes(`[server] http://127.0.0.1:${port}`)) readyResolve(); };
	child.stdout.on("data", collect);
	child.stderr.on("data", collect);
	const exited = new Promise((resolve, reject) => { child.once("error", (e) => { readyReject(e); reject(e); }); child.once("close", (code, signal) => { readyReject(new Error(output)); resolve({ code, signal }); }); });
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.stdin.end();
			try { await within(exited, 4500); } catch { child.kill("SIGKILL"); }
		}
		await within(exited, 2000);
	});
	try { await within(ready, 15000); } catch (e) { throw new Error(`${e.message}\n${output}`); }
	return { port, password };
}

function rawHttp(port, path, { method = "GET", headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, path, method, headers: { connection: "close", ...headers } }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
		});
		req.on("error", reject);
		req.end(body);
	});
}

test("/api/connection:隔離管家未登入回 401,登入後回本機連線狀態", { timeout: 30000 }, async (t) => {
	const { port, password } = await launchSteward(t);
	const denied = await rawHttp(port, "/api/connection");
	assert.equal(denied.status, 401);
	const login = await rawHttp(port, "/api/auth/login", { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` }, body: JSON.stringify({ password }) });
	assert.equal(login.status, 200);
	const cookie = login.headers["set-cookie"][0].split(";")[0], start = Date.now();
	const response = await rawHttp(port, "/api/connection", { headers: { cookie } });
	assert.equal(response.status, 200);
	assert.equal(response.headers["cache-control"], "no-store");
	const status = JSON.parse(response.body);
	assert.deepEqual(Object.keys(status).sort(), ["at", "client", "peer", "termHeartbeat"]);
	assert.equal(status.termHeartbeat, true);
	assert.deepEqual(status.client, { via: "local" });
	assert.equal(status.peer, null);
	// at 是管家子程序的時間,start 是測試程序的時間。Windows 上 V8 每個程序各自用粗精度(約 15.6ms)的系統時間起算,
	// 兩個程序的 Date.now() 可能差幾毫秒,所以容許 1 秒誤差;仍能抓到回傳舊快取或單位錯成秒
	const SKEW = 1000;
	assert.ok(Number.isInteger(status.at));
	assert.ok(status.at >= start - SKEW && status.at <= Date.now() + SKEW, `at=${status.at} start=${start}`);
});

test("真 ttyd 端對端:初始 JSON、INPUT、壓縮 OUTPUT,結束後沒有留下 ttyd", { timeout: 20000 }, async (t) => {
	const ttyd = ["/opt/homebrew/bin/ttyd", "/usr/local/bin/ttyd", "/usr/bin/ttyd"].find((path) => existsSync(path));
	if (!ttyd) { t.skip("沒有 ttyd"); return; }
	const terminalPort = await freePort();
	const child = spawn(ttyd, ["--interface", "127.0.0.1", "--port", String(terminalPort), "--base-path", "/terminal", "--writable", "--auth-header", "X-Steward-User", "/bin/cat"], { cwd: HOME, stdio: ["ignore", "pipe", "pipe"] });
	let output = "", readyResolve, readyReject;
	const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
	const collect = (chunk) => { output += chunk; if (/Listening on port:/.test(output)) readyResolve(); };
	child.stdout.on("data", collect);
	child.stderr.on("data", collect);
	const exited = new Promise((resolve, reject) => { child.once("error", (e) => { readyReject(e); reject(e); }); child.once("close", (code) => { readyReject(new Error(output)); resolve(code); }); });
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		try { await within(exited, 3000); } catch { child.kill("SIGKILL"); await within(exited, 2000); }
		await new Promise((resolve, reject) => execFile("pgrep", ["-fl", `ttyd.*--port ${terminalPort}( |$)`], (error, stdout) => {
			if (error && error.code !== 1) return reject(error);
			try { assert.equal(stdout.trim(), ""); resolve(); } catch (e) { reject(e); }
		}));
		t.diagnostic(`ttyd port ${terminalPort}: pgrep 沒有殘留程序`);
	});
	try { await within(ready); } catch (e) { throw new Error(`${e.message}\n${output}`); }
	const port = await proxy(t, terminalPort), c = await client(t, port), inflater = createInflateRaw();
	t.after(() => inflater.destroy());
	assert.match(c.headers, /permessage-deflate; client_no_context_takeover/);
	c.send(Buffer.from(JSON.stringify({ AuthToken: "", columns: 80, rows: 24 })), { opcode: 1 });
	const input = "steward-real-ttyd-" + "frame-compression-check-".repeat(40);
	c.send(Buffer.from("0" + input + "\n"));
	let terminalOutput = "", compressedOutput = false;
	for (let i = 0; i < 30 && (!terminalOutput.includes(input) || !compressedOutput); i++) {
		const frame = await c.next();
		if (frame.opcode >= 8) continue;
		const payload = frame.rsv1 ? await inflateMessage(inflater, frame.payload) : frame.payload;
		if (payload[0] !== 48) continue;
		terminalOutput += payload.subarray(1).toString();
		if (frame.rsv1) {
			compressedOutput = true;
			assert.ok(frame.payload.length < payload.length / 3);
			t.diagnostic(`真 ttyd OUTPUT: ${payload.length} bytes 壓成 ${frame.payload.length} bytes`);
		}
	}
	assert.ok(terminalOutput.includes(input), JSON.stringify(terminalOutput));
	assert.ok(compressedOutput);
});
