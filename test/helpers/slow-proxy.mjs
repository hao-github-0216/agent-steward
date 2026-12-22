import { createConnection, createServer } from "node:net";
import { performance } from "node:perf_hooks";

function forward(source, destination, { delayMs, bytesPerSecond, holdMs }, startedAt) {
	const queue = [];
	const chunkSize = Number.isFinite(bytesPerSecond) ? Math.max(1, Math.ceil(bytesPerSecond / 100)) : Infinity;
	let availableAt = startedAt + holdMs;
	let queuedBytes = 0;
	let timer;
	let ended = false;
	let blocked = false;
	let stopped = false;

	function pump() {
		if (stopped || blocked || timer) return;
		while (queue.length) {
			const wait = queue[0].at - performance.now();
			if (wait > 0) {
				timer = setTimeout(() => { timer = undefined; pump(); }, wait);
				return;
			}
			const { data } = queue.shift();
			queuedBytes -= data.length;
			if (!destination.write(data)) {
				blocked = true;
				destination.once("drain", drained);
			}
			if (queuedBytes < 32 * 1024 && !ended) source.resume();
			if (blocked) return;
		}
		if (ended) {
			cancel();
			destination.end();
		}
	}
	function drained() {
		blocked = false;
		pump();
	}
	function receive(chunk) {
		const arrivedAt = performance.now();
		for (let offset = 0; offset < chunk.length; offset += chunkSize) {
			const data = chunk.subarray(offset, Math.min(offset + chunkSize, chunk.length));
			availableAt = Math.max(availableAt, arrivedAt) + data.length / bytesPerSecond * 1000;
			queue.push({ data, at: availableAt + delayMs });
			queuedBytes += data.length;
		}
		if (queuedBytes >= 64 * 1024) source.pause();
		pump();
	}
	function end() {
		ended = true;
		pump();
	}
	function cancel() {
		stopped = true;
		clearTimeout(timer);
		queue.length = 0;
		source.off("data", receive);
		source.off("end", end);
		destination.off("drain", drained);
	}
	source.on("data", receive);
	source.once("end", end);
	return cancel;
}

/** 每個方向套用 delayMs 與 bytesPerSecond;連線建立後的前 holdMs 毫秒不轉送。 */
export async function createSlowProxy({ targetPort, delayMs = 0, bytesPerSecond = Infinity, holdMs = 0 }) {
	if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error("targetPort must be an integer from 1 to 65535");
	for (const [name, value] of [["delayMs", delayMs], ["holdMs", holdMs]]) {
		if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
	}
	if (!(bytesPerSecond > 0) || (bytesPerSecond !== Infinity && !Number.isFinite(bytesPerSecond))) throw new Error("bytesPerSecond must be positive");

	const sockets = new Set();
	const server = createServer({ allowHalfOpen: true }, (client) => {
		const startedAt = performance.now();
		const upstream = createConnection({ host: "127.0.0.1", port: targetPort, allowHalfOpen: true });
		const options = { delayMs, bytesPerSecond, holdMs };
		const cancelRequest = forward(client, upstream, options, startedAt);
		const cancelResponse = forward(upstream, client, options, startedAt);
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.setNoDelay(true);
			socket.once("close", () => sockets.delete(socket));
			socket.on("error", () => { client.destroy(); upstream.destroy(); });
		}
		client.once("close", () => { cancelRequest(); cancelResponse(); upstream.destroy(); });
		upstream.once("close", cancelRequest);
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
	});
	const { port } = server.address();
	return {
		port, url: `http://127.0.0.1:${port}`,
		close: () => new Promise((resolve, reject) => {
			server.close((error) => error ? reject(error) : resolve());
			for (const socket of sockets) socket.destroy();
		}),
	};
}
