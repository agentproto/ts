import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `orchestration-tools.ts` (`routine_*`), `routine-registrar.ts`
 * (`reconcile`, `trigger`), `tool-profiles.ts` (profile).
 */
export const routinesToolDoc = defineToolFamilyDoc({
  family: "routines",
  title: "Routines (ROUTINE.md definitions)",
  summary:
    "List the routine definitions (from `.routines/`, installed apps and agent cards), re-scan them so a new or edited one schedules without a restart, and fire one on demand.",
  whenToUse: [
    "Check which routines the daemon knows about, who declares them (`owner`, `source`) and whether they are really enabled.",
    "Apply a newly written or edited `.routines/<id>/ROUTINE.md` without restarting the daemon.",
    "Test a routine's target now instead of waiting for its schedule.",
  ],
  workflow: [
    "Write or edit `.routines/<id>/ROUTINE.md` in the workspace.",
    "Call `routine_reconcile`: it registers, updates and removes the matching cron jobs and reports `registered`, `skipped`, `removed` and `errors`.",
    "Call `routine_list` to confirm the routine (an app's routines are listed as `<appId>/<id>` and start disabled: turn one on with `routine_set_enabled`; the routines an agent card declares in its AGENT.md `routines:` are listed as `agent:<cardKey>/<id>`, off until a person switches them on with `routine_set_enabled`), then `routine_trigger` with its `routineId` to test the target.",
  ],
  cliCommands: [],
  seeAlso: ["cron", "workflows", "ap-cron", "ap-reactions"],
  tools: {
    routine_list: {
      effect: "read",
      examples: [
        {
          label: "List the known routines",
          args: { limit: 20 },
          outcome: "Rows: `id`, `description`, `version`, `schedule`, `enabled` (the real state), `owner` (`workspace`, `app:<appId>` or `agent:<cardKey>`), `source` (`workspace`, `app` or `agent`), `tags`.",
        },
        {
          label: "Include target and retry settings",
          args: { full: true },
          outcome: "The complete frontmatter, including `target`, `retry`, `on_failure` and `metadata`.",
        },
      ],
      returns: "Routine definitions known from the last reconcile and `nextCursor` (an agent or app routine also shows its `fingerprint` for `routine_set_enabled` `consentRevoked` when a change switched it off, and `pausedByFile: true` when it is switched on but its file says `enabled: false`; an agent routine also its `target`); for run history see `workflow_list` and `activities_list`.",
      pitfalls: ["Lists definitions, not runs, and a file that failed to parse is absent (it shows in `routine_reconcile`'s `errors`).",
        "An agent card's routine is reported in `errors` and left out when its entry is invalid (inline routine without `id`, registry ref, path leaving the card or app folder, schedule that is not `cron`, a file another source already declares).",
        "`enabled` is the real state, not the file's: `true` in an agent card's routine does not switch it on, while `false` in an agent or app routine's file pauses a switched-on routine (its consent is kept, and setting it back runs it again).",
        "A fingerprint is `v2:` (it covers the trigger identity too). A consent stored as `v1:` that still matches is rewritten as `v2:` on the next reconcile, the routine stays on."],
      aip: [41],
    },
    routine_reconcile: {
      effect: "write",
      examples: [
        {
          label: "Apply the routine files now",
          args: {},
          outcome:
            "Returns `{ registered, reRegistered?, skipped, removed, errors }`: routine ids now scheduled, any whose job had vanished and was re-registered, ids parsed but not scheduled with a reason (disabled, or a non-cron schedule), cron jobs removed, and files that failed.",
        },
      ],
      returns: "`registered`, `reRegistered?` (declared last pass, job was gone, re-registered now), `skipped[]` (`id`, `reason`), `removed`, `errors[]` (`file`, `error`); for event-schedule routines also `eventBindings` and `reactions` (`active`, `refused`) when the reaction runner is installed.",
      pitfalls: [
        "Safe to repeat: nothing changes when the files did not.",
        "A routine whose job the scheduler refuses (for example an unresolvable harness) lands in `errors` without stopping the rest of the pass.",
      ],
      aip: [41],
    },
    routine_set_enabled: {
      effect: "write",
      examples: [
        {
          label: "Turn on an app's nightly routine",
          args: { ref: "@acme/batch-runner/nightly", enabled: true },
          outcome: "Persists the choice with the installed app and reconciles: returns `{ ref, enabled, registered, skipped, removed, errors }` with its cron job now registered.",
        },
        {
          label: "Turn it off again",
          args: { ref: "@acme/batch-runner/nightly", enabled: false },
          outcome: "Its cron job is removed; the routine stays listed.",
        },
        {
          label: "Turn on an agent card's routine",
          args: { ref: "agent:coach/weekly-review", enabled: true, fingerprint: "v2:<as shown by routine_list>" },
          outcome: "Stores the consent for the version you reviewed (schedule, target, trigger identity and, for a workflow target, the file's content) and reconciles: its cron job is registered, created as the owning agent.",
        },
      ],
      returns: "The reconcile report, plus `ref` and `enabled`. A refusal returns `{ error, message }` with one of `ROUTINE_NOT_FOUND` (404), `ROUTINE_FINGERPRINT_MISMATCH` (409), `ROUTINE_UNRESOLVED` (422) or `ROUTINE_INVALID` (400). An ambiguous workflow ref names the candidates in its message.",
      pitfalls: [
        "Only routines an installed app declares in APP.md `routines:`, or an agent card declares in AGENT.md `routines:` (by its full `agent:<cardKey>/<id>` name, taken whole); a workspace routine is switched with its own `enabled` field. An unknown `ref`, or an unknown field, is an error. Pass the `fingerprint` you saw in `routine_list` (agent or app routine): a mismatch is refused, so you switch on exactly what you reviewed; a `v1:` fingerprint from a read made before the `v2:` format is refused as stale (409 on REST).",
        "This is a reserved act (`host_exec_and_auth`, like `cron_create`): an operator that closed it refuses a caller without operator proof, for app routines too.",
        "An agent routine's consent is kept by the daemon and tied to its schedule, its target, its trigger identity (`identity`, else the owning agent) and, for a workflow target, the content of the workflow file it resolves to (a link swapped to another file counts too; it is re-checked on every reconcile). For an agent target, consent covers the target as written, not the files of another agent's card. If any of them changes, the routine goes back off, its cron job is removed and `routine_list` shows `consentRevoked`; switch it on again to accept the new version. A changed description changes nothing, and `enabled: true` in a card is never consent. A card that disappears and comes back unchanged is on again. A changed schedule, target or workflow file removes the cron job until the routine is switched on again. Switching off also works when the card is unreadable or gone. `enabled: false` in the routine's file only pauses it: the cron job is removed, the consent is kept, `routine_list` shows `pausedByFile: true`, and `enabled: true` back (or no `enabled`) runs it again. This holds for app routines too: an app that ships a routine with `enabled: false` keeps it paused even once switched on.",
        "If an on agent routine's target stops resolving, its existing cron job stays and the reconcile reports it; a new one gets no cron job.",
        "An app's routines always start disabled; the choice lives with the installed app, so it survives restarts and is gone after an uninstall. Only cron-scheduled app routines register; an event-scheduled one stays inactive for now. One switched on is bound like an agent routine to its schedule, target, identity and workflow file: an app update that changes one switches it back off (its cron job is removed, `routine_list` shows `consentRevoked`), also when the routine is dropped and re-added while still switched on. One switched on before this binding existed is bound on the next reconcile and stays on, unless its target does not resolve then: it goes off (`consentRevoked` says why) until switched on again. Switching one on is refused while its routine file cannot be read (`not found`) or its target does not resolve (422 on REST), as for an agent routine.",
      ],
      aip: [41, 53],
    },
    routine_trigger: {
      effect: "external",
      examples: [
        {
          label: "Fire a routine's target now",
          args: { routineId: "nightly-triage" },
          outcome: "Returns `{ routineId, ok, summary }`.",
        },
      ],
      returns: "`ok` and a `summary` of what the target did.",
      pitfalls: [
        "It bypasses the schedule and the `enabled` flag of a workspace routine (and the file's `enabled: false` of any routine), and works even before it was reconciled; the target really runs.",
        "An agent card's routine, or an app's routine, runs only when a person switched it on (`routine_set_enabled`) for its current schedule, target, identity and resolved workflow file; an off one, or one that changed since, is refused.",
        "`routineId` is the directory name under `.routines/`, `<appId>/<id>` for an app routine, or the full `agent:<cardKey>/<id>` name for an agent card's routine.",
      ],
      aip: [41],
    },
  },
})
