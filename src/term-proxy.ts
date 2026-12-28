import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DATA_DIR } from "./settings.ts";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { constants, createDeflateRaw, inflateRawSync, type DeflateRaw } from "node:zlib";

type TerminalEndpoint = { socket: string; port?: never; header: string } | { port: number; socket?: never; header: string };

/** 每次轉接都重新讀取這次 ttyd 啟動時寫下的連線資訊。 */
export function terminalEndpoint(): TerminalEndpoint | undefined {
	try {
		const endpoint = JSON.parse(readFileSync(join(DATA_DIR, "run", "ttyd.json"), "utf8"));
		if (process.platform !== "win32") {
			if (typeof endpoint.socket === "string" && isAbsolute(endpoint.socket)) return { socket: endpoint.socket, header: "X-Steward-User" };
		} else if (Number.isInteger(endpoint.port) && endpoint.port > 0 && endpoint.port <= 65535 && /^X-Steward-[a-f0-9]{32}$/.test(endpoint.header)) {
			return { port: endpoint.port, header: endpoint.header };
		}
	} catch { /* 連線資訊不存在或不完整 */ }
}

const MAX_FRAME = 16 * 1024 * 1024;
const MAX_INFLATED = 4 * 1024 * 1024;
const DEFLATE_TAIL = Buffer.from([0, 0, 255, 255]);

export type WebSocketFrame = {
	opcode: number;
	payload: Buffer;
	fin: boolean;
	rsv1: boolean;
	masked: boolean;
};
type Message = Pick<WebSocketFrame, "opcode" | "payload" | "rsv1">;

class WebSocketError extends Error {
	code: number;
	constructor(code: number) {
		super(`WebSocket ${code}`);
		this.code = code;
	}
}

/** RFC 6455:先讀完整長度與遮罩,再取出一個 frame。 */
export class FrameParser {
	private buffer = Buffer.alloc(0);
	private offset = 0;
	private masked: boolean;
	constructor(masked: boolean) { this.masked = masked; }

	push(chunk: Buffer): void {
		const rest = this.buffer.subarray(this.offset);
		this.buffer = rest.length ? Buffer.concat([rest, chunk]) : chunk;
		this.offset = 0;
	}

	next(): WebSocketFrame | undefined {
		const b = this.buffer.subarray(this.offset);
		if (b.length < 2) return;
		const fin = !!(b[0] & 128), rsv1 = !!(b[0] & 64), opcode = b[0] & 15, masked = !!(b[1] & 128);
		if (masked !== this.masked || (b[0] & 48) || ![0, 1, 2, 8, 9, 10].includes(opcode)) throw new WebSocketError(1002);
		if ((opcode === 0 && rsv1) || (opcode >= 8 && (!fin || rsv1))) throw new WebSocketError(1002);
		let length = b[1] & 127, start = 2;
		if (length === 126) {
			if (b.length < 4) return;
			length = b.readUInt16BE(2);
			start = 4;
			if (length < 126) throw new WebSocketError(1002);
		} else if (length === 127) {
			if (b.length < 10) return;
			const large = b.readBigUInt64BE(2);
			if (large > BigInt(MAX_FRAME)) throw new WebSocketError(1009);
			length = Number(large);
			start = 10;
			if (length < 65536) throw new WebSocketError(1002);
		}
		if (length > MAX_FRAME) throw new WebSocketError(1009);
		if (opcode >= 8 && length > 125) throw new WebSocketError(1002);
		if (masked) start += 4;
		if (b.length < start + length) return;
		let payload = b.subarray(start, start + length);
		if (masked) {
			payload = Buffer.allocUnsafe(length);
			for (let i = 0; i < length; i++) payload[i] = b[start + i] ^ b[start - 4 + (i & 3)];
		}
		this.offset += start + length;
		return { fin, rsv1, opcode, masked, payload };
	}
}

export function encodeFrame(frame: Pick<WebSocketFrame, "opcode" | "payload"> & Partial<WebSocketFrame>): Buffer {
	const { opcode, payload, fin = true, rsv1 = false, masked = false } = frame;
	if (payload.length > MAX_FRAME) throw new WebSocketError(1009);
	const extended = payload.length < 126 ? 0 : payload.length <= 65535 ? 2 : 8;
	const start = 2 + extended + (masked ? 4 : 0);
	const out = Buffer.allocUnsafe(start + payload.length);
	out[0] = (fin ? 128 : 0) | (rsv1 ? 64 : 0) | opcode;
	out[1] = (masked ? 128 : 0) | (extended === 0 ? payload.length : extended === 2 ? 126 : 127);
	if (extended === 2) out.writeUInt16BE(payload.length, 2);
	if (extended === 8) out.writeBigUInt64BE(BigInt(payload.length), 2);
	if (masked) {
		const mask = randomBytes(4);
		mask.copy(out, start - 4);
		for (let i = 0; i < payload.length; i++) out[start + i] = payload[i] ^ mask[i & 3];
	} else payload.copy(out, start);
	return out;
}

