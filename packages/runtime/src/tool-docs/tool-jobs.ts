import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `tool-jobs/tools.ts` (the three tools), `tool-jobs/with-tool-detach.ts`
 * (the wrapper), `docs/design/tool-call-detach.md`.
 */
export const toolJobsToolDoc = defineToolFamilyDoc({
  family: "tool-jobs",
  title: "Tool jobs",
  summary:
    "A tool call that is still running after a threshold returns a job id and keeps running; read, list or cancel those jobs.",
  whenToUse: [
    "A tool call answered `{ detached: true, jobId }` and you want its result before the report arrives.",
    "See which long tool calls of this session are still running.",
    "Stop a long tool call you no longer need.",
  ],
  workflow: [
    "Call a long tool as usual (`mcp_imported_call`, `app_tool_call`, `command_execute`, exposed app tools). If it is still running after its threshold, the answer is `{ detached: true, jobId, tool, startedAt, hint }` and the work continues.",
    "Keep working: when the job settles, you are prompted with a report (status, duration, the start of the result).",
    "Call `tool_job_get {jobId}` to read the full result at any time, `tool_job_list` for your jobs, `tool_job_cancel {jobId}` to stop one.",
    "Pass `detach: \"never\"` on a call to wait for the result, or `detach: \"always\"` to get a job id at once, on the tools that accept the argument. A caller the daemon cannot wake, or a mount without `tool_job_get`, always waits.",
  ],
  cliCommands: [],
  seeAlso: ["mcp-import", "commands", "review", "cron"],
  tools: {
    tool_job_get: {
      effect: "read",
      examples: [
        {
          label: "Read one job",
          args: { jobId: "tj_9f3a1c2e" },
          outcome: "Returns the job: `status` (`running`, `done`, `failed`, `cancelled`, `timed-out`), timing, and once settled the full `result` or the `error` with its `failureReason`.",
        },
      ],
      returns: "The job record. `result` is the tool's own result, except past 1 000 000 characters, where it is the cut envelope (see the pitfalls).",
      pitfalls: [
        "A session that continues another (a restart, a migrate) can read the older session's jobs with `tool_job_get`, following the recorded `continuedTo` chain; it cannot cancel or list them. If the older session's row is no longer known, the answer is `not_found`.",
        "You read only your own jobs and those of your descendants; any other id answers `not_found`, like an unknown one. A request with no caller session reads nothing (`caller_required`).",
        "Settled jobs are kept 24 hours. A result over 1 000 000 characters is stored cut: `result` is then `{ truncated: true, originalChars, note, content }` with the first characters as a text part (`isError` and `_meta.ui` are kept, `structuredContent` is dropped), and the job has `resultTruncated: true`.",
        "When your session is restarted (or migrated, or continued fresh) your open jobs move to the new session and the report prompts it; read them there with the same job ids.",
        "A job found still running after a daemon restart settles `failed` with `failureReason: \"host-restart\"`.",
      ],
    },
    tool_job_list: {
      effect: "read",
      examples: [
        { label: "Jobs still running", args: { openOnly: true }, outcome: "Your own open jobs, newest first, without their results. Jobs of sessions you started are not listed here; read or cancel one by id." },
      ],
      returns: "`jobs`: one entry per job with its id, tool, status and timing. Read a result with `tool_job_get`.",
      pitfalls: ["A session holds at most 16 open jobs; past that a call stays synchronous."],
    },
    tool_job_cancel: {
      effect: "write",
      examples: [
        { label: "Stop a job", args: { jobId: "tj_9f3a1c2e" }, outcome: "Aborts the job's signal and settles it `cancelled`; returns `{ jobId, cancelled, status, stopped }`. `stopped: false` (with a `note`) means the work could not be stopped and may still be running." },
      ],
      returns: "`cancelled` is false when the job already settled; `status` is its current status.",
      pitfalls: [
        "A tool that ignores its abort signal keeps working after the job reads `cancelled`: the answer then says `stopped: false`. `command_execute` stops. An imported call (`mcp_imported_call`, imported `app_tool_call`) answers `stopped: unknown`: the upstream server only gets an advisory cancel.",
        "The tool's own hard limit still applies after a detach (an imported call, `command_execute`'s `timeoutMs`).",
      ],
    },
  },
})
