import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `cron-tools.ts` (every `cron_*` claim and the action
 * schema), `docs/cli/verbs/cron.md` (CLI), `tool-profiles.ts` (profile).
 */
export const cronToolDoc = defineToolFamilyDoc({
  family: "cron",
  title: "Scheduled jobs (cron)",
  summary:
    "Schedule a command, a new agent, a session re-prompt or a daemon tool on a 5-field cron expression, then pause, test, inspect and remove the job.",
  whenToUse: [
    "Run a check or a script on a schedule, or once at a given time.",
    "Wake a long-lived session with a periodic check-in prompt.",
    "Find out why a scheduled job stopped producing results.",
  ],
  workflow: [
    "Call `cron_create` with `schedule` and one `action`; keep the `jobId` and read `nextRunAt`.",
    "Test it with `cron_run` (fires now, bypassing the schedule) and read the result. An answer with `running: true` means the run goes on: read it later with `cron_runs`, do not fire again.",
    "Every tool that takes a `jobId` also accepts it as `id`, the field a `cron_list` row carries.",
    "Watch `cron_list` (`health`, `lastOk`) and `cron_runs` for the fire history; read one job's full record and live run state with `cron_get`.",
    "Change it with `cron_update` (set `active: false` to pause) or remove it with `cron_delete`.",
  ],
  cliCommands: [
    {
      verb: "cron",
      command: "agentproto cron add --schedule \"0 9 * * 1-5\" --command pnpm --args test --label weekday-tests",
      note: "Same jobs from a shell: `cron add|list|remove|run`.",
    },
  ],
  seeAlso: ["routines", "commands", "ap-cron"],
  tools: {
    cron_create: {
      effect: "external",
      examples: [
        {
          label: "Weekday command at 09:00, quiet unless it fails",
          args: {
            schedule: "0 9 * * 1-5",
            label: "weekday-tests",
            action: { kind: "command", command: "pnpm", args: ["test"], cwd: "/path/to/repo", timeoutMs: 300000 },
            notify: "onFailure",
          },
          outcome: "Returns `{ jobId, ..., nextRunAt }`. Followers are woken only by a non-zero exit.",
        },
        {
          label: "Spawn a fresh agent every night",
          args: {
            schedule: "0 2 * * *",
            timezone: "Europe/Paris",
            label: "nightly-triage",
            action: { kind: "agent", harness: "claude-code", cwd: "/path/to/repo", prompt: "Triage the open issues and summarise them." },
          },
          outcome: "Each fire spawns a new session; `agent` takes the `agent_start` fields (not `wait`).",
        },
        {
          label: "Re-prompt a running session by label, once",
          args: {
            schedule: "30 14 1 12 *",
            recurring: false,
            action: { kind: "prompt-session", agent: "supervisor", prompt: "Check in: status of the migration?" },
          },
          outcome:
            "The label is resolved to the live session carrying it when the job fires, so it survives a relaunch under a new id. After one fire the job deactivates.",
        },
        {
          label: "Call a daemon tool on a schedule",
          args: { schedule: "0 3 * * 0", action: { kind: "tool", tool: "worktree_gc", inputs: {} } },
          outcome: "Calls the tool in-process each fire.",
        },
      ],
      returns: "`jobId` and `nextRunAt`.",
      pitfalls: [
        "The job is persistent: it survives daemon restarts. A recurring `command` / `tool` job whose slot passed while the daemon was down fires once after restart (within 14 days); other jobs are not backfilled unless created with `catchUp: true` (`catchUp: false` opts any job out).",
        "`schedule` is in local time unless `timezone` is set. A session-created job is owned by that session and expires after 7 days unless `expiresAt` is set; an operator job never expires.",
        "A `command` action must be allowlisted (`.agentproto/allowed-commands.json`). A `tool` action may not be a `cron_*` or `create_*` / `delete_*` tool. A job created by a session runs as that session (a `kind:\"agent\"` action is judged as `agent_start`): it is refused at creation, and again at each fire, with the code `tool_refused_for_principal` when the session's recorded restrictions or refusals forbid the tool (or when the session no longer exists). An operator job is not restricted.",
        "A job is paused after `maxConsecutiveFailures` non-productive runs (default 2); resume it with `cron_update { active: true }`.",
        "A `prompt-session` action needs exactly one of `sessionId` and `agent`. On a session that is mid-turn the fire is queued, one waiting prompt per job. Prefer `agent` for a reminder meant for an agent, yourself included: a session id is a snapshot. A `sessionId` naming a named agent (a root session with an operator label that has been relaunched, handed over or is permanent) is recorded as `agent`, with the id kept in `fromSessionId`; `target` in the answer says what was kept. Such a job, and an older one whose session is gone, prompts the successor of that id, else the only live session of that agent name, and fails if two hold it. Other ids are kept as given. A session that ended on its own is resumed; one that was stopped, archived or replaced with no live successor is never woken: the run fails and its error names `session_restart`. A `prompt-session` failure is always told to the job's recipient, or to the operator webhook when nobody live can hear it. A job made by a session of an app cannot run a command: it can start an agent (held in the app's directories), prompt a session of that app by id, or call `agent_start` or its own app's `app_run`.",
      ],
    },
    cron_update: {
      effect: "write",
      examples: [
        {
          label: "Pause a job",
          args: { jobId: "cron_0196a1b2", active: false },
          outcome: "Returns the updated job; it stops firing until resumed.",
        },
        {
          label: "Change the schedule and clear the expiry",
          args: { jobId: "cron_0196a1b2", schedule: "0 8 * * 1-5", expiresAt: null },
          outcome: "`null` clears the expiry: the job never expires.",
        },
        {
          label: "Catch up a missed slot after a restart",
          args: { jobId: "cron_0196a1b2", catchUp: true },
          outcome: "A recurring job that missed its slot while the daemon was down fires once on the next tick.",
        },
      ],
      returns: "The updated job record.",
      pitfalls: [
        "`label`, `timezone`, `notify`, `retry` and `notifyTo` accept `null` to clear them. `retry` {attempts 1-5, delayMs 0-3600000} re-runs a failed `tool` or `command` run, so use it only for a call that is safe to repeat; `notifyTo` (a session id or `label:<label>`) names who is told about a failure or an auto-pause.",
        "A partial `action` is merged onto the stored one when its `kind` matches (nested objects are replaced whole); a different `kind` replaces the action.",
        "A session of an app only reaches the jobs of that app.",
      ],
    },
    cron_delete: {
      effect: "write",
      examples: [
        {
          label: "Remove a job",
          args: { jobId: "cron_0196a1b2" },
          outcome: "Returns `{ ok: true, jobId }`.",
        },
      ],
      returns: "`ok` and `jobId`; an unknown id is an error.",
      pitfalls: ["A session of an app only reaches the jobs of that app."],
    },
    cron_list: {
      effect: "read",
      examples: [
        {
          label: "All jobs, compact",
          args: { limit: 20 },
          outcome: "Rows: `id`, `label`, `schedule`, `recurring`, `active`, `notify`, `finished`, `nextRunAt`, `lastRunAt`, `lastOk`, `health` (outcome, `consecutiveFailures`, `pausedReason`), and the lifetime guards `ownedBy`, `expiresAt`, `createdBy`.",
        },
      ],
      returns: "Rows and `nextCursor`; the action and `lastResult` need `full: true`.",
      pitfalls: ["A session of an app only sees the jobs of that app."],
    },
    cron_get: {
      effect: "read",
      examples: [
        {
          label: "Read one job",
          args: { jobId: "cron_0196a1b2" },
          outcome:
            "The full job record (every field `cron_list` returns with `full: true`) with `health`, `running`, and `runningSessionId` (the session the in-flight run acts on: the one it spawned, or the one it re-prompts) while a run is in flight.",
        },
      ],
      returns: "The complete job record, `health`, `running` and `runningSessionId`.",
      pitfalls: ["An unknown id is an error (`cron job not found`).", "A session of an app only reaches the jobs of that app."],
    },
    cron_run: {
      effect: "external",
      examples: [
        {
          label: "Fire a job now to test it",
          args: { jobId: "cron_0196a1b2" },
          outcome: "Runs the action immediately, bypassing the schedule, and returns `{ jobId, fired, result }`.",
        },
        {
          label: "Fire without waiting for the turn",
          args: { jobId: "cron_0196a1b2", wait: false },
          outcome:
            "Returns `{ jobId, fired: true, sessionId }` as soon as the action is dispatched; the observation and the ledger write continue in the background.",
        },
      ],
      returns:
        "`fired` (false when a run is already in progress), `sessionId` when one was produced, and `result` (the job's last result) when `wait` is true (the default). While the run is in progress: `running: true` and a `hint`.",
      pitfalls: [
        "The call blocks for 45 s at most, then answers `{ jobId, fired: true, running: true, hint }` without `result`; the run is not stopped. Poll `cron_get` until `running` is false, then read the outcome with `cron_runs`. With `fired: false`, `result` is the previous run's. A call that `tools.detach` turns into a tool job is not cut: its report carries the outcome.",
        "It really runs the action: a `command` or `agent` job does its work, and a one-shot job (`recurring: false`) is consumed, exactly as if its schedule had come round.",
        "An operator stop is recorded as `reason: \"stopped\"` (`lastOutcome: \"errored\"`, `ok: false`) but is not counted as a job failure, cannot auto-pause the job, and emits no `cron:failed` event.",
        "A session the job launched can declare that its run failed with `message_parent` kind `blocker`. The run is then `errored` with `reason: \"declared-failure\"` and `ok: false`, counts toward `maxConsecutiveFailures`, and is never inferred from what the agent wrote. Only the first declaration of a run is kept and sent. The turn observer follows the first turn only: a declaration made later corrects a run recorded as a success (its ledger row, last result and failure count) and tells the recipient. A run already recorded as a failure (a timeout, a turn error) keeps its own cause and count: the text is added to its row as `declaredFailure`, and the operator webhook is told once if no live owner or creator was. A run the operator stopped stays a stop: nothing is sent and the reply says `runStopped`. The reply to an agent that declares while its run is still going says only that the operator is told when the run is recorded, unless an operator stops it first. For a job whose output belongs to an isolated app, the declared text goes no further than the job's `error` does: `cron_get`, `cron_runs` (including `declaredFailure`) and the announced event leave it out, and a notice to the owner or creator says that the run failed without the text. A job nobody can be told about keeps the declaration in `cron_get` and `cron_runs`.",
        "A session of an app only reaches the jobs of that app.",
      ],
    },
    cron_runs: {
      effect: "read",
      examples: [
        {
          label: "Fire history of one job",
          args: { jobId: "cron_0196a1b2", limit: 10 },
          outcome: "Newest first, with a `nextCursor` for the next page.",
        },
      ],
      returns: "Run records and `nextCursor`. The final attempt has a `trigger` of `schedule`, `manual`, or `retry`. Older records omit it.",
      pitfalls: ["A session of an app gives the `jobId` of a job of that app."],
    },
  },
})