/** continuation 的壓縮旗標沿用第一段;控制 frame 不改變正在組合的訊息。 */
export class MessageAssembler {
	private compressed: boolean;
	private first: WebSocketFrame | undefined;
	private parts: Buffer[] = [];
	private length = 0;
	constructor(compressed = false) { this.compressed = compressed; }

	push(frame: WebSocketFrame): Message | undefined {
		if (frame.opcode >= 8) return frame;
		if (frame.opcode === 0 ? !this.first : !!this.first) throw new WebSocketError(1002);
		if (frame.rsv1 && !this.compressed) throw new WebSocketError(1002);
		this.first ??= frame;
		this.parts.push(frame.payload);
		this.length += frame.payload.length;
		if (this.length > MAX_FRAME) throw new WebSocketError(1009);
		if (!frame.fin) return;
		const message = { opcode: this.first.opcode, rsv1: this.first.rsv1, payload: this.parts.length === 1 ? frame.payload : Buffer.concat(this.parts, this.length) };
		this.first = undefined;
		this.parts = [];
		this.length = 0;
		return message;
	}
}

export function terminalHeartbeat(payload: Buffer): string | undefined {
	const match = /^0\x1b\]7777;steward-ping;([0-9]{1,16})\x07$/.exec(payload.toString("utf8"));
	return match && match[0].length === payload.length ? match[1] : undefined;
}

/** RFC 7692:每則訊息同步 flush,移除尾端標記,保留這條連線的字典。 */
export function deflateMessage(stream: DeflateRaw, payload: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		const data = (chunk: Buffer) => chunks.push(chunk);
		const detach = () => { stream.off("data", data); stream.off("error", fail); stream.off("close", closed); };
		const fail = (error: Error) => { detach(); reject(error); };
		const closed = () => fail(new Error("Deflate stream closed"));
		stream.on("data", data);
		stream.once("error", fail);
		stream.once("close", closed);
		stream.write(payload);
		stream.flush(constants.Z_SYNC_FLUSH, () => {
			detach();
			const out = Buffer.concat(chunks);
			resolve(out.subarray(0, out.length - 4));
		});
	});
}

