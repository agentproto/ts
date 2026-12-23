/**
 * `tool_job_get`, `tool_job_list`, `tool_job_cancel`: the read and cancel
 * surface of tool jobs (docs/design/tool-call-detach.md, section 4).
 *
 * A caller reads and cancels its own jobs and those of its descendants (`tool_job_get`, `tool_job_cancel`);
 * `tool_job_get` also reads the jobs of a session it succeeds along a `continuedTo` chain (a restart's
 * resumed transcript points at them), but cannot cancel those;
 * `tool_job_list` lists its own jobs only (descendants are not listed in slice 1).
 * A job that exists but belongs to someone else answers exactly like an
 * unknown one, so a session cannot probe job ids. A request with no caller
 * session reads and cancels nothing (`caller_required`). All three tools are
 * in the floor: they are never detached.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import type { ToolJob, ToolJobRegistry } from "./types.js"
import { runToolCancelNote } from "./detach-config.js"
import { handlerStopped } from "./with-tool-detach.js"

/** How long `tool_job_cancel` waits to learn whether the work really stopped. */
const CANCEL_STOP_WAIT_MS = 3_000

export interface ToolJobToolsDeps {
  registry: ToolJobRegistry
  /** The trusted caller of this request; absent: no access. */
  callerSessionId?: string
  /** True when `sessionId` descends from `ancestorId` (parent lineage). */
  isDescendant?: (sessionId: string, ancestorId: string) => boolean
  /** True when `sessionId` is a successor of `predecessorId`: reached by following `continuedTo` from
   *  the predecessor's row, bounded and cycle-safe. Read access to `tool_job_get` only. */
  isSuccessor?: (sessionId: string, predecessorId: string) => boolean
  /** How long `tool_job_cancel` waits to learn whether the work really stopped (tests shorten it). */
  stopWaitMs?: number
}

const JOB_ID = z.string().regex(/^tj_[0-9a-f]{8}$/, "a tool job id looks like tj_9f3a1c2e")

const text = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  ...(isError ? { isError: true as const } : {}),
})

const callerRequired = () =>
  text({ error: "caller_required", message: "Tool jobs belong to a session; this request has no caller session." }, true)

const notFound = (jobId: string) => text({ error: "not_found", message: `No tool job ${jobId} for this caller.` }, true)

function summary(job: ToolJob): Record<string, unknown> {
  const { result, ...rest } = job
  return { ...rest, ...(result !== undefined ? { hasResult: true } : {}) }
}

export function registerToolJobTools(server: McpServer, deps: ToolJobToolsDeps): void {
  const { registry, callerSessionId } = deps
  const visible = (job: ToolJob): boolean =>
    callerSessionId !== undefined &&
    (job.callerSessionId === callerSessionId || deps.isDescendant?.(job.callerSessionId, callerSessionId) === true)

  const readable = (job: ToolJob): boolean =>
    visible(job) || (callerSessionId !== undefined && deps.isSuccessor?.(callerSessionId, job.callerSessionId) === true)

  server.tool(
    "tool_job_get",
    "Read one tool job: status and, once settled, its result (a result over 1 000 000 characters is stored cut, with `resultTruncated: true`). A tool job is a long tool call that returned a job id; you are prompted when it settles, so call this only to read the result on demand.",
    { jobId: JOB_ID.describe("Job id returned by a detached call (tj_...).") },
    async ({ jobId }) => {
      if (callerSessionId === undefined) return callerRequired()
      const job = registry.get(jobId) ?? (await registry.read(jobId))
      if (!job || !readable(job)) return notFound(jobId)
      return text(job)
    },
  )

  server.tool(
    "tool_job_list",
    "List your own tool jobs (not those of sessions you started), newest first: the open ones and the settled ones still retained (24 h). Results are left out; read one with tool_job_get.",
    {
      openOnly: z.boolean().optional().describe("Only jobs still running."),
    },
    async ({ openOnly }) => {
      if (callerSessionId === undefined) return callerRequired()
      const live = registry.listByCaller(callerSessionId, openOnly ? { openOnly: true } : undefined)
      // Settled jobs are retained on disk for 24 h: they survive a daemon restart.
      const seen = new Set(live.map(j => j.id))
      const stored = openOnly ? [] : (await registry.listStored(callerSessionId)).filter(j => !seen.has(j.id))
      return text({ jobs: [...live, ...stored].map(summary) })
    },
  )

  server.tool(
    "tool_job_cancel",
    "Cancel a running tool job: its abort signal fires and the job settles as cancelled. A job that already settled is left as it is. `stopped` says whether the work really ended within 3 s: `true`; `false` when the tool ignores its abort signal and may still be running; `unknown` for an imported tool, where the upstream server only receives an advisory cancel, or for a waiting `device_prompt`, whose turn goes on at the host. A `note` explains what goes on after a cancel.",
    { jobId: JOB_ID.describe("Job id to cancel (tj_...).") },
    async ({ jobId }) => {
      if (callerSessionId === undefined) return callerRequired()
      const job = registry.get(jobId)
      if (!job || !visible(job)) return notFound(jobId)
      const cancelled = registry.cancel(jobId, "cancelled by tool_job_cancel")
      const runNote = runToolCancelNote(job.tool, job.args)
      const stopped = cancelled ? await handlerStopped(jobId, deps.stopWaitMs ?? CANCEL_STOP_WAIT_MS) : undefined
      if (stopped !== undefined) await registry.markStopped(jobId, stopped)
      return text({
        jobId,
        cancelled,
        status: registry.get(jobId)?.status ?? job.status,
        ...(stopped !== undefined ? { stopped } : {}),
        ...(stopped === false ? { note: "The work could not be stopped and may still be running." } : {}),
        ...(stopped !== undefined && stopped !== false && (runNote !== undefined || stopped === "unknown")
          ? { note: runNote ?? "The local call was aborted. The upstream server only receives an advisory cancel and may still be running the work." }
          : {}),
      })
    },
  )
}
