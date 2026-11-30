// super-run.js — the super-mode swarm pipeline, executed by pi-subagents' workflow sandbox.
//
// The sandbox has no filesystem, shell, or host globals: every input arrives in
// `args` and every child runs through `runs.all`. That is deliberate. This file
// is invoked as:  subagent({ workflow: "super", args: {...}, async: false })
// and the extension rewrites "super" to this file's absolute path.
//
// Pipeline contract (keep in sync with super-subagents/lib.ts):
//   recon:  3-scout swarm (structure / reuse / risks) + research when args.web
//   build:  one builder per approved lane, in parallel
//           then two verifiers per lane in one parallel batch (functional + edge)
//           then at most one repair builder + one reverify per failed lane
//   all:    recon then build+verify in a single call (autonomous runs only)
//
// Every child writes or receives a full report under .pi/super/runs/<runId>/.
// The return value is a bounded digest: the parent never sees a full report
// unless it reads the artifact on purpose.

const str = function (value, max) {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
};

const clip = function (value, max) {
	const text = typeof value === "string" ? value : "";
	return text.length > max ? text.slice(0, max).trimEnd() + "\n…[" + (text.length - max) + " chars in the artifact]" : text;
};

// Child output can carry a runtime save footer and an acceptance report; the
// digest needs neither.
const clean = function (value) {
	if (typeof value !== "string") return "";
	let text = value;
	const saved = text.indexOf("\nOutput saved to:");
	if (saved > 0) text = text.slice(0, saved);
	const cut = text.indexOf("\n\n```acceptance-report");
	if (cut > 0) text = text.slice(0, cut);
	return text.trim();
};

const keyOf = function (value, fallback) {
	const raw = String(value || fallback)
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-_.]+|[-_.]+$/g, "");
	return raw.slice(0, 24) || fallback;
};

const goal = str(args.goal, 4000);
if (!goal) return { ok: false, error: "args.goal is required (1-4000 characters)." };

const stage = args.stage === "build" || args.stage === "all" ? args.stage : "recon";
const web = args.web === true;
const verify = args.verify !== false;
const fix = args.fix !== false;
const scope = str(args.scope, 2000);
const notes = str(args.context, 3000);

const runId = /^[a-z0-9][a-z0-9-]{0,47}$/.test(String(args.runId || ""))
	? String(args.runId)
	: "r" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);

const dir = ".pi/super/runs/" + runId;
const out = function (name) {
	return dir + "/" + name + ".md";
};

// ---- lanes ----------------------------------------------------------------
const rawLanes = Array.isArray(args.lanes) ? args.lanes.slice(0, 4) : [];
const lanes = [];
rawLanes.forEach(function (value, index) {
	const object = value && typeof value === "object" ? value : {};
	const title = typeof value === "string" ? str(value, 80) : str(object.title, 80);
	const brief = typeof value === "string" ? str(value, 3000) : str(object.brief, 3000);
	const files = (Array.isArray(object.files) ? object.files : []).slice(0, 12).map(function (file) {
		return str(file, 300);
	}).filter(Boolean);
	lanes.push({
		key: keyOf(typeof value === "string" ? "" : object.key, "lane-" + (index + 1)),
		title: title || "Lane " + (index + 1),
		brief: brief || goal,
		files: files,
	});
});
const seen = {};
lanes.forEach(function (lane, index) {
	if (seen[lane.key]) lane.key = lane.key + "-" + (index + 1);
	seen[lane.key] = true;
});

if (stage === "build" && lanes.length === 0) {
	return {
		ok: false,
		error:
			"stage=build needs the approved lanes. Run stage=recon first, show the user the finding and proposed lanes, wait for their answer, then pass lanes: [{title, brief, files}].",
	};
}

// Autonomous runs still need one lane so the builder contract is the same.
const workLanes = lanes.length > 0 ? lanes : [{ key: "main", title: "Main change", brief: goal, files: [] }];

const filesOf = function (lane) {
	return lane.files.length ? lane.files.join(", ") : "(not narrowed; find them in recon)";
};

const reconBlock = function (rows) {
	return rows
		.map(function (row) { return row.name + " report: " + (row.artifact || "(inline)") + "\n" + clip(row.summary, 600); })
		.join("\n\n");
};

const rowOf = function (name, result) {
	return {
		name: name,
		ok: result ? result.ok === true : false,
		state: result ? String(result.status || result.state || (result.ok === true ? "completed" : "failed")) : "failed",
		runId: result ? result.runId : undefined,
		artifact: result ? result.outputArtifactPath || result.outputReference : undefined,
		summary: clip(result ? clean(result.output) : "", 700),
		verdict: result ? verdictOf(result.output) : "UNKNOWN",
	};
};

