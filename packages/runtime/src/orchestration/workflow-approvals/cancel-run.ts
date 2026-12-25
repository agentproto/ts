/**
 * Cancel a run that is executing: the one path for `WorkflowRunner.cancel` and
 * for an approval step whose timeout cancels the run (`on_timeout: cancel`).
 */

import type { WorkflowRun } from "@agentproto/run"

export interface CancellableRun {
  run: WorkflowRun
  cancelled: boolean
  abort: AbortController
  agents?: { releaseAll: () => Promise<unknown> }
  eventLog?: { append: (event: { type: "run.cancelled"; data: Record<string, never> }) => unknown }
}

/** `beforeWrite` runs only when the run is live, just before its record changes. */
export function cancelExecutingRun(state: CancellableRun, persist?: () => void, beforeWrite?: () => void): void {
  state.cancelled = true
  state.abort.abort()
  // The engine doesn't observe the abort mid-turn: end + archive the
  // run's open step sessions now (which also ends any in-flight wait).
  state.agents?.releaseAll().catch(err => {
    console.warn(`[workflow-runner] releasing step sessions for cancelled run ${state.run.runId} failed:`, err)
  })
  if (state.run.status !== "running" && state.run.status !== "awaiting-input" && state.run.status !== "awaiting-approval") return
  beforeWrite?.()
  state.run.status = "cancelled"
  state.run.endedAt = new Date().toISOString()
  persist?.()
  state.eventLog?.append({ type: "run.cancelled", data: {} })
}
