import type { Card, Project, ProjectState } from "./store.ts";

type LiteState = Partial<Pick<ProjectState, "goal" | "progress" | "nextSteps" | "blockers" | "updatedAt">>;
type LiteProject = Omit<Project, "state"> & { state: LiteState; stateLite: true };
type LiteCard = Omit<Card, "instructions" | "note" | "doneCriteria"> & Partial<Pick<Card, "instructions" | "note" | "doneCriteria">> & { lite: true };

export function cutChars(s: string, n: number): string {
	return Array.from(s).slice(0, n).join("");
}

export function liteProject(p: Project, keepFull: boolean): Project | LiteProject {
	if (keepFull) return p;
	const state: LiteState = {};
	if (p.state?.goal != null) state.goal = cutChars(p.state.goal, 200);
	if (p.state?.progress != null) state.progress = cutChars(p.state.progress, 300);
	for (const key of ["nextSteps", "blockers"] as const) {
		if (p.state?.[key] != null) state[key] = p.state[key].slice(0, 3).map((s) => cutChars(s, 160));
	}
	if (p.state?.updatedAt != null) state.updatedAt = p.state.updatedAt;
	return { ...p, state, stateLite: true };
}

export function liteCard(c: Card): LiteCard {
	const card: LiteCard = { ...c, lite: true };
	for (const key of ["instructions", "note", "doneCriteria"] as const) {
		if (c.column === "done" || c.column === "rejected" || c[key] == null) delete card[key];
		else card[key] = cutChars(c[key], 120);
	}
	return card;
}
