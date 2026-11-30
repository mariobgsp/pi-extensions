/**
 * Assert-based checks for the super-subagents helpers. Run with:
 *   node extensions/super-subagents/selftest.mts
 * No pi runtime, no model, no session.
 */

import assert from "node:assert/strict";
import {
	childLane,
	childStates,
	compactInstructions,
	countUserMessages,
	extractPaneId,
	keyOf,
	lanePlan,
	panePlan,
	shellQuote,
	stageOf,
	stripFrontmatter,
} from "./lib.ts";

// Stages are closed; anything unknown is the safe recon stage.
assert.equal(stageOf(undefined), "recon");
assert.equal(stageOf({ stage: "recon" }), "recon");
assert.equal(stageOf({ stage: "build" }), "build");
assert.equal(stageOf({ stage: "all" }), "all");
assert.equal(stageOf({ stage: "verify" }), "recon");

// keyOf mirrors super-run.js.
assert.equal(keyOf("API / Auth Refresh", "lane-1"), "api-auth-refresh");
assert.equal(keyOf("../../etc/passwd", "lane-2"), "etc-passwd");
assert.equal(keyOf("", "lane-3"), "lane-3");
assert.equal(keyOf("a".repeat(40), "lane-4"), "a".repeat(24));

// Lanes accept strings and objects, cap at 4, and de-duplicate keys.
const lanes = lanePlan({
	lanes: [
		"Auth",
		{ key: "API", title: "API routes", files: ["src/api.ts", 42, " src/rest.ts "] },
		{ title: "Docs" },
		{ key: "auth", title: "Duplicate" },
		{ key: "ignored", title: "Fifth lane is dropped" },
	],
});
assert.equal(lanes.length, 4);
assert.deepEqual(lanes.map((lane) => lane.key), ["lane-1", "api", "lane-3", "auth"]);
assert.deepEqual(lanes[1].files, ["src/api.ts", "src/rest.ts"]);
assert.equal(lanes[2].title, "Docs");

// Panes: recon none, build one per lane, build without lanes one main pane.
assert.deepEqual(panePlan({ stage: "recon", lanes: ["a"] }), []);
assert.deepEqual(panePlan({ stage: "build", lanes: ["a", "b"] }).map((lane) => lane.key), ["lane-1", "lane-2"]);
assert.deepEqual(panePlan({ stage: "build" }).map((lane) => lane.key), ["main"]);
assert.deepEqual(panePlan({ stage: "all", lanes: [] }).map((lane) => lane.key), ["main"]);

// Workflow child ids map back to their lane; recon swarm children do not.
const planned = lanePlan({ lanes: [{ key: "api" }, { key: "ui" }] });
assert.equal(childLane("build.api", planned), "api");
assert.equal(childLane("verify.ui", planned), "ui");
assert.equal(childLane("verify2.api", planned), "api");
assert.equal(childLane("fix.ui", planned), "ui");
assert.equal(childLane("reverify.api", planned), "api");
assert.equal(childLane("scout.structure", planned), undefined);
assert.equal(childLane("scout.reuse", planned), undefined);
assert.equal(childLane("scout.risks", planned), undefined);
assert.equal(childLane("research", planned), undefined);
assert.equal(childLane("scout", planned), undefined);
assert.equal(childLane("build.other", planned), undefined);

// Herdr JSON envelope, plus the regex fallback for non-JSON output.
assert.equal(
	extractPaneId(JSON.stringify({ ok: true, result: { pane: { pane_id: "w1:p7", tab_id: "w1:t1" } } })),
	"w1:p7",
);
assert.equal(extractPaneId('noise "pane_id": "w2:p3" noise'), "w2:p3");
assert.equal(extractPaneId("not json"), undefined);
assert.equal(extractPaneId(""), undefined);

// Shell quoting keeps a path as one word.
assert.equal(shellQuote("/tmp/a b.log"), "'/tmp/a b.log'");
assert.equal(shellQuote("it's"), `'it'\\''s'`);

// Frontmatter is stripped for the injected system section.
assert.equal(stripFrontmatter("---\nname: x\n---\nBody\n"), "Body");
assert.equal(stripFrontmatter("No frontmatter"), "No frontmatter");
assert.equal(stripFrontmatter("---\nname: x\n"), "---\nname: x");

// Only real user turns satisfy the recon checkpoint.
const entries = [
	{ type: "session" },
	{ type: "message", message: { role: "user" } },
	{ type: "message", message: { role: "assistant" } },
	{ type: "message", message: { role: "toolResult" } },
	{ type: "custom", customType: "super-mode" },
	{ type: "message", message: { role: "user" } },
];
assert.equal(countUserMessages(entries), 2);
assert.equal(countUserMessages([]), 0);

// Workflow progress rows are read defensively.
assert.deepEqual(childStates(undefined), []);
assert.deepEqual(
	childStates({
		workflowChildren: {
			children: [
				{ childId: "build.api", state: "running", agent: "super-builder", runId: "r1" },
				{ childId: 42, state: "running" },
				{ childId: "verify.api", state: "completed" },
			],
		},
	}),
	[
		{ childId: "build.api", state: "running", agent: "super-builder", runId: "r1" },
		{ childId: "verify.api", state: "completed", agent: undefined, runId: undefined },
	],
);

assert.ok(compactInstructions().includes(".pi/super/runs/"));

console.log("super-subagents selftest: ok");