const verdictOf = function (value) {
	const match = /^\s*(PASS|FAIL)\b/i.exec(clean(value));
	return match ? match[1].toUpperCase() : "UNKNOWN";
};

// Two verifier voices per lane: FAIL wins, PASS needs both, else UNKNOWN.
const combinedVerdict = function (a, b) {
	if (a === "FAIL" || b === "FAIL") return "FAIL";
	if (a === "PASS" && b === "PASS") return "PASS";
	return "UNKNOWN";
};

// ---- stage: recon (swarm of 3 scouts + optional research) ------------------
const reconRows = [];
if (stage !== "build") {
	const common = [
		"Goal:\n" + goal,
		"Scope:\n" + (scope || "the current repository"),
		"",
		"You are one of three parallel scouts mapping the same goal. Do not implement.",
	].join("\n");

	const lenses = [
		{
			key: "scout.structure",
			label: "Scout: structure + data flow",
			file: "recon-scout-structure",
			focus: "Lead on: exact files and line ranges to touch, entry points, and the data flow through them. Keep helpers, tests, and risks to one line each.",
		},
		{
			key: "scout.reuse",
			label: "Scout: reuse + proof",
			file: "recon-scout-reuse",
			focus: "Lead on: existing helpers, types, patterns, and tests the builder must reuse, plus the test/build commands and fixtures that prove this area. Keep file lists and risks to one line each.",
		},
		{
			key: "scout.risks",
			label: "Scout: risks + lanes",
			file: "recon-scout-risks",
			focus: "Lead on: constraints, coupling, migrations, generated files, platform differences, unknowns, and the lane cut. Propose 1-4 independent build lanes with disjoint file sets (one lane if cohesive, and say why splitting would be worse).",
		},
	];

	const launches = lenses.map(function (lens) {
		return {
			key: lens.key,
			label: lens.label,
			agent: "super-scout",
			context: "fresh",
			timeoutMs: 900000,
			output: out(lens.file),
			task: [
				common,
				lens.focus,
				"Then propose 1-4 independent build lanes whose file sets do not overlap. For each lane give: title, brief, files.",
				"Final response <= 18 lines, no full code listings. This response is the artifact.",
			].join("\n"),
		};
	});
	if (web) {
		launches.push({
			key: "research",
			label: "Research: external evidence",
			agent: "super-research",
			context: "fresh",
			timeoutMs: 900000,
			output: out("recon-research"),
			task: [
				"Goal:\n" + goal,
				"",
				"Find the external evidence a builder must not guess: current official docs, version-specific behavior, known pitfalls, and better-known alternatives.",
				"Cite the exact URL for each claim. Mark inference as inference. Stop when the decision-relevant gaps are covered.",
				"Final response <= 18 lines: findings, sources, what remains uncertain. This response is the artifact.",
			].join("\n"),
		});
	}

	const found = await runs.all(launches);
	found.forEach(function (result, index) {
		reconRows.push(rowOf(launches[index].key, result));
	});
}

const nextForRecon =
	"Checkpoint: reconcile the three scout lenses (structure / reuse / risks) plus research, summarize findings, risks, and proposed lanes for the user, and ask whether to build. Where scouts disagree on files, prefer their intersection and mark the rest unknown. Do not call stage=build until the user answers.";
const nextForBuild =
	"Report per-lane PASS/FAIL (dual-verifier verdict + any fix/reverify outcome), changed files, and artifact paths to the user. Read an artifact only when a specific detail is needed; never paste full reports.";

// Autonomous runs must not build on top of a failed recon: at least one scout
// lens must have succeeded (research alone is not a map of the code).
if (stage === "all" && reconRows.length > 0 && !reconRows.some(function (row) { return row.ok && row.name.indexOf("scout.") === 0; })) {
	return {
		ok: false,
		stage: stage,
		runId: runId,
		checkpoint: false,
		recon: reconRows,
		lanes: [],
		error: "Recon failed; nothing was built.",
		next: "Report the recon failure to the user and stop. Do not build on a failed recon.",
	};
}

// ---- stage: build ---------------------------------------------------------
const laneRows = [];
if (stage === "recon") {
	return {
		ok: true,
		stage: "recon",
		runId: runId,
		checkpoint: true,
		recon: reconRows,
		next: nextForRecon,
	};
}

const reconDigest = reconRows.length ? "\n\nRecon digest (full reports on disk):\n" + reconBlock(reconRows) : "";
const approved = notes ? "\n\nApproved notes from the orchestrator:\n" + notes : "";

