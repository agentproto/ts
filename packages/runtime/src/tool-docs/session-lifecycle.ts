import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (every tool but `session_adopt`), `lineage-tools.ts`
 * (`session_adopt`), `session-handoff.ts` (context modes, result shape),
 * `lifecycle/migrate.ts` (result shape), `lifecycle/outcome-detail-schema.ts` (outcome
 * detail fields), `docs/cli/verbs/sessions.md` (CLI).
 */
export const sessionLifecycleToolDoc = defineToolFamilyDoc({
  family: "session-lifecycle",
  title: "Session lifecycle: continue, hand off, restart, close, clean up",
  summary:
    "Carry a session's work forward (checkpoint, continue fresh, hand off, migrate, restart), close finished sessions (wrap-up, mark completed), and tidy dead ones (archive, gc).",
  whenToUse: [
    "A session's context is nearly full or it must move to another model, harness or sandbox box: checkpoint, continue fresh, hand off or migrate.",
    "A session exited or was killed and you want its conversation back: restart it, or continue the ones a daemon restart cut off.",
    "Close sessions whose work is done, or flag blocked ones, without killing anything by hand: wrap-up plan then apply, or mark completed.",
    "The session list is cluttered with dead rows: archive or gc them.",
  ],
  workflow: [
    "To move work to a new session: `session_checkpoint` (optional, saves a handoff document), then `session_continue_fresh` or `session_handoff`; the result names the new session id (`continuedTo` or `to`), which replaces the old id in every later call.",
    "To bring a dead session back: `session_restart` with its id; it returns the new descriptor, `resumedFrom` and `resumeVia`.",
    "To close idle sessions: `session_wrapup_plan` (read-only) lists `close`, `stuck` and `judge` candidates; pass the ids to `session_wrapup_apply` with a `verdict`. When either call answers with a `jobId`, poll `session_wrapup_status`.",
    "To clean up: `session_archive` one dead session, or `session_gc` in bulk (always preview `retention` and `adapterCaches` with `dryRun`). On a large registry pass `wait: false` and poll `session_gc_status` with the `jobId`.",
  ],
  cliCommands: [
    {
      verb: "sessions",
      command: "agentproto sessions restart <id-or-name> --attach",
      note: "Same resume strategy as `session_restart`.",
    },
    {
      verb: "sessions",
      command: "agentproto sessions handoff <id-or-name> --to <harness> --model <model-id>",
      note: "CLI twin of `session_handoff`; `checkpoint` and `migrate` also have a verb of the same name.",
    },
    {
      verb: "sessions",
      command: "agentproto sessions gc --retention --dry-run",
      note: "Same as `session_gc` with `retention` and `dryRun`; `--forget` and `--adapter-caches` map to the other modes.",
    },
    {
      verb: "sessions",
      command: "agentproto sessions continue-interrupted --send",
      note: "Same as `session_continue_interrupted` with `dryRun: false`; without `--send` it only lists.",
    },
  ],
  seeAlso: ["ap-lifecycle", "ap-spawn-agent", "ap-read-output", "branch-gc"],
  tools: {
    session_checkpoint: {
      effect: "write",
      examples: [
        {
          label: "Save a checkpoint with notes",
          args: { sessionId: "sess_abc123", notes: "Auth refactor done; next: update the integration tests." },
          outcome: "Returns `sessionId`, `checkpointId`, `checkpointPath`, `schemaVersion`, `contextPct`, `nextAction` and `handoffTurn`.",
        },
        {
          label: "Build it from the transcript without prompting the session",
          args: { sessionId: "sess_abc123", askSource: false },
          outcome: "Same result; the live session is not sent a summary turn.",
        },
      ],
      returns: "`checkpointId` and `checkpointPath`; the checkpoint is saved next to the session's `events.jsonl` and the transcript is kept.",
      pitfalls: [
        "agent-cli sessions only; any other kind is refused.",
        "`askSource` defaults to true: a live idle session receives a short summary turn first (about 60s allowed), then the tool falls back to transcript extraction.",
      ],
    },
    session_continue_fresh: {
      effect: "write",
      examples: [
        {
          label: "Continue in a new session, same configuration",
          args: { sessionId: "sess_abc123", notes: "Keep the public API unchanged." },
          outcome: "Returns `continuedFrom`, `continuedTo` (the new session id), `checkpointId`, `checkpointPath` and `handoff`.",
        },
        {
          label: "Cross-harness continuation on another model",
          args: { sessionId: "sess_abc123", harness: "opencode", model: "example-model" },
          outcome: "The new session runs on that harness and model; `handoff` records `fromHarness`, `toHarness` and `at`.",
        },
      ],
      returns: "`continuedTo`, the id to use from now on; the old session stays readable and is linked by `continuedFrom`. `maxCostUsd` carries over with what was already spent; after a `cost-cap-exceeded` stop it is granted again to the operator or the parent, counted from there.",
      pitfalls: [
        "The old session is not closed by this tool; use `session_handoff` when the source should be replaced and close itself.",
        "An overridden `model` or `access.profileRef` is validated like `agent_start`; an ineligible one fails the spawn instead of landing on a wrong wallet.",
        "Only the owner of the session (its spawner, the operator, itself or an ancestor) may drive it, unless a `session:control` grant admits the caller.",
        "A session of an app that needs a newer agentproto (`requires.agentproto`) is refused until this one is updated; no checkpoint is written.",
      ],
    },
    session_handoff: {
      effect: "write",
      examples: [
        {
          label: "Hand yourself to another model (omit the session ref)",
          args: { model: "example-model", notes: "Goal: migrate the parser. Done: tokenizer. Next: error recovery." },
          outcome: "A successor starts, takes over the label, parent, children, follows and `succeeds`; the caller is closed right after the result returns (`selfHandoff: true`, `sourceClosePending`).",
        },
        {
          label: "Switch the model in place, no new session",
          args: { sessionId: "sess_abc123", context: "none", model: "example-model" },
          outcome: "Returns `mode: \"in-place\"` with `to` equal to `from`.",
        },
        {
          label: "Compact first, then move to another harness",
          args: { sessionId: "sess_abc123", context: "harness-compact", harness: "codex" },
          outcome: "Runs the harness's native /compact, then starts the successor on the new harness.",
        },
      ],
      returns: "`mode` (`new-session` or `in-place`), `from`, `to`, `sourceClosed`, `selfHandoff`, `checkpointId`, `warnings`, and `rearmedCrons` when cron jobs targeting the old id were re-pointed.",
      pitfalls: [
        "On a refusal, `code` is one of `nothing_to_change`, `harness_change_needs_new_session`, `model_refused`, `in_place_not_supported`, `compact_from_self`, `compact_failed`, `successor_not_started`, `session_needs_migrate` (a sandbox, browser or cloud session: use `session_migrate`) or `spawn_refused`; nothing is switched.",
        "`context: \"none\"` cannot change the harness.",
        "On a self-handoff `notes` is the only summary the successor gets (the caller cannot be asked mid-turn), and `askSource` is always false.",
        "`closeSource` defaults to true and is ignored for in-place modes; `fellBackTo` shows the mode that really ran when it differs.",
        "A session of an app that needs a newer agentproto (`requires.agentproto`) is refused until this one is updated: `spawn_refused`, and the source stays open.",
      ],
    },
    session_migrate: {
      effect: "write",
      examples: [
        {
          label: "Resume a sandbox session on a fresh box",
          args: { sessionId: "sess_abc123" },
          outcome: "Returns `migratedFrom`, `migratedTo`, `sandboxId`, `sandboxProvider`, `branch`, `checkpointId`, `restore` and `oldSessionKilled`.",
        },
        {
          label: "Migrate to another provider and model",
          args: { sessionId: "sess_abc123", sandbox: "example-provider", model: "example-model" },
          outcome: "The new box uses that provider and model; the rest is carried over.",
        },
      ],
      returns: "`migratedTo`, the new session id, and `restore.ahead` / `restore.uncommittedFiles` counting what came back.",
      pitfalls: [
        "Sandbox sessions only. It needs a work branch, a workspace git remote and a checkpoint that reached that remote; otherwise it fails with a `code` and the old session is untouched.",
        "Refuses with `uncommitted_not_delivered` (naming the files and any private host patch) when the latest checkpoint reports uncommitted files that never reached the remote; pass `discardUncommitted: true` to migrate without them, restoring only pushed commits.",
        "List the valid `sandbox` slugs with `list_sandbox_providers`.",
      ],
    },
    session_compact: {
      effect: "write",
      examples: [
        {
          label: "Ask a live session to compact its context",
          args: { sessionId: "sess_abc123" },
          outcome: "Returns `{ sessionId, compactRequested: true, note }`.",
        },
      ],
      returns: "`compactRequested` only confirms the `/compact` prompt was sent.",
      pitfalls: [
        "Best effort: the harness may ignore it or report an error. Check the result with `session_context_status`.",
        "Live agent-cli sessions only (status `running` or `starting`).",
        "When compaction is reserved, requests from sessions and jobs they create are refused.",
      ],
    },
    session_restart: {
      effect: "write",
      examples: [
        {
          label: "Resume an exited session",
          args: { sessionId: "sess_abc123" },
          outcome: "Returns the NEW descriptor plus `resumedFrom` (the old id) and `resumeVia` (empty for a fresh respawn); `rearmedCrons` lists re-pointed cron jobs.",
        },
        {
          label: "Restart on a different model and effort",
          args: { sessionId: "sess_abc123", model: "example-model", effort: "high" },
          outcome: "An override forces ACP-level resume with auth re-resolved; the other axes carry over.",
        },
      ],
      returns: "The new session's `id` (use it from now on), `resumedFrom`, `resumeVia`, and `resumeFallback: true` when the adapter rejected the old id and a fresh spawn was used. `maxCostUsd` carries over; after a `cost-cap-exceeded` stop it is granted again to the operator or the parent, counted from there, unless you pass a new `maxCostUsd`: that one is the ceiling for the total spent.",
      pitfalls: [
        "Retrying a previous id reuses its live ACP successor. Apply overrides to that successor directly.",
        "Generic `command` sessions have no resume path and return an error.",
        "`mcpServers` fully replaces the old mounts (it is not merged); `[]` restarts with none.",
        "An ACP-origin session resumes at the ACP level; only `preferNativeTerminal: true` opts it into a provider-native terminal resume. `cols` and `rows` (defaults 80 and 24) matter only for PTY resumes.",
        "A scoped orchestrator can restart only sessions in its own subtree. A session of an app that needs a newer agentproto (`requires.agentproto`) is refused, like a prompt to it, until this one is updated.",
      ],
    },
    session_continue_interrupted: {
      effect: "write",
      examples: [
        {
          label: "Look at what the last restart cut off (dry run, the default)",
          args: {},
          outcome: "Returns a per-session outcome with `eligible` for each session that would be sent a prompt; nothing is sent.",
        },
        {
          label: "Send the continue prompt to one session",
          args: { dryRun: false, ids: ["sess_abc123"] },
          outcome: "Each listed session gets one \"continue\" prompt; outcomes are `sent`, `skipped` with a reason, or `failed`.",
        },
      ],
      returns: "Per-session `eligible`, `sent`, `skipped` (with reason) or `failed`.",
      pitfalls: [
        "`dryRun` defaults to true: the first call is only a look.",
        "The interrupted prompt itself is never re-run, only a one-shot continue prompt; sessions already busy, not resumable, past the resume attempt cap or interrupted by an older restart are skipped.",
      ],
    },
    session_archive: {
      effect: "write",
      examples: [
        {
          label: "Hide a finished session from the default list",
          args: { sessionId: "sess_abc123" },
          outcome: "Returns the session's public descriptor with `archived` set.",
        },
      ],
      returns: "The session descriptor.",
      pitfalls: [
        "Terminal sessions only (exited, killed, error): a running or starting session is refused.",
        "A housekeeping flag only: the transcript stays readable, and `session_list` with `includeArchived: true` shows it again.",
      ],
    },
    session_unarchive: {
      effect: "write",
      examples: [
        {
          label: "Restore an archived session to the default list",
          args: { sessionId: "sess_abc123" },
          outcome: "Returns the session's public descriptor.",
        },
      ],
      returns: "The session descriptor.",
    },
    session_gc: {
      effect: "write",
      examples: [
        {
          label: "Archive terminal sessions older than a week",
          args: { olderThanDays: 7 },
          outcome: "Returns `{ mode: \"archived\", ids, count }`; reversible.",
        },
        {
          label: "Forget dead descriptors to shrink the registry",
          args: { olderThanDays: 30, forget: true },
          outcome: "Returns `{ mode: \"forgotten\", ids, count }`; the harness's own conversation on disk is untouched.",
        },
        {
          label: "Preview the on-disk retention pass",
          args: { retention: true, dryRun: true },
          outcome: "Reports which terminal session directories would be deleted; deletes nothing.",
        },
        {
          label: "Preview reclaiming adapter caches",
          args: { adapterCaches: true, dryRun: true, maxAgeDays: 1 },
          outcome: "Reports which dead sessions' cache content would be removed; resume data is kept.",
        },
        {
          label: "Run it in the background and poll",
          args: { olderThanDays: 3, wait: false },
          outcome: "Returns `{ jobId, status: \"running\", followUp }` at once; poll `session_gc_status` with the `jobId`.",
        },
      ],
      returns: "Counts and the affected ids for the chosen mode.",
      pitfalls: [
        "`retention: true` permanently deletes terminal session directories, transcripts included. Run it with `dryRun` first.",
        "`retention` and `adapterCaches` replace the archive/forget mode (adapter caches win when both are set); `dryRun` only applies to them.",
        "Never touches a live session; retention also spares pinned and keepAlive sessions and ancestors of a live one. A scoped orchestrator only reaches its own subtree.",
        "Defaults when `maxAgeDays` or `reviewMaxAgeDays` is omitted come from daemon settings (review lanes 7 days; general session retention off).",
        "Archive mode skips rows already archived (`ids` lists only this pass). With the default `wait: true` a long pass can outlast an MCP client's timeout; use `wait: false` or `waitMs` and poll `session_gc_status`.",
      ],
    },
    session_gc_status: {
      effect: "read",
      examples: [
        {
          label: "Poll a background session gc",
          args: { jobId: "sgc_0196a1b2" },
          outcome:
            "While running: status, elapsed time and `followUp.pollAfterMs`. When done: the result `session_gc` returns inline, also saved at `resultPath`.",
        },
      ],
      returns: "`status`, then the gc result and `resultPath` once done; the error when failed.",
      pitfalls: ["The id comes from `session_gc` (`sgc_` prefix); another gc tool's job id is not accepted here. A finished job is kept one hour."],
    },
    session_wrapup_plan: {
      effect: "read",
      examples: [
        {
          label: "Plan with the default 20 minute idle threshold",
          args: {},
          outcome: "Returns `{ entries, totals }`: each entry is classed `close`, `stuck` or `judge` with `rssBytes`; `totals` sums RSS per class.",
        },
        {
          label: "Stricter threshold, wait for the answer",
          args: { idleMinutes: 60, includeKeep: true, wait: true },
          outcome: "Blocks until computed and also lists `keep` rows with their reason.",
        },
      ],
      returns: "`entries[].sessionId` and `.class`; feed `close` and `stuck` ids to `session_wrapup_apply`. If slow, `{ jobId, status: \"running\", followUp }` for `session_wrapup_status`.",
      pitfalls: [
        "Waits at most 25 s (`waitMs`) before falling back to a background job; `wait: false` returns the `jobId` at once.",
        "`judge` entries need a judge's verdict (`judgedBy` on apply). A `keepAlive` session can reach `judge` but never `close`.",
        "Your own session and sessions with a live parent, busy children or a pin are always `keep`.",
      ],
    },
    session_wrapup_apply: {
      effect: "write",
      examples: [
        {
          label: "Close finished sessions from a plan",
          args: { sessionIds: ["sess_abc123", "sess_def456"], verdict: "done", note: "Branch merged." },
          outcome: "Returns `{ results }` with, per id, `ok`, `class` and `action` (`closed`) or an `error`.",
        },
        {
          label: "Flag a session as blocked without closing it",
          args: { sessionIds: ["sess_abc123"], verdict: "blocked", question: "Which database should the migration target?" },
          outcome: "`action` is `flagged`: the session keeps running and carries a `wrapupFlag`.",
        },
      ],
      returns: "Per id `ok`, `class`, `action` (`closed` or `flagged`) and `error`. If slow, a `jobId` for `session_wrapup_status`.",
      pitfalls: [
        "Each id is re-classified right before acting and refused when it is no longer `close` or `stuck` (`refused_stale_or_busy`, `not_a_candidate`); `keep` is always refused (`keep_class_never_touched`).",
        "`judge`-class ids are refused (`ambiguous_needs_judge`) unless `judgedBy` is set.",
        "`done`, `abandoned`, `partial` and `failed` all close the session (still resumable, nothing deleted); only `blocked` and `needs-input` flag it and leave it running. The per-id `action` reads `closed` only for `done` and `abandoned`: for `partial` and `failed` it says `flagged` although the session was closed, so check the session status rather than `action`.",
      ],
    },
    session_wrapup_status: {
      effect: "read",
      examples: [
        {
          label: "Poll a plan job",
          args: { jobId: "swp_example" },
          outcome: "While running: status, elapsed time and `followUp.pollAfterMs`; when done: `result` equal to the inline plan.",
        },
        {
          label: "Poll an apply job",
          args: { jobId: "swa_example" },
          outcome: "When done: `result` is `{ results }`.",
        },
      ],
      returns: "`status`, then `result` or the error.",
      pitfalls: ["A `swa_` prefix selects the apply jobs; any other id is looked up among plan jobs."],
    },
    session_mark_completed: {
      effect: "write",
      examples: [
        {
          label: "Declare a session done",
          args: { sessionId: "sess_abc123", summary: "Parser migration shipped in one PR." },
          outcome: "A live idle session is closed and stays resumable; the result is `{ ok: true, verdict: \"done\", action: \"closed\", endedReason }`.",
        },
        {
          label: "Resolve a session that already ended as failed",
          args: { sessionId: "sess_abc123", verdict: "done", note: "All work was pushed before the box died." },
          outcome: "`action: \"resolved\"`: the outcome is recorded, the row is not revived and its cause of death is kept.",
        },
      ],
      returns: "`ok`, `verdict`, `action` (`closed`, `resolved` or `flagged`) and `endedReason`; failures carry `error`.",
      pitfalls: [
        "`blocked` and `needs-input` only flag a running session and are refused on an ended one (`not_live`).",
        "A live session that is mid-turn, awaiting input or permission, or has a background task is refused (`refused_stale_or_busy`).",
        "`judgedBy` sets the outcome source to `judged`; without it the verdict is `declared`.",
      ],
    },
    session_set_keepalive: {
      effect: "write",
      examples: [
        {
          label: "Exempt a parked supervisor from the idle reaper",
          args: { sessionId: "sess_abc123", keepAlive: true },
          outcome: "Returns the descriptor with `keepAlive: true`; it persists across daemon restarts.",
        },
      ],
      returns: "The session descriptor.",
      pitfalls: ["For a phone or code check, end the reply with [awaiting-human-validation] to pause idle reaping for two hours or until the next turn.", "Only changes the reaper exemption; the running agent is untouched. A scoped orchestrator can update only its own subtree."],
    },
    session_adopt: {
      effect: "write",
      examples: [
        {
          label: "Successor adopts the children of the session it replaced",
          args: { from: "sess_old111", childIds: ["sess_child1", "sess_child2"] },
          outcome: "The children's `parentSessionId` moves to the declared successor, which can then drive them and receive their `message_parent` reports.",
        },
        {
          label: "Operator declares the successor and adopts in one call",
          args: { from: "sess_old111", childIds: ["sess_child1"], to: "sess_new222" },
          outcome: "Records `from.succeededBy` and `to.succeeds`, then adopts.",
        },
      ],
      returns: "Which children moved; refusals come back as an error text.",
      humanGate: {
        when: "when `to` is set",
        action: "Only the human operator or an owner/ancestor of `from` may name the successor with `to`; for a non-operator caller, `to` must be the caller itself or one of its recorded descendants. A declared successor may adopt without naming `to`.",
      },
      pitfalls: [
        "Without a declared successor and without `to`, there is nothing to adopt.",
        "`to` must be a running session, must not already succeed another session, and `from` must not already have a different declared successor.",
        "For a non-operator caller, `to` must be the calling session or one of its recorded descendants.",
      ],
    },
  },
})
