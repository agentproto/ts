/**
 * Shared background-job registry for worktree gc runs. Both the
 * `worktree_gc` MCP tool and `POST /worktrees/gc` (with `wait: false`) start
 * jobs here, so a caller with a hard request deadline (a cron script, a
 * curl with a timeout) can get a jobId back at once and poll
 * `GET /worktrees/gc/jobs/:id` instead of holding one request open for the
 * whole plan + apply.
 */
import { agentprotoHome } from "../agentproto-home.js"
import { join } from "node:path"
import { createBackgroundJobRegistry, type BackgroundJob } from "../automation/background-jobs.js"
import type { WorktreeGcResult } from "./gc.js"

export const worktreeGcJobs = createBackgroundJobRegistry<WorktreeGcResult>({
  idPrefix: "wgc_",
  defaultDir: join(agentprotoHome(), "worktree-gc", "jobs"),
})

export const worktreeGcBackgroundView = (job: BackgroundJob<WorktreeGcResult>): object =>
  worktreeGcJobs.backgroundView(job, {
    tool: "worktree_gc_status",
    hint:
      "Running in the background (it keeps going even if you never poll). " +
      "Call worktree_gc_status with this jobId about every 30 s; when done it " +
      "returns the same result worktree_gc returns inline.",
  })

/** The poll view of a job: running/failed progress, or the done result.
 *  Falls back to the on-disk result file after a daemon restart. */
export async function worktreeGcJobView(jobId: string): Promise<object | undefined> {
  const job = worktreeGcJobs.get(jobId)
  if (!job) {
    const parsed = await worktreeGcJobs.readResultFile(jobId)
    if (parsed === undefined) return undefined
    return { jobId, status: "done", resultPath: worktreeGcJobs.resultPathFor(jobId), result: parsed }
  }
  if (job.status !== "done") return worktreeGcJobs.progressView(job)
  return {
    jobId: job.id,
    status: "done",
    endedAt: job.endedAt,
    ...(job.resultPath !== undefined ? { resultPath: job.resultPath } : {}),
    result: job.result,
  }
}
