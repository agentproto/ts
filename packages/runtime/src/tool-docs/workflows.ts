import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `orchestration-tools.ts` (every `workflow_*` and `run_*` claim),
 * `docs/cli/verbs/workflow.md` (CLI), `tool-profiles.ts` (profile).
 */
export const workflowsToolDoc = defineToolFamilyDoc({
  family: "workflows",
  title: "Workflow runs",
  summary:
    "Start a multi-stage workflow in the background (stages of parallel agent steps with a barrier between stages), follow it to the end, answer its pauses, retry it and publish its artifacts.",
  whenToUse: [
    "Run several agents in parallel stages (for example review, then fix, then verify) without supervising each session by hand.",
    "Run a WORKFLOW.md file in the background and read its status, events and artifacts.",
    "Resume a run that is parked on a human approval, a suspend step or an agent's question, or retry a failed run from the step that failed.",
  ],
  workflow: [
    "To see which WORKFLOW.md definitions exist before running one, call `workflow_definition_list` and read one with `workflow_definition_get`; neither starts anything. Then call `workflow_start` (inline `stages`) or `workflow_run_file` (a WORKFLOW.md `path`): it returns a `runId` at once. Its tool steps are judged for the session that started it (and any that retries it): what such a session is explicitly refused fails the step, naming the tool (docs/reference/approvals-aip7.md).",
    "The session that called `workflow_start` or `workflow_run_file` gets one notice when the run succeeds or fails, and it starts a turn if the session is idle (it queues behind a busy turn). An external session (a Desktop conversation the daemon cannot prompt) is not woken: the notice waits in its inbox, unless the host enabled the Claude socket or Codex Desktop wake. Approval and input pauses only land in its inbox. A cancelled run, and a run cut short by a daemon restart, send no outcome notice: read those with `workflow_status`. After `workflow_retry`, the session that called the retry is told about the new run; a retry with no calling session (HTTP, operator, automatic resume after a restart) tells the original caller.",
    "Do not loop on `workflow_status` to wait for the end: the caller is told about the outcome. Use `workflow_status` with that `runId` to look at progress or a parked run; read `awaitingApproval` or `awaitingSuspend` when the run is parked, or page `run_events` with `sinceSeq`.",
    "Answer a parked run with `workflow_escalation_resolve`; on `failed` or `cancelled`, call `workflow_retry` to start a new run that replays the steps already done.",
    "When it is `done`, read artifacts with `workflow_artifact_get` and copy one out with `workflow_publish`.",
  ],
  cliCommands: [
    {
      verb: "workflow",
      command: "agentproto workflow status <runId>",
      note: "Same runner from a shell: `workflow start|run-file|status|list|cancel|resolve`. Retry, publish, artifacts and events have no CLI verb.",
    },
  ],
  seeAlso: ["agent", "policies", "ap-workflows"],
  tools: {
    workflow_start: {
      effect: "external",
      examples: [
        {
          label: "Review then fix: two stages, the second reuses a session",
          args: {
            workflowId: "review-then-fix",
            cwd: "/path/to/repo",
            stages: [
              {
                label: "review",
                steps: [
                  { label: "reviewer-a", harness: "claude-code", prompt: "Review src/ for bugs and list them." },
                  { label: "reviewer-b", harness: "claude-code", prompt: "Review tests/ for gaps and list them." },
                ],
              },
              {
                label: "fix",
                steps: [{ label: "fixer", sessionRef: "reviewer-a", prompt: "Fix the bugs you listed." }],
              },
            ],
          },
          outcome:
            "Returns `{ runId, status }` at once. Both reviewers run at the same time; the fix stage starts only after both have finished or failed.",
        },
        {
          label: "A step that escalates when its agent asks a question",
          args: {
            workflowId: "migrate",
            stages: [
              {
                steps: [
                  {
                    label: "migrator",
                    harness: "claude-code",
                    prompt: "Migrate the config files.",
                    policy: { awaiting: "escalate", timeoutMs: 600000 },
                  },
                ],
              },
            ],
            supervisorSessionId: "sess_0196a1b2",
          },
          outcome:
            "When the session asks for input the run parks; answer with `workflow_escalation_resolve`. Step sessions nest under `supervisorSessionId`.",
        },
      ],
      returns: "`runId` and `status`. The workflow executes in the background.",
      pitfalls: [
        "A step needs `harness` (spawns a new session) or `sessionRef` (reuses an earlier step's session by its `label`); `sessionRef` is ignored when `harness` is set.",
        "`cacheable` steps replay their cached output only when the run carries a `cacheKey` and the step's inputs are unchanged; mark idempotent steps only.",
        "Without a `policy`, a step whose session asks for input is not answered by anyone: set `awaiting` to `auto-allow`, `escalate` or `fail`.",
        "Started by a session of an app, the run belongs to that app and its agents are held in the app's directories.",
      ],
      aip: [58],
    },
    workflow_run_file: {
      effect: "external",
      examples: [
        {
          label: "Run a WORKFLOW.md with an input",
          args: { path: "/path/to/repo/.workflows/release/WORKFLOW.md", input: { version: "1.2.0" }, cwd: "/path/to/repo" },
          outcome: "Returns `{ runId, status }` at once; `input` is bound to `$input` in the compiled workflow.",
        },
      ],
      returns: "`runId` and `status`, same as `workflow_start`.",
      pitfalls: ["A calling session is prompted at the end; `workflow_status` reads progress. A retry of a run started from a file can override `input` through `workflow_retry`.", "A session of an app can only run the workflows its app declares in its manifest. A workflow of an app whose `requires.agentproto` is newer than this daemon is refused."],
      aip: [15, 58],
    },
    workflow_list: {
      effect: "read",
      examples: [
        {
          label: "Recent runs",
          args: { limit: 20 },
          outcome: "Compact rows: `runId`, `workflowId`, `status`, `startedAt`, `endedAt`, `error`, `awaitingApproval`.",
        },
      ],
      returns: "Rows and `nextCursor`; per-stage detail needs `full: true`.",
      pitfalls: ["Only active runs plus the newest finished ones are listed; read an older run by `runId` through `workflow_status`.", "A session of an app only sees the runs of that app."],
    },
    workflow_definition_list: {
      effect: "read",
      examples: [
        {
          label: "Definitions of every scope",
          args: { limit: 20 },
          outcome: "Rows with `ref`, `id`, `scope`, `owner`, `status`, `name`, `description`, `version`, and `shadowed` when a bare id hides another definition.",
        },
      ],
      returns: "Rows and `nextCursor`; absolute paths only with `full: true`.",
      pitfalls: [
        "Lists definitions (WORKFLOW.md files), not runs: runs are `workflow_list`.",
        "A file that cannot be parsed is listed with `status: \"error\"` and its reason, not left out.",
        "A folder-derived entry whose id cannot form a valid ref is listed with `status: \"error\"`, `addressable: false` and no `ref`.",
        "A session of an app only sees the definitions of its own app.",
      ],
    },
    workflow_definition_get: {
      effect: "read",
      examples: [
        {
          label: "Read a definition and check it builds",
          args: { ref: "app:my-app/review", validate: true },
          outcome: "The summary, `inputs`, `outputs`, `steps` (id and kind), the `triggers` and `routines` it declares, and `loadError` when it does not build.",
        },
      ],
      returns: "The definition; a bare id present twice in one scope fails with `ambiguous` and its `candidates`, an unknown ref with `not_found`.",
      pitfalls: ["The declared `triggers` and `routines` are informational: reading a definition schedules nothing.", "`validate` never imports an `entry` module."],
    },
    workflow_status: {
      effect: "read",
      examples: [
        {
          label: "Poll a run",
          args: { runId: "run_0196a1b2" },
          outcome:
            "Compact status with each stage's real steps (`status`, `sessionId`, `error`, `suspend`), plus `awaitingApproval`, `awaitingSuspend` and `artifacts[]` (`key`, `path`, `size`) when present.",
        },
        {
          label: "Include step outputs and gate reports",
          args: { runId: "run_0196a1b2", full: true },
          outcome: "Same record with each step's raw `output` and full gate-report bodies.",
        },
      ],
      returns: "`status`, `stages[].steps[]` with `sessionId` (read a step's reply with `agent_output`), `awaitingApproval`, `awaitingSuspend`, `artifacts`.",
      pitfalls: ["An unknown `runId` is an error result.", "A session of an app only reaches the runs of that app: this holds for every tool that takes a `runId`."],
    },
    workflow_cancel: {
      effect: "write",
      examples: [
        {
          label: "Stop a run",
          args: { runId: "run_0196a1b2" },
          outcome: "No further step is dispatched; in-flight agent sessions and tool processes are killed.",
        },
      ],
      returns: "`runId` and the run's `status` after the call.",
      pitfalls: [
        "Steps that were running end `cancelled` and steps that never started end `skipped`; an interrupted step is not recorded as succeeded, so `workflow_retry` re-runs it.",
      ],
    },
    workflow_retry: {
      effect: "external",
      examples: [
        {
          label: "Retry a failed run after fixing a file",
          args: { runId: "run_0196a1b2" },
          outcome:
            "Starts a NEW run (`retryOf` points at the old one) that replays the steps already completed from the journal and re-executes from the first step that never succeeded.",
        },
        {
          label: "Retry with a different input (run started from a file)",
          args: { runId: "run_0196a1b2", input: { version: "1.2.1" } },
          outcome: "Every step is resolved against the new input; a step whose resolved input changes runs again.",
        },
      ],
      returns: "The new run's `runId` and `status`, and `retryOf` (the original run id).",
      pitfalls: [
        "Refused on a `done` or still running run: there is nothing to retry from.",
        "The new workspace is a copy of the old run's `scratch/` and `artifacts/`, so a fix made in the old workspace carries over.",
        "A session of an app only reaches the runs of that app, and a run whose app is no longer installed, or needs a newer agentproto (`requires.agentproto`), cannot be retried.",
      ],
      aip: [58],
    },
    workflow_publish: {
      effect: "write",
      examples: [
        {
          label: "Copy an artifact to its declared destination",
          args: { runId: "run_0196a1b2", artifactKey: "report" },
          outcome: "Copies the artifact out of the run's workspace to the workflow's declared `outputsFiles.<key>.path`.",
        },
        {
          label: "Copy it to an explicit path",
          args: { runId: "run_0196a1b2", artifactKey: "report", to: "/path/to/repo/docs/report.md" },
          outcome: "Overrides the destination.",
        },
      ],
      returns: "The published artifact and its destination.",
      pitfalls: ["Refused unless the run finished successfully: publishing is never implicit, and never after a failure or cancel.", "A session of an app only reaches the runs of that app, and `to` must be an absolute path it can write itself.", "The host's access records and `config.json` are never a destination."],
      aip: [58],
    },
    workflow_artifact_get: {
      effect: "read",
      examples: [
        {
          label: "Read an artifact",
          args: { runId: "run_0196a1b2", key: "report" },
          outcome: "Returns the file as `text` (text or JSON artifacts) or `base64` (other types); the `key` comes from `workflow_status`'s `artifacts[]`.",
        },
      ],
      returns: "`text` or `base64`, with `truncated: true` when the file is larger than 1000000 bytes (only the first bytes come back).",
      aip: [58],
    },
    workflow_escalation_resolve: {
      effect: "write",
      examples: [
        {
          label: "Approve a parked approval step",
          args: { runId: "run_0196a1b2", approvalId: "appr_0196c3d4", approved: true, who: "human", note: "Checked the diff" },
          outcome: "The run resumes on the step's approve branch and the decision is ledgered. The approvals engine holds a request for the same step: it is closed without effect once this answer lands, and an answer on it closes this one. A written rule applies to the step (`workflow:<workflow>/<step>`): a delegate must be a responder the rule names and never approves a run it launched (`not_a_responder`, `self_approval`); a no is always allowed. With several approval steps parked at once, `approvalId` is required (`approval_id_required` otherwise).",
        },
        {
          label: "Resume a suspend step with a payload",
          args: { runId: "run_0196a1b2", payload: { environment: "staging" } },
          outcome: "The parked `suspend` step receives the payload (see `awaitingSuspend` in `workflow_status`). A step also resumes by itself when an event whose name is in its `resume.on` arrives: matching is by event name only, with no run or session correlation, so every run waiting on that name resumes. The step output is `{eventName, eventPayload}` (`eventPayload` is the event's `data`, or the event without `type` and `ts`). `timeout_ms` bounds the wait: `on_timeout: fail` (default) fails the step, `continue` binds `{timedOut: true, onTimeout: \"continue\"}` instead. Known limit: after a daemon restart the in-process walker that would run the next steps is gone and no step journal is replayed, so the deadline is re-armed but an expired wait fails the run even with `on_timeout: continue` (a manual resume after a restart fails it too).",
        },
        {
          label: "Answer an escalated agent question",
          args: { runId: "run_0196a1b2", stageIndex: 0, stepIndex: 0, response: "Use the v2 schema." },
          outcome: "The answer is injected into the awaiting session.",
        },
      ],
      returns: "The run's state after the resolution.",
      humanGate: {
        when: "the run is parked on an approval step (`awaitingApproval` in `workflow_status`)",
        action: "A human decides: approve or reject (`agentproto workflow resolve <runId> --approve` or `--reject`); an agent should not approve on its own.",
      },
      pitfalls: [
        "By default only the owner answers: a call with no operator proof is refused with `operator_proof_required` (`defaults.identity.anonymousOperator`, act `permission_answer`), in all three forms.",
        "The approval form never signs an approval. An agent session with no delegation is refused with `not_delegated`; an orchestrator answers only a run started from its own subtree, as a delegated answer (recorded `by: delegated` on the app ledger with `who: delegated:<sessionId>`; once an engine approval is linked to the step, it is cancelled with reason `delegated`, no signature).",
        "Pick one form: `approvalId` selects the approval form, `payload` the suspend form, and `stageIndex` + `stepIndex` + `response` the legacy escalate form.",
      ],
      aip: [58],
    },
    run_events: {
      effect: "read",
      examples: [
        {
          label: "Read the whole log, then resume where you left off",
          args: { runId: "run_0196a1b2", sinceSeq: 40 },
          outcome: "Events with `seq` greater than 40 (run.* and step.* events) and a `nextSinceSeq` for the next page.",
        },
      ],
      returns: "`events[]` and `nextSinceSeq`.",
      pitfalls: ["At most 500 events per call; loop with `nextSinceSeq` until it stops advancing."],
      aip: [58],
    },
    run_request_input: {
      effect: "write",
      examples: [
        {
          label: "A step's own session asks for a missing value",
          args: {
            prompt: "Which environment should the migration target?",
            schema: { type: "object", properties: { environment: { type: "string" } }, required: ["environment"] },
          },
          outcome: "Suspends the step as `input-required`. It does not end your turn: finish your reply normally.",
        },
      ],
      returns: "An acknowledgement; the run resumes through `workflow_escalation_resolve { runId, payload }`.",
      pitfalls: [
        "Only callable from inside a session a running workflow step spawned; elsewhere it is a tool error with no side effect.",
        "A turn that merely ends with a question does not suspend the step: only this call or a protocol awaiting-input event does.",
      ],
      aip: [58],
    },
  },
})
