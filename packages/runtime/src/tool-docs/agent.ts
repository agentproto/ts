import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `agent-tools.ts` (every tool claim), `agent-start-schema.ts` (field
 * shapes), `docs/mcp-tools/agent_start.md` (field detail), `tool-profiles.ts`
 * (profile), `docs/cli/verbs/sessions.md` (CLI).
 */
export const agentToolDoc = defineToolFamilyDoc({
  family: "agent",
  title: "Start, drive and stop agent sessions",
  summary:
    "Spawn a long-running agent CLI on the host, a sandbox or a git worktree, send it follow-up prompts, read its output, interrupt or stop it, and switch its model, effort or posture live.",
  whenToUse: [
    "Delegate a job to another agent harness and keep the session alive across several turns.",
    "Steer, interrupt or stop a session you spawned, or read what it printed.",
    "Change a live session's model, effort, posture or who may drive it, without restarting it.",
  ],
  workflow: [
    "Call `agent_start` with `harness`, `cwd` (or `workspaceSlug`) and a `prompt`; keep the `id` it returns.",
    "Wait for the reply: `message_parent` from the child, `policy_attach`, or `session_monitor`. Do not poll `agent_output` in a tight loop.",
    "Read the reply with `agent_output` (or `agent_export` for the whole conversation); continue with `agent_prompt` using the same `id`.",
    "Stop it with `agent_interrupt` (cancel the turn, session stays) or `agent_kill` (end the session).",
  ],
  cliCommands: [
    {
      verb: "sessions",
      command: "agentproto sessions start claude-code --cwd /path/to/repo --prompt \"review the diff\"",
      note: "Same spawn as `agent_start` from a shell; `sessions prompt <id> --prompt <text>` is `agent_prompt`.",
    },
  ],
  seeAlso: ["messaging", "policies", "ap-spawn-agent", "ap-prompt-agent", "ap-read-output", "ap-lifecycle"],
  tools: {
    agent_start: {
      effect: "external",
      examples: [
        {
          label: "Plain spawn with a first prompt",
          args: {
            harness: "claude-code",
            model: "claude-sonnet-5-5",
            cwd: "/path/to/repo",
            label: "fix-flaky-test",
            prompt: "Find and fix the flaky test in packages/core. Report with message_parent when done.",
          },
          outcome:
            "Returns at once with a compact descriptor: `{ id, status, harness, cwd, parentSessionId, ... }`. The first turn runs in the background.",
        },
        {
          label: "Spawn from a saved preset, overriding one field",
          args: { presetId: "team-default", workspaceSlug: "my-project", prompt: "Summarise the open TODOs." },
          outcome:
            "The preset's harness and axes apply first; fields on this call win. `workspaceSlug` is resolved to a path by the daemon.",
        },
        {
          label: "Bill a named profile and keep a parked supervisor alive",
          args: {
            harness: "claude-code",
            cwd: "/path/to/repo",
            access: { profileRef: "team-primary" },
            keepAlive: true,
            label: "supervisor",
            prompt: "Split the migration into three tasks and supervise the executors.",
          },
          outcome:
            "The spawn bills the `team-primary` auth profile (or an account slot, `slot:<name>`). `keepAlive` exempts it from the idle-reaper while it waits on children. Without `access`: a session that presents its own session token, spawning on the same harness and machine with no `model`, `access`, `auth` or `route` (none from a favorite, harness default preset, agent manifest or daemon config either), passes on its `model` and access profile; a parent without a profile passes on its model only when the harness's own login paid, never one bought with a direct key or a route. `warnings` says what was inherited and from which session. Naming a `model` alone does not bring the profile.",
        },
        {
          label: "Give a local agent API access without its keys",
          args: {
            harness: "claude-code",
            cwd: "/path/to/repo",
            secrets: { mode: "blind", allow: ["stripe-test"] },
            prompt: "List the last three payments with the Stripe API.",
          },
          outcome:
            "The agent's env holds a fake `STRIPE_API_KEY` plus proxy and CA variables; the broker injects the real key on the wire, reads only until a human approves a write. Needs a configured secrets broker (`secrets_not_enabled` otherwise); local spawns only.",
        },
        {
          label: "Isolate the work in its own git worktree",
          args: {
            harness: "claude-code",
            cwd: "/path/to/repo",
            label: "refactor-auth",
            worktree: { slug: "refactor-auth", base: "origin/main" },
            prompt: "Refactor the auth module.",
          },
          outcome:
            "A branch `wt/refactor-auth` cut from `origin/main` gets its own worktree; the session's cwd is inside it (`worktreePath` on the descriptor). Returns at once with status `starting`.",
        },
        {
          label: "Run inside a sandbox box with the workspace cloned in",
          args: {
            harness: "claude-code",
            sandbox: "e2b",
            workspaceSlug: "my-project",
            label: "sandboxed-run",
            prompt: "Run the test suite and report failures.",
          },
          outcome:
            "The daemon boots the box, clones the workspace's remote into it and spawns the harness there; `sandboxId` and `sandboxProvider` appear on the descriptor. With E2B, set `sandbox.config.retain: true` to pause the box after its last session and keep it indefinitely. Use `agentproto sandbox protect <sandboxId>` on an existing box.",
        },
        {
          label: "Spawn an executor for a task",
          args: {
            harness: "claude-code",
            cwd: "/path/to/repo",
            taskId: "task_0196a1b2",
            prompt: "Do the task.",
          },
          outcome:
            "The session is recorded on the task and claims it, like `task_claim` (`taskClaim: \"claimed\"`). The task is looked up as the spawning caller, and its board is stamped on the child. A call that reused an existing session answers `taskClaimReason: \"deduped\"`. If the task is owned (including by `human`), is `awaiting_approval` or has a `hold`, the new session cannot read its board (`board-unreachable`), or the claim loses a race, the session is only linked (`taskClaim: \"linked-only\"` with `taskClaimReason`). Pull requests it opens are recorded on the task (`prs`, see `task_list`). Not `resumeFrom.taskId`, which resumes a dead session.",
        },
        {
          label: "Retry-safe spawn",
          args: {
            harness: "claude-code",
            cwd: "/path/to/repo",
            idempotencyKey: "nightly-2026-12-01",
            prompt: "Run the nightly checks.",
          },
          outcome:
            "A repeat call with the same key, harness and `cwd` within about 10 minutes returns the same session with `deduped: true` instead of a second process.",
        },
      ],
      returns:
        "`id` (pass it as `sessionId` or `id` to the other tools), `status`, `cwd`, `parentSessionId`, counters such as `mcpServerCount`, and `warnings`. The slash-command list is not inlined: page it with `session_commands`. With `taskId`: `taskClaim` (`claimed`, or `linked-only` with `taskClaimReason`); when the task could not be linked (unknown, closed), only `taskClaimReason`. With `wait: true` also `output`, unless the call detached: then it returns `{ detached: true, jobId, ... }` and the `id` and `output` arrive in the job's report (`tool_job_get`). `full: true` returns the whole descriptor, `fields` picks fields. When the call reused an existing session instead of spawning one, the answer also carries `deduped: true` and `dedupeSource`: `explicit` (same `idempotencyKey`), `implicit` (same `label` and `prompt`) or `worktree-cwd` (a live session with the same `label` already holds that worktree). Both are kept whatever `fields` lists, and both are absent on a real spawn. With host-configured phased setup or background worktree preparation, `worktreePreparation` reports capability status (`sources` ready; `deps`/`typescript` queued, running, ready, failed, or cancelled, with an actionable message on failure). Run `agentproto worktree wait --for deps|typescript` before dependent commands.",
      pitfalls: [
        "The same `label` and `prompt` can deduplicate onto a live session. Pass `dedupe: false` for a deliberate second session. On an operator root spawn, `exclusiveLabel: true` returns `label_in_use` (HTTP 409) while the label is live or starting. Pass `succeeds: <holder id>` to take over the label explicitly. A `keepAlive: true` root automatically inherits children and prompt grants from the single ended permanent predecessor with that label. Set `allowPromptFrom` to replace the inherited grants.",
        "`wait: true` (with a `prompt`) runs the child's whole first turn (about 40 to 90 seconds or more). From a session the daemon can wake, a call still running after the threshold (15 s by default) returns a `jobId` (`detached: true`) instead of blocking: the child keeps running (it is in `session_list` under your `parentSessionId`) and the report brings the usual answer, `id` and `output`. `tool_job_cancel` on that job does not stop the child (`stopped: false`): use `agent_kill` or `agent_interrupt`. `detach: \"never\"` keeps the blocking call. A client that is not a woken session, or a mount outside the detach wrapper, still blocks, and several blocking `wait: true` in one turn run one after another; spawn with `wait: false` and wait separately.",
        "`worktree` is honoured for a root spawn only, is ignored with `sandbox`, and the worktree is not removed when the session ends (`agentproto worktree rm|archive|gc`).",
        "`sandbox` is a separate machine; `commandSandbox` confines this host's own process. They are independent. `commandSandboxWrites: \"workspace\"` limits that process's writes to `cwd`, the paths the daemon grants it and the OS temp dirs (macOS otherwise only closes `$HOME`); it needs a `workspace` or `strict` mode, is refused with `off`, `sandbox` or `cloud`, or when the adapter cannot apply the limit (it does not wrap its own process through the OS sandbox), and an older daemon ignores it, so check it on the returned descriptor. `commandSandboxUnreadable: [paths]` closes absolute (or `~/`) paths for read and write on top of every default grant (keychain and gh config included), with the same refusals and the same descriptor check.",
        "`cwd` wins over `workspaceSlug`, except for a `sandbox` spawn that names a `workspaceSlug`: the workspace is cloned into the box and a host path in `cwd` is ignored with a warning. With `resumeSessionId` and no `cwd`, the session starts in the folder of the session it resumes, even when `workspaceSlug` is given; if that folder is gone the call fails with `resume_cwd_missing`. A bare `agent` id is checked in the spawn `cwd` first, then the daemon workspace catalog (registered workspaces, active first), trying `.agents/<id>/AGENT.md` then `.agentproto/agents/<id>/AGENT.md`; a broken repo-local manifest falls through to the catalog or the role of that name, while an explicit `agentId`/`agentPath` fails loudly.",
      ],
      aip: [42],
    },
    agent_prompt: {
      effect: "external",
      examples: [
        {
          label: "Send the next turn (queued behind a running turn)",
          args: { sessionId: "sess_0196a1b2", prompt: "Now add a regression test for that fix." },
          outcome:
            "Returns `{ ok, pending, delivery, sessionId, queued }` at once. When the session is mid-turn the prompt is steered in if the harness supports it, else queued FIFO (never into a turn a human opened: then queued).",
        },
        {
          label: "Cancel the running turn and redirect the same session",
          args: { id: "sess_0196a1b2", prompt: "Stop that. Work on the failing build instead.", interrupt: true },
          outcome: "The in-flight turn is cancelled and this prompt is delivered now; the context is kept.",
        },
        {
          label: "Address by label and make the send retry-safe",
          args: {
            sessionId: "label:supervisor",
            prompt: "Status check: which tasks are still open?",
            dedupeKey: "status-check-0001",
            deliverWithin: 120,
          },
          outcome:
            "`label:<operatorLabel>` resolves to the one live session carrying that operator label. A second call with the same `dedupeKey` within 24 hours answers `delivery: \"duplicate\"`; a prompt still queued after 120 seconds is forced through.",
        },
      ],
      returns:
        "`delivery` (`delivered`, `queued-mid-turn`, `duplicate`, ...), `pending`, `queueId`, and a `hint` when the prompt is parked behind a running turn. A prompt sent by another session reaches the target wrapped in the daemon-attested `<agentproto-message>` envelope (sender session id, label, relation — the same envelope `message_send` uses), while an operator-proof prompt stays raw text. A paired-device or owner-key link prompt arrives wrapped with `from=\"human\"` and `via`. A request or job that proves neither a session nor the human arrives wrapped with `from=\"unknown\"`. A slash command the harness advertises is sent verbatim with its leading `/`; other text starting with `/` is wrapped, as is a session prompting itself.",
      pitfalls: [
        "Compaction holds prompts until it finishes, even with `interrupt: true` or an expired `deliverWithin`.",
        "A prompt from a session never steers into a turn a human opened, and `deliverWithin` with `auto` or `steer` does not force it through: it stays queued until that turn ends. An explicit `interrupt: true`, when allowed, still cancels the human's turn; leaving `interrupt` unset uses `defaults.agentPromptInterrupt` (false unless configured).",
        "Stale operator and parent prompts move ahead of child wakes. The daemon retries opted-in steering on long turns.",
        "A call from another agent session is refused unless the caller owns the target (spawned it), is an ancestor, or is listed in its `allowPromptFrom`.",
        "An unread `fyi` inbox notice is delivered after the prompt in its own block (and as a `system-prompt` slice), never ahead of the prompt where it could read as the prompt's sender.",
      ],
    },
    agent_output: {
      effect: "read",
      examples: [
        {
          label: "Read the last lines as plain text",
          args: { sessionId: "sess_0196a1b2", lastN: 40, clean: true },
          outcome:
            "Returns `{ sessionId, status, currentPhase, toolCallsThisTurn, lastOutputAt, lines }`, newest line last.",
        },
      ],
      returns:
        "`lines` plus liveness fields: `status`, `currentPhase`, `lastActivityAt`, `secondsSinceLastActivity`, `blockedOn`, `outcome` once ended.",
      pitfalls: [
        "Only the last `lastN` lines of a bounded ring buffer (default 80, max 500) come back; for the full conversation use `agent_export`.",
        "Read the liveness fields before concluding the agent is stuck: a long silent tool call keeps `status` running.",
      ],
    },
    agent_kill: {
      effect: "write",
      examples: [
        {
          label: "Stop a session that is wedged",
          args: { sessionId: "sess_0196a1b2", reason: "stopped" },
          outcome: "Returns `{ ok, sessionId }`. The child process is sent SIGTERM and the agent protocol session is closed.",
        },
        {
          label: "Mark an ended session as completed with an outcome",
          args: {
            id: "sess_0196a1b2",
            reason: "completed",
            outcome: { verdict: "done", note: "merged in #123" },
          },
          outcome: "On a session that already ended this only relabels its outcome as completed; it does not error.",
        },
      ],
      returns: "`ok` and `sessionId`; `ok: false` with an `error` code when the call is refused.",
      pitfalls: [
        "`agent_interrupt` is the gentler stop: it cancels the turn and keeps the session.",
        "From a scoped orchestrator, `agent_kill` only reaches its own subtree.",
      ],
    },
    agent_interrupt: {
      effect: "write",
      examples: [
        {
          label: "Cancel the current turn, keep the session",
          args: { sessionId: "sess_0196a1b2" },
          outcome: "Returns `{ ok, sessionId, wasBusy }`. `wasBusy: false` means it was already idle (no-op).",
        },
      ],
      returns: "`wasBusy`.",
      pitfalls: [
        "Prompts already queued behind the cancelled turn stay queued and run after the next turn that ends on its own.",
      ],
    },
    agent_sessions_list: {
      effect: "read",
      examples: [
        {
          label: "List live agent sessions",
          args: { onlyAlive: true, limit: 20 },
          outcome:
            "Returns a page of compact rows (id, label, status, cwd, model, busy, awaitingInput, parentSessionId, ...) and a `nextCursor` when there are more.",
        },
      ],
      returns: "Items plus `nextCursor`; pass it back as `cursor`. `full: true` returns the unprojected records.",
      pitfalls: [
        "Defaults to `kind: agent-cli`; pass `kind: all` to include terminals and commands.",
        "`status` filters by exact status and overrides `onlyAlive`.",
      ],
    },
    agent_export: {
      effect: "read",
      examples: [
        {
          label: "Export a finished session as markdown",
          args: { sessionId: "sess_0196a1b2" },
          outcome: "Returns a markdown transcript with a metadata table and role-labelled messages.",
        },
        {
          label: "Export a harness-native id that is not in the registry",
          args: { sessionId: "native-conversation-id", harness: "claude-code", cwd: "/path/to/repo", format: "json" },
          outcome: "Reads the harness's own store and returns the raw exported session as JSON.",
        },
      ],
      returns: "A markdown document, or the JSON session with `format: json`.",
      pitfalls: [
        "`auto` prefers the harness's native store and falls back to the daemon's own `events.jsonl`; `native` or `daemon` force one and report its error instead of falling back.",
        "For a claude-code session missing from the registry, `cwd` is required to locate the transcript file.",
        "OpenCode native exports use the current OpenCode 2 history when the database also retains OpenCode 1 rows.",
      ],
    },
    agent_set_model: {
      effect: "write",
      examples: [
        {
          label: "Switch a live session to another model",
          args: { sessionId: "sess_0196a1b2", model: "claude-opus-5-5" },
          outcome: "Returns `{ ok, sessionId, applied, ... }`.",
        },
      ],
      returns: "`applied` (boolean) and, when false, `reason`.",
      pitfalls: [
        "A harness that takes its model only as a spawn argument (codex) answers `applied: false, reason: \"requires-restart\"`; check `applied`, it never throws on a rejected switch.",
      ],
    },
    agent_set_effort: {
      effect: "write",
      examples: [
        {
          label: "Raise the reasoning effort",
          args: { sessionId: "sess_0196a1b2", effort: "high" },
          outcome: "Returns `{ ok, sessionId, applied }`.",
        },
      ],
      returns: "`applied` and, when false, `reason`.",
      pitfalls: [
        "The accepted labels depend on the current model (for example `ultracode` on some models only); a label the model rejects comes back `applied: false`, not an error.",
      ],
    },
    agent_set_posture: {
      effect: "write",
      examples: [
        {
          label: "Move a session to plan mode",
          args: { sessionId: "sess_0196a1b2", posture: "plan" },
          outcome: "Returns `{ ok, sessionId, applied }`; switches live when the harness advertises a native mode for it.",
        },
      ],
      returns: "`applied` and, when false, `reason` (for example `requires-restart`).",
      pitfalls: [
        "A posture with no native mode in the harness is not forced live; restart the session to apply it.",
      ],
    },
    agent_set_operator_label: {
      effect: "write",
      examples: [
        {
          label: "Give a child a stable address",
          args: { sessionId: "sess_0196a1b2", operatorLabel: "reviewer" },
          outcome:
            "`message_send to:\"label:reviewer\"` and `agent_prompt id:\"label:reviewer\"` now resolve to this one live session.",
        },
        {
          label: "Clear the label",
          args: { sessionId: "sess_0196a1b2", operatorLabel: "" },
          outcome: "The label is removed.",
        },
      ],
      returns: "The stamped (or cleared) label.",
      pitfalls: [
        "A session cannot stamp its own label, nor one on a session it does not own; the human operator may stamp any session.",
        "A label already carried by another non-archived session, live or dead, is refused for a session caller.",
      ],
    },
    agent_set_prompt_policy: {
      effect: "write",
      examples: [
        {
          label: "Let a supervisor session also drive this one",
          args: { sessionId: "sess_0196a1b2", allowPromptFrom: ["sess_0196c3d4"] },
          outcome: "That session may now call `agent_prompt`, `agent_interrupt` and `agent_kill` on this session.",
        },
        {
          label: "Reset to owner and operator only",
          args: { sessionId: "sess_0196a1b2", allowPromptFrom: [] },
          outcome: "Back to the default.",
        },
      ],
      returns: "The updated policy.",
      pitfalls: [
        "`[\"any\"]` lets any caller session drive it; only the session itself, its spawner and the human operator may change the policy.",
      ],
    },
  },
})
