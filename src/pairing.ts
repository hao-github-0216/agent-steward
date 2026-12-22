import { createHash, randomInt, timingSafeEqual } from "node:crypto";

export const PAIRING_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const EXPIRES_MS = 5 * 60_000;
const FAIL_LIMIT = 5;

type ActiveCode = { hash: Buffer; expiresAt: number; failures: number };
type PairedDevice = { device: string; at: number };
export type PairingStatus = { active: true; expiresAt: number } | { active: false; paired?: PairedDevice };

export function normalizePairingCode(code: string): string {
	return code.toUpperCase().replace(/[-\s]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}
const hashCode = (code: string) => createHash("sha256").update(code).digest();

export class PairingCodes {
	#active: ActiveCode | undefined;
	#paired: PairedDevice | undefined;

	generate(now = Date.now()): { code: string; display: string; expiresAt: number } {
		const code = Array.from({ length: 8 }, () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]).join("");
		const expiresAt = now + EXPIRES_MS;
		this.#active = { hash: hashCode(code), expiresAt, failures: 0 };
		this.#paired = undefined;
		return { code, display: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
	}

	redeem(code: string, device: string, now = Date.now()): boolean {
		this.status(now);
		const active = this.#active;
		if (!active) return false;
		if (!timingSafeEqual(hashCode(normalizePairingCode(code)), active.hash)) {
			if (++active.failures >= FAIL_LIMIT) this.#active = undefined;
			return false;
		}
		this.#active = undefined;
		this.#paired = { device, at: now };
		return true;
	}

	status(now = Date.now()): PairingStatus {
		if (this.#active && this.#active.expiresAt <= now) this.#active = undefined;
		if (this.#active) return { active: true, expiresAt: this.#active.expiresAt };
		return this.#paired ? { active: false, paired: { ...this.#paired } } : { active: false };
	}
}
