/**
 * Pure helpers for the super-subagents extension.
 *
 * No pi, TypeBox, or filesystem imports here so the mode's contracts can be
 * checked under plain Node (see selftest.mts). super-run.js mirrors keyOf() and
 * the stage/lane rules; keep the two files in sync.
 */

export const SUPER_WORKFLOW = "super";

export const AGENTS = {
	orchestrator: "super-orchestrator",
	scout: "super-scout",
	research: "super-research",
	builder: "super-builder",
	verifier: "super-verifier",
} as const;

export type Stage = "recon" | "build" | "all";

export interface LaneBrief {
	key: string;
	title: string;
	files: string[];
}

export interface SuperArgs {
	stage?: unknown;
	web?: unknown;
	lanes?: unknown;
}

/** Same normalization as super-run.js: only these three stages exist. */
export function stageOf(args: SuperArgs | undefined): Stage {
	const stage = args?.stage;
	return stage === "build" || stage === "all" ? stage : "recon";
}

/** Mirror of keyOf() in super-run.js, so pane/log ids match workflow child ids. */
export function keyOf(value: unknown, fallback: string): string {
	const raw = String(value || fallback)
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-_.]+|[-_.]+$/g, "");
	return raw.slice(0, 24) || fallback;
}

/** Lanes exactly as the workflow will name them, in launch order. */
export function lanePlan(args: SuperArgs | undefined): LaneBrief[] {
	const raw = Array.isArray(args?.lanes) ? args.lanes.slice(0, 4) : [];
	const lanes: LaneBrief[] = raw.map((value, index) => {
		const object = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
		const title = typeof value === "string" ? value.trim() : typeof object.title === "string" ? object.title.trim() : "";
		const files = Array.isArray(object.files)
			? object.files.filter((file): file is string => typeof file === "string").map((file) => file.trim()).filter(Boolean).slice(0, 12)
			: [];
		return {
			key: keyOf(typeof value === "string" ? "" : object.key, `lane-${index + 1}`),
			title: title.slice(0, 80) || `Lane ${index + 1}`,
			files,
		};
	});
	const seen = new Set<string>();
	lanes.forEach((lane, index) => {
		if (seen.has(lane.key)) lane.key = `${lane.key}-${index + 1}`;
		seen.add(lane.key);
	});
	return lanes;
}

/**
 * Panes to open. Recon is short and the user is waiting for the checkpoint, so
 * it gets no panes; build/all get one pane per lane.
 */
export function panePlan(args: SuperArgs | undefined): LaneBrief[] {
	const stage = stageOf(args);
	if (stage === "recon") return [];
	const lanes = lanePlan(args);
	if (lanes.length > 0) return lanes;
	return [{ key: "main", title: "Main change", files: [] }];
}

/** "build.api" / "verify.api" / "verify2.api" / "fix.api" / "reverify.api" -> "api"; recon keys stay unmapped. */
export function childLane(childId: unknown, lanes: readonly LaneBrief[]): string | undefined {
	const id = String(childId ?? "");
	const bare = id.replace(/^(build|verify2?|fix|reverify)\./, "");
	return lanes.some((lane) => lane.key === bare) ? bare : undefined;
}

/** Herdr CLI prints a JSON envelope; the pane id sits at result.pane.pane_id. */
export function extractPaneId(stdout: string): string | undefined {
	const text = String(stdout ?? "").trim();
	if (!text) return undefined;
	try {
		const walk = (node: unknown): string | undefined => {
			if (!node || typeof node !== "object") return undefined;
			if (typeof (node as Record<string, unknown>).pane_id === "string") {
				return (node as Record<string, string>).pane_id;
			}
			for (const value of Object.values(node as Record<string, unknown>)) {
				const found = walk(value);
				if (found) return found;
			}
			return undefined;
		};
		const parsed = walk(JSON.parse(text));
		if (parsed) return parsed;
	} catch {
		// Fall through to the literal scan; older envelopes may not be JSON-only.
	}
	const match = /"pane_id"\s*:\s*"([^"]+)"/.exec(text);
	return match?.[1];
}

/** Single-quote a path for the pane's shell. */
export function shellQuote(value: string): string {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Strip YAML frontmatter from a markdown agent profile. */
export function stripFrontmatter(markdown: string): string {
	const text = String(markdown ?? "");
	if (!text.startsWith("---")) return text.trim();
	const end = text.indexOf("\n---", 3);
	return end === -1 ? text.trim() : text.slice(end + 4).trim();
}

interface EntryLike {
	type?: unknown;
	message?: { role?: unknown };
}

/** User turns only: tool results and extension custom messages do not count. */
export function countUserMessages(entries: readonly EntryLike[]): number {
	return entries.reduce(
		(count, entry) => (entry?.type === "message" && entry.message?.role === "user" ? count + 1 : count),
		0,
	);
}

export interface ChildState {
	childId: string;
	state: string;
	agent?: string;
	runId?: string;
}

/** Workflow progress lives in details.workflowChildren for scripted workflows. */
export function childStates(details: unknown): ChildState[] {
	const children = (details as { workflowChildren?: { children?: unknown } } | undefined)?.workflowChildren?.children;
	if (!Array.isArray(children)) return [];
	return children.flatMap((child) => {
		if (!child || typeof child !== "object") return [];
		const row = child as Record<string, unknown>;
		if (typeof row.childId !== "string" || typeof row.state !== "string") return [];
		return [
			{
				childId: row.childId,
				state: row.state,
				agent: typeof row.agent === "string" ? row.agent : undefined,
				runId: typeof row.runId === "string" ? row.runId : undefined,
			},
		];
	});
}

export function compactInstructions(): string {
	return [
		"Keep the super-mode state: the user's goal, the approved lanes and briefs, super run ids,",
		"artifact paths under .pi/super/runs/, PASS/FAIL verdicts, changed files, and open decisions.",
		"Drop raw tool output, full file reads, exploratory search results, and pasted child reports;",
		"the full reports stay on disk and can be read again by path.",
	].join(" ");
}
