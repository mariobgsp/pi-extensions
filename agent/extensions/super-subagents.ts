/**
 * super-subagents — a session mode where the main session is only the orchestrator.
 *
 *   /super on       enable (machine-wide: new sessions restore it)
 *   /super off      disable
 *   /super status   state, profiles, context usage, Herdr
 *
 * While enabled, the system prompt gains the orchestrator contract and the model
 * runs all substantive work through the `super` workflow:
 *
 *   recon  -> super-scout (+ super-research when web:true)          [parallel]
 *   CHECK  -> the orchestrator shows the recon and waits for the user
 *   build  -> one super-builder per approved lane                   [parallel]
 *             then one super-verifier per lane                      [parallel]
 *
 * The workflow lives in ./super-subagents/super-run.js and is invoked through
 * pi-subagents as subagent({ workflow: "super", args: {...}, async: false }).
 * Each child's full report is saved by pi-subagents and only a bounded digest
 * returns to the parent; the mode also compacts the parent context when it grows.
 *
 * Inside Herdr (TUI only) each build lane gets a pane tailing a live log of its
 * workflow child states. Outside Herdr the mode behaves exactly the same, minus
 * the panes. Logs are written under ~/.pi/agent/super/live/<toolCallId>/.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	AGENTS,
	SUPER_WORKFLOW,
	childLane,
	childStates,
	compactInstructions,
	countUserMessages,
	extractPaneId,
	panePlan,
	shellQuote,
	stageOf,
	stripFrontmatter,
	type LaneBrief,
	type Stage,
	type SuperArgs,
} from "./super-subagents/lib.ts";

const SCRIPT_PATH = fileURLToPath(new URL("./super-subagents/super-run.js", import.meta.url));
const AGENT_DIR = join(homedir(), ".pi", "agent", "agents");
const SUPER_HOME = join(homedir(), ".pi", "agent", "super");
const STATE_FILE = join(SUPER_HOME, "state.json");
const COMPACT_AT = Math.min(95, Math.max(10, Number(process.env.SUPER_COMPACT_AT ?? "60") || 60));
const PANE_BUDGET = Math.min(8, Math.max(0, Number(process.env.HERDR_SUPER_PANES ?? "4") || 4));
const COMPACT_COOLDOWN_MS = 120_000;
const PROFILE_FILES = [AGENTS.scout, AGENTS.research, AGENTS.builder, AGENTS.verifier];

const FALLBACK_SECTION = [
	"## Super subagents mode (ON)",
	"",
	"You are the orchestrator. Delegate every substantive step; keep this context small.",
	"Run recon first with subagent({ workflow: \"super\", args: { stage: \"recon\", goal }, async: false }),",
	"show the user the findings and proposed lanes, and wait for their answer.",
	"Then build with subagent({ workflow: \"super\", args: { stage: \"build\", goal, runId, lanes, context }, async: false }).",
	"Never paste full child reports; read them from .pi/super/runs/ when a detail is needed.",
].join("\n");

type Pane = { id: string; lane: string };
type LiveRun = { dir: string; panes: Pane[]; lanes: LaneBrief[]; logs: Map<string, string>; last: Map<string, string> };

export default function (pi: ExtensionAPI) {
	let enabled = false;
	let section: string | undefined;
	let lastRecon: { userMessages: number; at: number } | undefined;
	let lastCompactAt = 0;
	let herdrWarned = false;
	let panesLeft = PANE_BUDGET;
	const stages = new Map<string, Stage>();
	const live = new Map<string, LiveRun>();

	function loadSection(): string | undefined {
		try {
			const file = join(AGENT_DIR, `${AGENTS.orchestrator}.md`);
			if (!existsSync(file)) return undefined;
			const body = stripFrontmatter(readFileSync(file, "utf8"));
			return body || undefined;
		} catch {
			return undefined;
		}
	}

	function sectionText(): string {
		if (!section) section = loadSection();
		return section ?? FALLBACK_SECTION;
	}

	// Machine-wide switch: /super on survives /reload, /new, and a later session.
	function readPersisted(): boolean {
		try {
			if (!existsSync(STATE_FILE)) return false;
			const data = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { enabled?: unknown };
			return data?.enabled === true;
		} catch {
			return false;
		}
	}

	function persistMode(next: boolean) {
		try {
			mkdirSync(SUPER_HOME, { recursive: true });
			writeFileSync(STATE_FILE, JSON.stringify({ enabled: next, updatedAt: new Date().toISOString() }, null, 2) + "\n");
		} catch {
			// The switch still applies to this session even if the file cannot be written.
		}
	}

	function badge(ctx: ExtensionContext) {
		if (ctx.hasUI) ctx.ui.setStatus("super", enabled ? "super" : undefined);
	}

	function missingProfiles(): string[] {
		return PROFILE_FILES.filter((name) => !existsSync(join(AGENT_DIR, `${name}.md`)));
	}

	function herdrOn(ctx: ExtensionContext): boolean {
		return ctx.mode === "tui" && process.env.HERDR_ENV === "1" && !!process.env.HERDR_PANE_ID;
	}

	function statusLine(ctx: ExtensionContext): string {
		const usage = ctx.getContextUsage?.();
		const percent = usage?.percent != null ? `${usage.percent.toFixed(0)}%` : "?";
		const saved = readPersisted();
		const parts = [
			`super mode: ${enabled ? "ON" : "off"} (saved: ${saved ? "ON" : "off"})`,
			`profiles: ${PROFILE_FILES.length - missingProfiles().length}/${PROFILE_FILES.length}`,
			`subagent: ${pi.getAllTools().some((tool) => tool.name === "subagent") ? "ready" : "MISSING (pi-subagents)"}`,
			`script: ${existsSync(SCRIPT_PATH) ? "ready" : `MISSING ${SCRIPT_PATH}`}`,
			`herdr panes: ${herdrOn(ctx) ? `on (${panesLeft} left)` : "off"}`,
			`context: ${percent} (compact at ${COMPACT_AT}%)`,
			`recon checkpoint: ${lastRecon ? "recorded" : "not yet"}`,
		];
		return parts.join("\n");
	}

	function setEnabled(next: boolean, ctx: ExtensionCommandContext) {
		if (next) {
			const missing = missingProfiles();
			if (missing.length > 0) {
				ctx.ui.notify(`super: missing agent profiles in ${AGENT_DIR}: ${missing.join(", ")}`, "error");
				return;
			}
			if (!existsSync(SCRIPT_PATH)) {
				ctx.ui.notify(`super: workflow script missing: ${SCRIPT_PATH}`, "error");
				return;
			}
			if (!pi.getAllTools().some((tool) => tool.name === "subagent")) {
				ctx.ui.notify("super: the subagent tool is missing; install/enable pi-subagents first", "error");
				return;
			}
			const active = pi.getActiveTools();
			if (!active.includes("subagent")) pi.setActiveTools([...active, "subagent"]);
		}
		enabled = next;
		lastRecon = undefined;
		persistMode(next);
		badge(ctx);
		ctx.ui.notify(
			next
				? "super mode on: you are the orchestrator. The model will recon, check with you, then build+verify in parallel lanes."
				: "super mode off: normal work resumes.",
			"info",
		);
	}

	pi.registerCommand("super", {
		description: "Super subagents mode: orchestrator + scout/research/builder/verifier profiles",
		handler: async (args, ctx) => {
			const action = String(args ?? "").trim().toLowerCase();
			if (action === "status") {
				ctx.ui.notify(statusLine(ctx), "info");
				return;
			}
			if (action === "help" || action === "?") {
				ctx.ui.notify(
					[
						"/super          toggle",
						"/super on       enable (persists across sessions)",
						"/super off      disable (and clear the saved switch)",
						"/super status   state, profiles, herdr, context",
						"",
						"Flow: recon -> you approve the lanes -> parallel build -> parallel verify.",
						"Artifacts: the digest returns each child's absolute report path.",
					].join("\n"),
					"info",
				);
				return;
			}
			if (action === "on" || action === "off") {
				setEnabled(action === "on", ctx);
				return;
			}
			if (action === "") {
				setEnabled(!enabled, ctx);
				return;
			}
			ctx.ui.notify(`super: unknown argument "${action}" (use /super on|off|status)`, "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		lastRecon = undefined;
		lastCompactAt = 0;
		herdrWarned = false;
		panesLeft = PANE_BUDGET;
		stages.clear();
		live.clear();
		section = loadSection();
		// The mode is machine-wide, but only an interactive root session may be the
		// orchestrator. Background children load ambient extensions and have no UI.
		enabled = ctx.hasUI && readPersisted();
		badge(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		// Repair a missed or late session_start, and pick up a switch another
		// session flipped, before the first run of this turn.
		if (!enabled && ctx.hasUI && readPersisted()) {
			enabled = true;
			badge(ctx);
		}
		if (!enabled) return;
		event.systemPromptOptions.sections.super_subagents = sectionText();
	});

	// The mode is only as good as this gate: build cannot start until a recon
	// finished and the user has sent a turn since. "all" is the explicit
	// autonomous escape hatch and is not gated.
	pi.on("tool_call", (event, ctx) => {
		if (!enabled || event.toolName !== "subagent" || event.parentToolCallId) return;
		const input = event.input as Record<string, unknown>;
		if (input.workflow === SUPER_WORKFLOW) input.workflow = SCRIPT_PATH;
		if (input.workflow !== SCRIPT_PATH) return;
		if (stageOf(input.args as SuperArgs) !== "build" || !ctx.hasUI) return;
		if (!lastRecon) {
			return {
				block: true,
				reason:
					"Super mode checkpoint missing: run stage=recon first, show the user the findings and proposed lanes, and wait for their answer before stage=build.",
			};
		}
		if (countUserMessages(ctx.sessionManager.getEntries()) <= lastRecon.userMessages) {
			return {
				block: true,
				reason:
					"Super mode checkpoint: recon finished but the user has not answered since. Present the recon summary and proposed lanes, ask whether to build, and wait for their reply.",
			};
		}
		return;
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (!enabled || event.toolName !== "subagent") return;
		const input = event.args as Record<string, unknown>;
		if (input.workflow !== SUPER_WORKFLOW && input.workflow !== SCRIPT_PATH) return;
		const stage = stageOf(input.args as SuperArgs);
		stages.set(event.toolCallId, stage);
		if (stage === "recon" || !herdrOn(ctx) || panesLeft <= 0) return;
		void openPanes(ctx, event.toolCallId, input.args as SuperArgs);
	});

	pi.on("tool_execution_update", (event) => {
		const state = live.get(event.toolCallId);
		if (!state) return;
		const details = (event.partialResult as { details?: unknown } | undefined)?.details;
		for (const child of childStates(details)) {
			const lane =
				childLane(child.childId, state.lanes) ??
				(child.childId === "scout" || child.childId === "research" ? state.lanes[0]?.key : undefined);
			if (!lane) continue;
			const signature = `${child.state}|${child.runId ?? ""}`;
			if (state.last.get(child.childId) === signature) continue;
			state.last.set(child.childId, signature);
			writeLine(state, lane, `${child.childId} · ${child.state}${child.agent ? ` · ${child.agent}` : ""}`);
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const stage = stages.get(event.toolCallId);
		stages.delete(event.toolCallId);
		const state = live.get(event.toolCallId);
		if (state) {
			live.delete(event.toolCallId);
			writeLine(state, state.lanes[0]?.key ?? "main", event.isError ? "run failed (tool error)" : "run finished");
			stopTails(state.panes);
		}
		if (stage === "recon" && !event.isError) {
			lastRecon = { userMessages: countUserMessages(ctx.sessionManager.getEntries()), at: Date.now() };
		}
		if ((stage === "build" || stage === "all") && !event.isError) {
			lastRecon = undefined;
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!enabled || event.aborted || !ctx.isIdle()) return;
		const percent = ctx.getContextUsage?.()?.percent;
		if (percent == null || percent < COMPACT_AT) return;
		if (Date.now() - lastCompactAt < COMPACT_COOLDOWN_MS) return;
		lastCompactAt = Date.now();
		ctx.compact({
			customInstructions: compactInstructions(),
			onError: (error) => {
				if (ctx.hasUI) ctx.ui.notify(`super: compaction failed: ${error.message}`, "warning");
			},
		});
	});

	async function openPanes(ctx: ExtensionContext, toolCallId: string, rawArgs: SuperArgs) {
		const lanes = panePlan(rawArgs);
		if (lanes.length === 0) return;
		const safeId = String(toolCallId).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64) || "run";
		const dir = join(SUPER_HOME, "live", safeId);
		try {
			mkdirSync(dir, { recursive: true });
		} catch {
			return;
		}
		const state: LiveRun = { dir, panes: [], lanes, logs: new Map(), last: new Map() };
		for (const lane of lanes) {
			if (panesLeft <= 0) break;
			const logPath = join(dir, `${lane.key}.log`);
			state.logs.set(lane.key, logPath);
			try {
				appendFileSync(logPath, `── super · ${lane.title} ──\n`, "utf8");
			} catch {
				continue;
			}
			const paneId = await splitPane(ctx);
			if (!paneId) break;
			panesLeft--;
			state.panes.push({ id: paneId, lane: lane.key });
			await runPane(paneId, `tail -n +1 -F ${shellQuote(logPath)}`);
			await renamePane(paneId, `super:${lane.key}`);
		}
		if (state.panes.length > 0) live.set(toolCallId, state);
	}

	async function splitPane(ctx: ExtensionContext): Promise<string | undefined> {
		try {
			const result = await pi.exec(
				"herdr",
				["pane", "split", "--current", "--direction", "down", "--cwd", ctx.cwd, "--no-focus"],
				{ timeout: 8000 },
			);
			const paneId = extractPaneId(result.stdout);
			if (paneId) return paneId;
			warnHerdr(ctx, result.stderr || "no pane id in herdr output");
		} catch (error) {
			warnHerdr(ctx, error instanceof Error ? error.message : String(error));
		}
		return undefined;
	}

	async function runPane(paneId: string, command: string) {
		try {
			await pi.exec("herdr", ["pane", "run", paneId, command], { timeout: 5000 });
		} catch {
			// A pane that closed mid-run is not worth failing the workflow over.
		}
	}

	async function renamePane(paneId: string, label: string) {
		try {
			await pi.exec("herdr", ["pane", "rename", paneId, label], { timeout: 5000 });
		} catch {
			// Best-effort label only.
		}
	}

	function warnHerdr(ctx: ExtensionContext, detail: string) {
		if (herdrWarned) return;
		herdrWarned = true;
		if (ctx.hasUI) ctx.ui.notify(`super: herdr panes unavailable (${detail.slice(0, 200)}); logs still write`, "warning");
	}

	function writeLine(state: LiveRun, lane: string, text: string) {
		const logPath = state.logs.get(lane);
		if (!logPath) return;
		const stamp = new Date().toTimeString().slice(0, 8);
		try {
			appendFileSync(logPath, `${stamp} ${text}\n`, "utf8");
		} catch {
			// Logs are a view, never the run's source of truth.
		}
	}

	function stopTails(panes: Pane[]) {
		if (panes.length === 0) return;
		setTimeout(() => {
			for (const pane of panes) {
				void pi.exec("herdr", ["pane", "send-keys", pane.id, "ctrl+c"], { timeout: 5000 }).catch(() => undefined);
			}
		}, 1500);
	}
}
