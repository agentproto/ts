import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `jury-tools.ts` (every tool claim), `jury-runner.ts` (run
 * lifecycle, journal, resume, spending ceilings), `jury-juror-host.ts` (how
 * jurors run, the OpenRouter and exposure guards, the per-profile ceiling),
 * `jury-config.ts` (`juries.json`), `tool-profiles.ts` (profile),
 * `packages/jury/CONTRACT.md` (request and report).
 */
export const juryToolDoc = defineToolFamilyDoc({
  family: "jury",
  title: "Jury runs: blind scores, reveal, bounded debate",
  summary:
    "Have a small panel of independent jurors score a subject against criteria, then read a report that states, per criterion, a score they agree on or an explicit disagreement.",
  whenToUse: [
    "Score one subject (a text, a file, an image) against a list of criteria with several models instead of one.",
    "Find out where jurors disagree, and whether a debate moved anyone.",
    "Continue a jury that a daemon restart or a cancel cut short.",
  ],
  workflow: [
    "Call `jury_run` with a `request` naming a jury from `~/.agentproto/juries.json` (`jury`) or listing `jurors`; it returns `juryId` at once.",
    "Poll `jury_status` with that `juryId` until `status` leaves `running`; read `juryStatus`, then `report.final` and `report.disagreements`.",
    "To stop a jury, call `jury_cancel`; to continue an `interrupted`, `cancelled` or `failed` one, call `jury_run` with `resume: <juryId>`.",
  ],
  cliCommands: [
    {
      verb: "jury",
      command: "agentproto jury run --request ./request.json --jury default --wait",
      note: "Same `jury_run` through the daemon. `jury status <juryId>` and `jury cancel <juryId>` map to the other two tools.",
    },
  ],
  seeAlso: ["review", "sessions"],
  tools: {
    jury_run: {
      effect: "external",
      examples: [
        {
          label: "Start a jury and poll it later",
          args: {
            request: {
              subject: { title: "Sample text", sensitivity: "public", parts: [{ id: "p1", kind: "text", text: "A short text to score." }] },
              criteria: [{ id: "clarity", label: "Clarity", scale: { min: 1, max: 5 }, evidence: "quote" }],
              jury: "default",
            },
          },
          outcome: "Returns `{ juryId, status: \"running\", journalPath }` at once. Poll `jury_status`.",
        },
        {
          label: "Continue an interrupted jury",
          args: { resume: "jury-20261207120000-ab12cd", wait: true },
          outcome: "Replays the complete rounds from the journal and continues in fresh juror sessions; returns the report.",
        },
      ],
      returns:
        "Without `wait`: `juryId`, `status`, `journalPath`. With `wait`: the run view (`status`, `juryStatus`, `report`), or, when the wait outlasts the host's detach threshold, a detached result with a job id.",
      pitfalls: [
        "A `wait: true` call that outlasts the threshold returns a job id and you are prompted with the report when the run ends; the `juryId` is in that report, and before then it is the newest running entry of `jury_status` without an id (that call lists recent runs). Do not loop on it.",
        "`tool_job_cancel` ends only the job, never the run: the jury keeps running and spending. To stop it call `jury_cancel` with the `juryId`.",
        "After a daemon restart the job is reported `host-restart` and the run reads `interrupted`: continue it with `jury_run { resume }`.",
        "A `jury` name that `juries.json` does not define is an error that lists the names that exist; inline `jurors` always work.",
        "A `private` subject is sent only to jurors whose `exposure` is in `protocol.allowExposure`; the others are dropped with class `policy` before anything is sent.",
        "A Claude juror routed through OpenRouter is refused (class `policy`); Claude runs through the Claude Code adapter and a subscription.",
        "At most two jurors run at once per access profile (`maxConcurrentPerProfile` in `juries.json`); other turns wait for a slot.",
        "`batchMaxCostUsd` and `protocol.maxCostUsd` stop a jury between rounds, never inside one: a round already started is paid for.",
      ],
    },
    jury_status: {
      effect: "read",
      examples: [
        {
          label: "Read one run",
          args: { juryId: "jury-20261207120000-ab12cd" },
          outcome: "While running: `status`, `roundsCompleted`, `sessionIds`. Once settled: also `juryStatus` and the full `report`.",
        },
        {
          label: "List recent runs",
          args: { limit: 10 },
          outcome: "Returns `{ runs }`, compact rows without the report.",
        },
      ],
      returns:
        "`status` (`running`, `done`, `failed`, `cancelled`, `interrupted`), `juryStatus` (`consensus`, `partial`, `split`, `incomplete`, `interrupted`) and `report` once settled.",
      pitfalls: [
        "`status` is the run, `juryStatus` is the outcome of the jury: a `done` run can be `split`. Neither is an average score.",
        "A run the daemon lost to a restart reads `interrupted`, with the rounds already complete kept in its journal.",
      ],
    },
    jury_cancel: {
      effect: "write",
      examples: [
        {
          label: "Cancel a running jury",
          args: { juryId: "jury-20261207120000-ab12cd" },
          outcome: "Kills the juror sessions and returns `{ juryId, cancelled, status }`; `cancelled: false` when it was not running.",
        },
      ],
      returns: "`cancelled` (true only if the run was still running) and the run's `status` after the call.",
      pitfalls: ["The journal is kept: the run can be resumed with `jury_run { resume }`."],
    },
  },
})
