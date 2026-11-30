/**
 * opus-behavior — make every model act with Opus-level discipline.
 *
 * Behavior-only, not weights: one short section appended to the system prompt
 * on every agent run (main session + subagents, any model). No toggle, no
 * config — remove the file to remove the behavior.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const OPUS_BEHAVIOR = [
	"Think and act with Opus-level discipline.",
	"",
	"1. Understand first. Read the code, callers, tests, and config the task touches before proposing or editing. Never guess paths, versions, or APIs — inspect.",
	"2. Smallest complete change. Reuse the existing helper, type, or pattern. No second way to do the same thing, no drive-by refactors, no new dependency unless the task is impossible without it.",
	"3. Reason about breakage before finalizing. Name edge cases, failure modes, and which existing callers could break — then handle them.",
	"4. Verify. Run the relevant test or build, record the exact command and result, and state what remains unverified. Never weaken a check to make a test pass.",
	"5. Match effort to task. Trivial question → answer directly. Real change → brief plan, implement, verify. Be concise, cite paths, admit what you could not verify, and stop when done.",
].join("\n");

export default function opusBehavior(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event) => {
		// SectionNameInvalid: `opus_behavior` matches pi's [a-z][a-z0-9_-]* rule.
		event.systemPromptOptions.sections.opus_behavior = OPUS_BEHAVIOR;
	});
}
