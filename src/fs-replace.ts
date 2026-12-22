import { renameSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const RETRY_DELAYS = [20, 40, 80, 160, 320];
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export class FileBusyError extends Error {
	code: string;
	constructor(cause: NodeJS.ErrnoException) {
		super(cause.message, { cause });
		this.name = "FileBusyError";
		this.code = cause.code!;
	}
}

/** 暫存檔整檔換上;檔案暫時被占用時最多重試五次。 */
export async function replaceFile(tmp: string, abs: string, { rename = renameSync, wait = delay }: {
	rename?: (tmp: string, abs: string) => void;
	wait?: (ms: number) => Promise<unknown>;
} = {}): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try { rename(tmp, abs); return; }
		catch (error) {
			const cause = error as NodeJS.ErrnoException;
			if (!BUSY_CODES.has(cause.code ?? "")) throw error;
			if (attempt === RETRY_DELAYS.length) throw new FileBusyError(cause);
			await wait(RETRY_DELAYS[attempt]);
		}
	}
}
