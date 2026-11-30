# super-subagents

A session mode where the main session is only the orchestrator, and every
substantive step runs as a swarm of focused children in parallel batches:

```
recon swarm ──► CHECKPOINT (user) ──► build swarm ──► dual verify ──► fix once
3 scouts            show findings        1 builder       A functional    1 repair
(structure /         and lanes,          per lane        B edge+quality  + reverify
 reuse / risks)       wait for answer      (parallel)      (parallel)      per FAIL
(+ research when web)                                              FAIL wins
```

Recon costs the wall time of one scout and returns three lenses. Verify costs
the wall time of one verifier and returns two voices. A failed lane gets at
most one automatic repair + reverify, so the common case needs no extra turn.

The orchestrator keeps its context because children run `fresh`, report a
bounded digest, and save the full text as an artifact the parent reads only
when a specific detail matters.

## Enable

```
/super          toggle
/super on       enable (persists across sessions)
/super off      disable
/super status   state, profiles, herdr, context
```

The switch is machine-wide: `/super on` writes `~/.pi/agent/super/state.json`,
and every TUI/RPC session restores it on `session_start` and re-reads it before
the first run of each turn, so `/reload`, `/new`, and a session opened later all
activate automatically. `/super off` clears it.

Subagent children never become orchestrators: foreground children do not load
ambient extensions, and background children have no UI, which is the restore
gate. Children always run `context: "fresh"`.

## How the model calls it

The extension rewrites `workflow: "super"` to the pipeline script, so the model
never types a path:

```js
// 1. recon
subagent({
  workflow: "super",
  args: { stage: "recon", goal: "…", scope: "src/auth, tests/auth", web: true },
  async: false,
  options: { timeoutMs: 1200000 }
})

// 2. after the user approves the lanes
subagent({
  workflow: "super",
  args: {
    stage: "build",
    goal: "…",
    runId: "<runId from the recon digest>",
    context: "Approved: …",
    lanes: [
      { key: "api", title: "API refresh", brief: "…", files: ["src/api.ts"] },
      { key: "ui",  title: "Login UI",   brief: "…", files: ["src/ui/login.tsx"] }
    ]
  },
  async: false,
  options: { timeoutMs: 3600000 }
})
```

`stage: "all"` runs recon + build in one call. It exists for autonomous runs
where the user explicitly said to skip the checkpoint; it is not gated.

## The checkpoint is enforced

`tool_call` blocks `stage: "build"` when either is true:

- no recon has finished in this session, or
- the user has not sent a turn since the recon finished.

The block reason tells the model to present the findings and lanes and wait.
This is what "verify with the user after research and scouting" means in
practice: the build cannot start from the same assistant turn as the recon.
`stage: "all"` is the only escape, and the mode prompt says to use it only when
the user asked to skip the checkpoint. In a headless session (`hasUI: false`)
there is no one to answer, so the gate is skipped.

## Models

All five profiles set `model: inherit`, so every child runs on the main session's
current model. Only `thinking` varies by role: scout `low`, research `medium`,
builder and verifier `high`. An explicit `subagents.agentOverrides.<name>.model`
still wins when the operator wants to pin one role.

## Context discipline

- Children are `fresh`; the parent's unfinished conversation is not copied.
- The workflow returns a bounded digest (≤900 chars per child summary) with the
  absolute artifact path. Full reports are saved by pi-subagents.
- The mode injects the orchestrator contract as a **system prompt section**, not
  as a message, so it is diffed and sent once instead of growing the transcript.
- At `agent_settled`, when context usage is at or above `SUPER_COMPACT_AT`
  (default 60%), the extension compacts with instructions that keep the goal,
  approved lanes, run ids, artifact paths, verdicts, and changed files, and drop
  raw tool output. Cooldown: 2 minutes.

## Herdr

Inside Herdr (TUI only: `HERDR_ENV=1` and `HERDR_PANE_ID`), every build lane gets
a pane below the caller. Each pane tails that lane's live log; the extension
writes workflow child state transitions (`build.api · running · super-builder`,
then `verify.api · completed · super-verifier`). When the run ends the tail is
stopped with Ctrl-C, leaving the log on screen at a shell prompt.

- Panes are created no-focus and never take over the user's pane.
- `HERDR_SUPER_PANES` (default 4) caps panes per session; extra lanes still log.
- Logs live in `~/.pi/agent/super/live/<toolCallId>/<lane>.log`.
- Panes mirror the workflow's child states. They are a live view, not separate
  PTY agent processes; the children run inside pi-subagents either way.
- Outside Herdr nothing changes except the panes.

## Files

| Path | Purpose |
|---|---|
| `extensions/super-subagents.ts` | Toggle, prompt section, checkpoint gate, context guard, Herdr panes. |
| `extensions/super-subagents/super-run.js` | The workflow body run by pi-subagents. Static; all input arrives in `args`. |
| `extensions/super-subagents/lib.ts` | Pure helpers (lane keys, pane ids, checkpoint counting). |
| `extensions/super-subagents/selftest.mts` | `node extensions/super-subagents/selftest.mts`. |
| `agents/super-orchestrator.md` | The injected contract. Also a discoverable agent. |
| `agents/super-scout.md` | Recon swarm lens (structure / reuse / risks) + lane proposals. |
| `agents/super-research.md` | Primary-source research with URLs. |
| `agents/super-builder.md` | One approved lane, tests, report. Also the bounded repair agent. |
| `agents/super-verifier.md` | Independent PASS/FAIL check. Runs as voice A (functional), B (edge+quality), or reverify. |

Installed as symlinks:

```
~/.pi/agent/extensions/super-subagents.ts  -> repo/extensions/super-subagents.ts
~/.pi/agent/extensions/super-subagents/    -> repo/extensions/super-subagents/
~/.pi/agent/agents/super-*.md              -> repo/agents/super-*.md
```

## Limits

- Foreground only (`async: false`): the digest must be in-band for the
  checkpoint and the report. Long builds block the turn; Esc stops them.
- Lanes must not share files. The workflow does not patch conflicts.
- `ok: false` means at least one lane failed its build or `FAIL`ed verification
  (after the one automatic repair when `fix` is enabled); read the lane rows,
  do not treat it as an infrastructure failure.
- `args.fix !== false` enables the single repair + reverify per failed lane.
  Pass `fix: false` for strictly time-boxed runs.
- Artifact paths are pi-subagents-managed temp files; they are stable for the
  session, not a durable project record.