const builders = await runs.all(
	workLanes.map(function (lane) {
		return {
			key: "build." + lane.key,
			label: "Build: " + lane.title,
			agent: "super-builder",
			context: "fresh",
			timeoutMs: 1800000,
			output: out("build-" + lane.key),
			task: [
				"Goal:\n" + goal,
				"Approved lane: " + lane.title,
				"Lane brief:\n" + lane.brief,
				"Files or area:\n" + filesOf(lane),
				"",
				"Implement only this lane. Do not touch files another lane owns; if the brief is wrong, make the smallest correct change and say so.",
				"Reuse existing helpers and match the surrounding style. Add no dependency unless the task requires it.",
				"Run the relevant test or build command and record the exact command and outcome.",
				"Final response <= 15 lines: changed files, commands + results, anything unverified. It is saved as this lane's report.",
				reconDigest,
				approved,
			].join("\n"),
		};
	}),
);

// Dual verifiers per lane in a single parallel batch: functional (A) + edge (B).
let checksA = [];
let checksB = [];
if (verify) {
	const launches = [];
	workLanes.forEach(function (lane, index) {
		const builder = builders[index];
		const builderText = clip(clean(builder ? builder.output : ""), 1200);
		const builderArtifact = builder ? builder.outputArtifactPath || builder.outputReference : undefined;
		launches.push({
			key: "verify." + lane.key,
			label: "Verify (functional): " + lane.title,
			agent: "super-verifier",
			context: "fresh",
			timeoutMs: 1200000,
			output: out("verify-" + lane.key),
			task: [
				"Focus A (functional). Verify lane \"" + lane.title + "\" against the goal. Do not trust the builder's claims.",
				"Goal:\n" + goal,
				"Lane brief:\n" + lane.brief,
				"",
				"Check: requirements met, callers unbroken, relevant tests/build pass, builder claims match the diff (`git status --short`, `git diff`).",
				"Builder summary:\n" + (builderText || "(no summary returned)"),
				"Builder report: " + (builderArtifact || "(none)"),
				"",
				"First line: exactly PASS or FAIL. Then at most 12 findings as `path:line - issue - fix`.",
				"Final response <= 18 lines. This response is the artifact.",
			].join("\n"),
		});
		launches.push({
			key: "verify2." + lane.key,
			label: "Verify (edge): " + lane.title,
			agent: "super-verifier",
			context: "fresh",
			timeoutMs: 1200000,
			output: out("verify2-" + lane.key),
			task: [
				"Focus B (edge + quality). Verify lane \"" + lane.title + "\" against the goal. Do not trust the builder's claims.",
				"Goal:\n" + goal,
				"Lane brief:\n" + lane.brief,
				"",
				"Check: edge cases, error paths, validation, security, accessibility, scope creep into another lane, unrelated edits in the diff, tests that assert implementation instead of behavior or were weakened to pass.",
				"Inspect the diff (`git status --short`, `git diff`), read changed files and immediate callers, run the relevant tests or build.",
				"Builder summary:\n" + (builderText || "(no summary returned)"),
				"Builder report: " + (builderArtifact || "(none)"),
				"",
				"First line: exactly PASS or FAIL. Then at most 12 findings as `path:line - issue - fix`.",
				"Final response <= 18 lines. This response is the artifact.",
			].join("\n"),
		});
	});
	const found = await runs.all(launches);
	workLanes.forEach(function (lane, index) {
		checksA[index] = rowOf("verifier-functional", found[index * 2]);
		checksB[index] = rowOf("verifier-edge", found[index * 2 + 1]);
	});
}

