# Agent recipes: gates you can declare today

Moved out of `AGENTS.md` (the definition of done). Nothing here is a rule; it is a reference for supervisors. Code references use `path#Symbol` rather than line numbers, and `pnpm check:agents-refs` verifies them.

These are already possible through the supervisor's completion-policy engine
(`policy_attach` MCP verb / `POST /policies` REST route,
`packages/runtime/src/orchestration/orchestration-tools.ts#policy_attach`,
`packages/runtime/src/http/http-server.ts#/policies/:id/wait`) — they just aren't written
down anywhere else. These use today's verb names (`policy_*`, `policy_attach`,
`policy_status`, `policy_ack`, `policy_cancel`, `policy_list`) — that's the
real surface, not a placeholder for something else.

- **CI-status gate.** Wait for a PR's checks as a shell gate:
  ```json
  { "command": "gh", "args": ["pr", "checks", "<pr-number>", "--watch"] }
  ```
  `gh` must be in the workspace's `.agentproto/allowed-commands.json` for
  this to run (`packages/runtime/src/command-tools.ts#allowed-commands.json`). Each attempt
  defaults to a 60s timeout (`gate.timeoutMs`,
  `packages/runtime/src/orchestration/supervisor.ts#ShellGateSpec`) — for a CI watch, raise
  `timeoutMs` and lean on `onFail` retries as a poor-man's poll rather than
  expecting one attempt to cover a full run.

- **Review-accepted gate.** A shell gate only understands exit codes, and
  `gh pr view` always exits 0 regardless of the decision — so wrap it:
  `gh pr view <pr-number> --json reviewDecision --jq 'if .reviewDecision ==
  "APPROVED" then 0 else error("not approved") end'` (or a one-line script)
  turns "reviewDecision is APPROVED" into a real pass/fail for the gate.

- **Human-ack before merge.** `.github/agentic-review.json` already supports
  `merge.requireAck` + `merge.ackLabel: "agentflow:ack"`
  (`.github/agentic-review.json#requireAck`). It exists and works, it's just off by
  default in this repo — don't assume it's gating anything unless you've
  checked the current config.

- **Risk fail-safe on merge.** `merge.alwaysEscalateGlobs` + the maintainer
  judge (`scripts/maintainer.mjs#firstEscalateHit`) already escalate anything touching
  migrations, SQL, auth, security, workflows, or `.env*` files to a human
  instead of auto-merging — this one is ON today and observed working. As of
  `#343`, the merge job also runs its own deterministic guard ahead of the
  maintainer: a PR touching the merge machinery itself (`.github/workflows/**`,
  `.github/agentic-review.json`, `.github/actions/**`, `scripts/maintainer.mjs`,
  `scripts/agentflow/**`) is escalated outright, precisely because that
  machinery can't be trusted to judge changes to itself
  (`SELF_MODIFICATION_RE`, `scripts/agentflow/merge-gate.mjs#SELF_MODIFICATION_RE`,
  conformance-tested by the `pr-checks` job in `ci.yml`).
  You don't need to build risk-scoping; it's there.

- **Chaining, fan-in, and long-poll.** A policy's `next` field chains a
  fresh completion policy once the current one reaches `done`
  (`supervisor.ts` `AttachPolicyInput.next`, DAG chaining WP6); `sessionIds`
  makes a gate fan-in and run once only after every listed session finishes
  its turn; a gate can be a judge agent instead of a shell command
  (`JudgeGateSpec`, `packages/runtime/src/orchestration/supervisor.ts#JudgeGateSpec`); and
  `GET /policies/:id/wait` (`packages/runtime/src/http/http-server.ts#/policies/:id/wait`) is a blocking
  long-poll if you'd rather not spin a gate loop yourself.

- **Supervising other sessions without a self-timer.** If you spawn a child
  session and must wait on it across your own turns, do NOT self-park with an
  in-process timer (a harness `ScheduleWakeup` dies with the process, and the
  idle-reaper will retire a session that merely *looks* idle). Background the
  daemon-owned wait instead — `agentproto sessions wait <child> --until
  turn-end --timeout 2h` as a detached process (it survives your turn and the
  harness pings you on exit; a bare integer `<1000` is rejected, so write `2h`
  not `2`). Two session flags back this up: set `keepAlive` at spawn (or the
  `session_set_keepalive` verb) so a legitimately-parked supervisor is exempt
  from the idle-reaper, and set `restartPolicy` so an agent-cli child that
  *crashes* (now detected → `endedReason:"crashed"`, surfaced with a
  `[crashed]` line + `session:exited`) is auto-restarted with backoff + a
  crash-loop cap, resuming its context in place. A crashed child spawned with
  `notifyParentOnCrash` also signals its (idle) parent. Prefer these over any
  timer you hold yourself.

- **`wait: true` serializes a batched fan-out — don't use it for parallel
  spawns.** Spawning N children with `agent_start(wait: true)` in a single
  turn does NOT run them in parallel. The daemon is fully concurrent
  (stateless per-POST MCP transport, no lock in the spawn path; the `wait`
  barrier in `session-spawn.ts` is per-session only). The serialization is
  caller-side and structural: harnesses that execute a turn's tool calls one
  at a time hold each `wait: true` call open until that child's ENTIRE first
  turn completes (~40-90s+ each). This is a known structural limitation, not a
  daemon bug. For parallel fan-out, spawn with `wait: false` (every spawn
  returns in seconds) and wait on completion separately — `agentproto sessions
  wait <id> --until turn-end` as a detached/background process, or a
  completion policy via `policy_attach`.

- **Reading a session's actual conversation.** `session_list` /
  `session_context_status` only tell you a session *exists* (status, tokens,
  cwd), they do not serve its messages. `summarize_session` returns a single
  last-output line. To read the real transcript of any session (local **or**
  sandbox, the daemon records `events.jsonl` for all of them), use one of:
  - the MCP tool **`session_transcript`** (by id/name, optional `limit` for a
    tail window), same normalised read path as the CLI/HTTP export;
  - the CLI **`agentproto sessions export <id>`** (`--json` / `-o file`),
    served over HTTP at `GET /sessions/:id/export`;
  - `agentproto brain query "<text>"` for keyword/semantic search across every
    workspace's transcript corpus. Use `session_transcript` when you need the
    literal turns of one known session, `brain` when you're hunting across
    many. Note: `sandbox_exec` reads a sandbox box's *process tree* (what an
    agent is running), not its conversation, for the conversation, use
    `session_transcript` against that session's id.

