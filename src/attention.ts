import type { HerdrPane } from "./herdr.ts";
import type { Store } from "./store.ts";

export class WaitAlerts {
	private tracks = new Map<string, { status: string; lastAlertAt?: number }>();

	private cooldownMs: number;

	constructor(cooldownMs = Number(process.env.STEWARD_WAIT_ALERT_COOLDOWN_MS ?? 300_000)) {
		this.cooldownMs = cooldownMs;
	}

	check(panes: HerdrPane[], now: number): HerdrPane[] {
		const alerts: HerdrPane[] = [];
		const seen = new Set(panes.map((pane) => pane.pane_id));
		for (const pane of panes) {
			if (!pane.agent) continue;
			const status = pane.agent_status ?? "unknown";
			const previous = this.tracks.get(pane.pane_id);
			let lastAlertAt = previous?.lastAlertAt;
			if (status === "blocked" && previous?.status !== "blocked" && (lastAlertAt === undefined || now - lastAlertAt >= this.cooldownMs)) {
				alerts.push(pane);
				lastAlertAt = now;
			}
			this.tracks.set(pane.pane_id, { status, lastAlertAt });
		}
		for (const id of this.tracks.keys()) if (!seen.has(id)) this.tracks.delete(id);
		return alerts;
	}
}

export function attentionCounts(store: Store, panes: HerdrPane[]): { waiting: number; blocked: number } {
	return {
		waiting: panes.filter((pane) => pane.agent && pane.agent_status === "blocked").length,
		blocked: store.cards().filter((card) => card.column === "blocked" && store.project(card.projectId)?.status === "active").length,
	};
}
