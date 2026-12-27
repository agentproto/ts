/**
 * Start a provider's bundled workflow and hold the call for it, the way `app_call` and a module role call do (AIP-53,
 * `app_call`): `wait: true` (the default) holds the call until the run ends, `wait: false` returns as soon as the run
 * has started. A held call is bounded; when the bound is reached with the run still going, the call returns the run
 * reference, never an error, so the caller never loses a run that is still going. The reference is the run id
 * `workflow_status` and `workflow_cancel` already carry: this adds no notion of a run.
 */

import type { WorkflowRunner } from "../../orchestration/workflow-runner.js"
import type { InstalledApp } from "../registry.js"

/** Default bounded wait for a dispatched workflow run to reach a terminal status. */
export const DEFAULT_APP_CALL_TIMEOUT_MS = 60_000
/** Hard cap on `timeoutMs`: a caller cannot hold a call forever. */
export const MAX_APP_CALL_TIMEOUT_MS = 300_000
const POLL_INTERVAL_MS = 500

export type RunCallResult =
  | { readonly ok: true; readonly output: unknown; readonly runId: string; readonly durationMs: number }
  | { readonly ok: true; readonly runId: string; readonly status: "running"; readonly durationMs: number }
  | { readonly ok: false; readonly error: string; readonly errorCode: "workflow-failed" | "workflow-not-exposed" }

export interface RunProviderWorkflowInput {
  readonly runner: WorkflowRunner
  readonly provider: InstalledApp
  readonly workflow: string
  readonly input?: unknown
  readonly callerApp?: { readonly appId: string; readonly proved: boolean }
  readonly wait?: boolean
  readonly timeoutMs?: number
  /** Written once per call: the caller's label, `ok` or not. */
  readonly log: (durationMs: number, ok: boolean) => void
  /** Prefix of the error messages (`app_call`, `app_module_call`). */
  readonly label: string
}

export async function runProviderWorkflow(call: RunProviderWorkflowInput): Promise<RunCallResult> {
  const { runner, provider, workflow, label } = call
  const startedAt = Date.now()
  const ref = provider.workflows.find(w => w.id === workflow)
  if (!ref) {
    return { ok: false, errorCode: "workflow-not-exposed", error: `${label}: app "${provider.appId}" exposes workflow "${workflow}" but does not bundle it.` }
  }
  let run: Awaited<ReturnType<typeof runner.startFromFile>>
  try {
    run = await runner.startFromFile({ path: ref.path, input: call.input, appId: provider.appId, ...(call.callerApp ? { callerApp: call.callerApp } : {}) })
  } catch (err) {
    call.log(Date.now() - startedAt, false)
    return { ok: false, errorCode: "workflow-failed", error: `${label}: could not start workflow "${workflow}" on "${provider.appId}": ${err instanceof Error ? err.message : String(err)}` }
  }
  if (call.wait === false) {
    call.log(Date.now() - startedAt, true)
    return { ok: true, runId: run.runId, status: "running", durationMs: Date.now() - startedAt }
  }
  const timeoutMs = Math.min(Math.max(1, call.timeoutMs ?? DEFAULT_APP_CALL_TIMEOUT_MS), MAX_APP_CALL_TIMEOUT_MS)
  for (;;) {
    const status = runner.status(run.runId)
    if (status !== undefined && (status.status === "done" || status.status === "failed" || status.status === "cancelled")) {
      const durationMs = Date.now() - startedAt
      if (status.status !== "done") {
        call.log(durationMs, false)
        return {
          ok: false,
          errorCode: "workflow-failed",
          error: `${label}: workflow "${workflow}" on "${provider.appId}" ended ${status.status}${status.error !== undefined ? `: ${status.error}` : ""}.`,
        }
      }
      call.log(durationMs, true)
      const output = runner.status(run.runId, { resolveOutputs: true })?.output ?? status.output
      return { ok: true, output, runId: run.runId, durationMs }
    }
    if (Date.now() - startedAt >= timeoutMs) {
      // The bound is reached and the run is still going: hand back the reference, not an error.
      call.log(Date.now() - startedAt, true)
      return { ok: true, runId: run.runId, status: "running", durationMs: Date.now() - startedAt }
    }
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
  }
}