export function bridgeTerminalSocket(client: Duplex, head: Buffer, upstream: Socket, req: IncomingMessage, userToken: string, authHeader = "X-Steward-User"): void {
	let closed = false, closing = false, upBusy = false, clientBusy = false;
	let mode: "handshake" | "frames" | "pipe" = "handshake";
	let response = Buffer.alloc(0);
	let deflater: DeflateRaw | undefined;
	let closeTimer: ReturnType<typeof setTimeout> | undefined;
	let outgoing = Promise.resolve();
	const upFrames = new FrameParser(false), clientFrames = new FrameParser(true);
	const upMessages = new MessageAssembler();
	let clientMessages: MessageAssembler;
	client.pause();

	const close = () => {
		if (closed) return;
		closed = true;
		clearTimeout(closeTimer);
		deflater?.destroy();
		upstream.destroy();
		client.destroy();
	};
	client.on("error", close);
	upstream.on("error", close);
	client.on("close", close);
	upstream.on("close", close);

	// 每次寫完並等到 drain 才繼續解析來源,不把待傳資料堆在 socket 前面。
	const write = (destination: Duplex, data: Buffer): Promise<void> => new Promise((resolve, reject) => {
		if (closed || destination.destroyed) return reject(new Error("Socket closed"));
		let flushed = false, drained = false;
		const detach = () => { destination.off("drain", drain); destination.off("close", fail); destination.off("error", fail); };
		const done = () => { if (flushed && drained) { detach(); resolve(); } };
		const fail = () => { detach(); reject(new Error("Socket closed")); };
		const drain = () => { drained = true; done(); };
		destination.once("close", fail);
		destination.once("error", fail);
		destination.once("drain", drain);
		drained = destination.write(data, (error) => { if (error) return fail(); flushed = true; done(); });
	});

	// ttyd 的資料、控制 frame 與心跳回覆共用一個佇列。
	const sendClient = (message: Message): Promise<void> => {
		outgoing = outgoing.then(async () => {
			if (closed) return;
			const compressed = !!deflater && message.opcode < 8 && message.payload.length >= 32;
			const payload = compressed ? await deflateMessage(deflater!, message.payload) : message.payload;
			await write(client, encodeFrame({ opcode: message.opcode, payload, rsv1: compressed }));
		});
		return outgoing;
	};
	const endClient = () => {
		closing = true;
		client.pause();
		upstream.pause();
		closeTimer = setTimeout(close, 1000).unref();
		client.end(close);
	};
	const fail = (error: unknown) => {
		if (closed || closing) return;
		if (!(error instanceof WebSocketError) || mode !== "frames") return close();
		closing = true;
		client.pause();
		upstream.pause();
		const payload = Buffer.allocUnsafe(2);
		payload.writeUInt16BE(error.code);
		closeTimer = setTimeout(close, 1000).unref();
		void sendClient({ opcode: 8, payload, rsv1: false }).then(() => client.end(close), close);
	};

	const pumpClient = async () => {
		if (clientBusy || closed || closing) return;
		clientBusy = true;
		try {
			for (let frame; !closed && !closing && (frame = clientFrames.next());) {
				const message = clientMessages.push(frame);
				if (!message) continue;
				let payload = message.payload;
				if (message.rsv1) {
					try {
						payload = inflateRawSync(Buffer.concat([payload, DEFLATE_TAIL]), { maxOutputLength: MAX_INFLATED, finishFlush: constants.Z_SYNC_FLUSH });
					} catch (error) {
						throw new WebSocketError((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? 1009 : 1007);
					}
				}
				const heartbeat = message.opcode < 8 ? terminalHeartbeat(payload) : undefined;
				if (heartbeat !== undefined) {
					await sendClient({ opcode: 2, payload: Buffer.from(`0\x1b]7777;steward-pong;${heartbeat}\x07`), rsv1: false });
				} else {
					await write(upstream, encodeFrame({ opcode: message.opcode, payload, masked: true }));
				}
			}
		} finally {
			clientBusy = false;
			if (!closed && !closing) client.resume();
		}
	};
	const clientData = (chunk: Buffer) => {
		client.pause();
		clientFrames.push(chunk);
		void pumpClient().catch(fail);
	};

	const pumpUpstream = async () => {
		if (upBusy || closed || closing) return;
		upBusy = true;
		try {
			if (mode === "handshake") {
				const end = response.indexOf("\r\n\r\n");
				if (end < 0) return;
				const lines = response.subarray(0, end).toString("latin1").split("\r\n");
				if (!/^HTTP\/1\.[01] 101(?: |$)/.test(lines[0])) {
					mode = "pipe";
					upstream.off("data", upstreamData);
					await write(client, response);
					if (head.length) await write(upstream, head);
					upstream.pipe(client);
					client.pipe(upstream);
					upstream.resume();
					client.resume();
					return;
				}
				const offers = String(req.headers["sec-websocket-extensions"] ?? "");
				const compressed = offers.split(",").some((offer) => offer.split(";")[0].trim().toLowerCase() === "permessage-deflate");
				const headers = lines.filter((line) => !/^sec-websocket-extensions\s*:/i.test(line));
				if (compressed) {
					headers.push("Sec-WebSocket-Extensions: permessage-deflate; client_no_context_takeover");
					deflater = createDeflateRaw();
					deflater.on("error", close);
				}
				await write(client, Buffer.from(headers.join("\r\n") + "\r\n\r\n", "latin1"));
				upFrames.push(response.subarray(end + 4));
				response = Buffer.alloc(0);
				mode = "frames";
				clientMessages = new MessageAssembler(compressed);
				clientFrames.push(head);
				client.on("data", clientData);
				void pumpClient().catch(fail);
			}
			for (let frame; !closed && !closing && (frame = upFrames.next());) {
				const message = upMessages.push(frame);
				if (!message) continue;
				await sendClient(message);
				if (message.opcode === 8) { endClient(); return; }
			}
		} finally {
			upBusy = false;
			if (!closed && !closing && mode !== "pipe") upstream.resume();
		}
	};
	const upstreamData = (chunk: Buffer) => {
		upstream.pause();
		if (mode === "handshake") response = response.length ? Buffer.concat([response, chunk]) : chunk;
		else upFrames.push(chunk);
		void pumpUpstream().catch(fail);
	};
	upstream.on("data", upstreamData);
	const lines = [`${req.method} ${req.url} HTTP/1.1`];
	for (let i = 0; i < req.rawHeaders.length; i += 2) {
		const name = req.rawHeaders[i].toLowerCase();
		if (name.startsWith("x-steward-") || name === "authorization" || name === "sec-websocket-extensions") continue;
		lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
	}
	lines.push(`${authHeader}: ${userToken}`);
	upstream.write(lines.join("\r\n") + "\r\n\r\n");
}
