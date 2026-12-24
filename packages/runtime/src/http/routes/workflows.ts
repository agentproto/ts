import { type IncomingMessage, type ServerResponse } from "node:http"
import type { WorkflowRunner, WorkflowStage } from "../../orchestration/workflow-runner.js"
import { appDoorRefusal, hideIsolatedRuns } from "../../apps/isolated/reach.js"
import { readJsonBody } from "../http-request-body.js"

/**
 * /workflows routes — start, list, poll, cancel, and resolve escalations
 * for background workflow runs (ordered stages of steps that run
 * concurrently within a stage, gated by a barrier). Returns `true` when
 * it handled the request so the dispatcher skips the 404 path.
 *
 *   POST /workflows                          → start a run (WorkflowRun)
 *   GET  /workflows                          → { runs: WorkflowRun[] }
 *   GET  /workflows/:id                      → WorkflowRun
 *   POST /workflows/:id/cancel               → { runId, status }
 *   POST /workflows/:id/escalation/resolve   → { runId, ok }
 *
 * Thin adapters over the same WorkflowRunner the MCP `workflow_start/
 * status/cancel/escalation_resolve/list` tools call — no duplicated
 * orchestration logic between the two transports.
 */
export async function handleWorkflows(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  workflowRunner: WorkflowRunner,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  // A run of an app served on its own origin is judged like the tool of the same name, before anything is read or changed.
  const refused = (tool: string, args: Record<string, unknown>): boolean => {
    const r = appDoorRefusal(tool, args)
    if (r === undefined) return false
    json(403, { error: r.code, message: r.message })
    return true
  }

  if (path === "/workflows" && req.method === "GET") {
    json(200, { runs: hideIsolatedRuns(workflowRunner.list()) })
    return true
  }

  if (path === "/workflows" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const workflowId = typeof b.workflowId === "string" ? b.workflowId : ""
    if (!workflowId) {
      json(400, { error: "missing_workflowId" })
      return true
    }
    if (refused("workflow_start", { workflowId })) return true
    if (!Array.isArray(b.stages) || b.stages.length === 0) {
      json(400, {
        error: "missing_stages",
        message: "body must include a non-empty `stages` array",
      })
      return true
    }
    try {
      const run = await workflowRunner.start({
        workflowId,
        stages: b.stages as WorkflowStage[],
        ...(typeof b.workspaceSlug === "string" ? { workspaceSlug: b.workspaceSlug } : {}),
        ...(typeof b.cwd === "string" ? { cwd: b.cwd } : {}),
        ...(typeof b.notifyUrl === "string" ? { notifyUrl: b.notifyUrl } : {}),
      })
      json(201, run)
    } catch (err) {
      json(400, {
        error: "start_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // /workflows/:id/cancel
  const cancelMatch = path.match(/^\/workflows\/([^/]+)\/cancel$/)
  if (cancelMatch && req.method === "POST") {
    const runId = decodeURIComponent(cancelMatch[1] ?? "")
    // The caller's proof is bound to the body: read it (whatever it holds) before the proof is asked for.
    await readJsonBody(req)
    if (refused("workflow_cancel", { runId })) return true
    if (!workflowRunner.status(runId)) {
      json(404, { error: "run_not_found", runId })
      return true
    }
    workflowRunner.cancel(runId)
    const run = workflowRunner.status(runId)
    json(200, { runId, status: run?.status ?? "not_found" })
    return true
  }

  // /workflows/:id/escalation/resolve
  const resolveMatch = path.match(/^\/workflows\/([^/]+)\/escalation\/resolve$/)
  if (resolveMatch && req.method === "POST") {
    const runId = decodeURIComponent(resolveMatch[1] ?? "")
    const body = await readJsonBody(req)
    if (refused("workflow_escalation_resolve", { runId })) return true
    if (!workflowRunner.status(runId)) {
      json(404, { error: "run_not_found", runId })
      return true
    }
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const stageIndex = typeof b.stageIndex === "number" ? b.stageIndex : undefined
    const stepIndex = typeof b.stepIndex === "number" ? b.stepIndex : undefined
    const response = typeof b.response === "string" ? b.response : undefined
    if (stageIndex === undefined || stepIndex === undefined || response === undefined) {
      json(400, {
        error: "invalid_body",
        message:
          "body must include `stageIndex` (number), `stepIndex` (number), and `response` (string)",
      })
      return true
    }
    workflowRunner.resolve(runId, stageIndex, stepIndex, response)
    json(200, { runId, ok: true })
    return true
  }

  // /workflows/:id
  const idMatch = path.match(/^\/workflows\/([^/]+)$/)
  if (idMatch && req.method === "GET") {
    const runId = decodeURIComponent(idMatch[1] ?? "")
    if (refused("workflow_status", { runId })) return true
    const run = workflowRunner.status(runId)
    if (!run) {
      json(404, { error: "run_not_found", runId })
      return true
    }
    json(200, run)
    return true
  }

  return false
}