// One bounded repair pass per failed lane, then one reverify each.
let fixes = [];
let reverifies = [];
const needsFix = function (index) {
	if (!fix || !verify) return false;
	const buildRow = rowOf("builder", builders[index]);
	if (!buildRow.ok) return true;
	const verdict = combinedVerdict(checksA[index] ? checksA[index].verdict : "UNKNOWN", checksB[index] ? checksB[index].verdict : "UNKNOWN");
	return verdict === "FAIL";
};
const failedIndexes = workLanes.map(function (lane, index) { return index; }).filter(needsFix);
if (failedIndexes.length > 0) {
	const fixLaunches = failedIndexes.map(function (index) {
		const lane = workLanes[index];
		const builder = builders[index];
		const findings = clip(
			"A:\n" + (checksA[index] ? checksA[index].summary : "(none)") +
			"\n\nB:\n" + (checksB[index] ? checksB[index].summary : "(none)"),
			2000,
		);
		return {
			key: "fix." + lane.key,
			label: "Fix: " + lane.title,
			agent: "super-builder",
			context: "fresh",
			timeoutMs: 1200000,
			output: out("fix-" + lane.key),
			task: [
				"Repair lane \"" + lane.title + "\" against the goal. A previous attempt failed verification.",
				"Goal:\n" + goal,
				"Lane brief:\n" + lane.brief,
				"Files or area:\n" + filesOf(lane),
				"",
				"Fix ONLY the verifier findings below, smallest change first. Do not expand scope, do not touch another lane's files, do not weaken a check to make a test pass.",
				"Previous builder summary:\n" + (clip(clean(builder ? builder.output : ""), 1200) || "(none)"),
				"Verifier findings to fix:\n" + findings,
				"Run the relevant test or build command and record the exact command and outcome.",
				"Final response <= 15 lines: changed files, commands + results, anything unverified. It is saved as this lane's report.",
				reconDigest,
				approved,
			].join("\n"),
		};
	});
	const fixed = await runs.all(fixLaunches);
	const reverifyLaunches = [];
	failedIndexes.forEach(function (laneIndex, fixPosition) {
		const lane = workLanes[laneIndex];
		const fixResult = fixed[fixPosition];
		fixes[laneIndex] = rowOf("fix", fixResult);
		if (fixResult && fixResult.ok === true) {
			reverifyLaunches.push({
				key: "reverify." + lane.key,
				laneIndex: laneIndex,
				label: "Reverify: " + lane.title,
				agent: "super-verifier",
				context: "fresh",
				timeoutMs: 900000,
				output: out("reverify-" + lane.key),
				task: [
					"Reverify repaired lane \"" + lane.title + "\" against the goal. Do not trust the repair claims.",
					"Goal:\n" + goal,
					"Lane brief:\n" + lane.brief,
					"",
					"Inspect the diff, read changed files and callers, run the relevant tests or build.",
					"Repair summary:\n" + (clip(clean(fixResult.output), 1200) || "(none)"),
					"Repair report: " + (fixResult.outputArtifactPath || fixResult.outputReference || "(none)"),
					"",
					"First line: exactly PASS or FAIL. Then at most 12 findings as `path:line - issue - fix`.",
					"Final response <= 18 lines. This response is the artifact.",
				].join("\n"),
			});
		}
	});
	if (reverifyLaunches.length > 0) {
		const rechecked = await runs.all(reverifyLaunches);
		rechecked.forEach(function (result, i) {
			const laneIndex = reverifyLaunches[i].laneIndex;
			reverifies[laneIndex] = rowOf("reverifier", result);
		});
	}
}

workLanes.forEach(function (lane, index) {
	const buildRow = rowOf("builder", builders[index]);
	if (!verify) {
		laneRows.push({ key: lane.key, title: lane.title, build: buildRow, verify: null, fix: null, reverify: null });
		return;
	}
	const checkA = checksA[index];
	const checkB = checksB[index];
	const verdict = reverifies[index] ? reverifies[index].verdict : combinedVerdict(checkA ? checkA.verdict : "UNKNOWN", checkB ? checkB.verdict : "UNKNOWN");
	const summary = reverifies[index]
		? "reverify " + reverifies[index].verdict + ": " + reverifies[index].summary
		: clip("A " + (checkA ? checkA.verdict : "?") + ": " + (checkA ? checkA.summary : "(none)") + "\n---\nB " + (checkB ? checkB.verdict : "?") + ": " + (checkB ? checkB.summary : "(none)"), 900);
	laneRows.push({
		key: lane.key,
		title: lane.title,
		build: buildRow,
		verify: {
			ok: reverifies[index] ? reverifies[index].ok : (checkA ? checkA.ok : false) && (checkB ? checkB.ok : false),
			state: reverifies[index] ? reverifies[index].state : ((checkA ? checkA.state : "") + "+" + (checkB ? checkB.state : "")),
			runId: reverifies[index] ? reverifies[index].runId : undefined,
			artifact: reverifies[index] ? reverifies[index].artifact : undefined,
			verdict: verdict,
			summary: summary,
			checks: [checkA, checkB],
		},
		fix: fixes[index] || null,
		reverify: reverifies[index] || null,
	});
});

return {
	ok: laneRows.every(function (lane) { return lane.build.ok && (!lane.verify || lane.verify.verdict !== "FAIL"); }),
	stage: stage,
	runId: runId,
	checkpoint: false,
	recon: reconRows,
	lanes: laneRows,
	next: nextForBuild,
};
