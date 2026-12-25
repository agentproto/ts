import { type IncomingMessage, type ServerResponse } from "node:http"
import { cronJobHealth } from "../../automation/cron-scheduler.js"
import { normalizeCronNotifyTo } from "../../automation/cron-notice.js"
import { normalizeCronRetry } from "../../automation/cron-retry.js"
import { appDoorRefusal } from "../../apps/isolated/reach.js"
import { readJsonBody } from "../http-request-body.js"

/**
 * /cron routes:
 *   POST   /cron          → create a new cron job
 *   GET    /cron          → list all cron jobs
 *   GET    /cron/runs     → page through run history
 *   PATCH  /cron/:id      → update or pause/resume a cron job
 *   DELETE /cron/:id      → delete a cron job
 *   POST   /cron/:id/run  → manually fire a cron job
 */
export async function handleCron(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  scheduler: import("../../automation/cron-scheduler.js").CronScheduler,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/cron" && req.method === "GET") {
    json(200, { jobs: scheduler.list() })
    return true
  }

  if (path === "/cron/runs" && req.method === "GET") {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams
    const rawLimit = params.get("limit")
    const limit = rawLimit === null ? undefined : Number(rawLimit)
    try {
      json(200, scheduler.runs({
        jobId: params.get("jobId") ?? undefined,
        limit,
        cursor: params.get("cursor") ?? undefined,
      }))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      json(message.includes("not found") ? 404 : 400, { error: "runs_failed", message })
    }
    return true
  }

  if (path === "/cron" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const schedule = typeof b.schedule === "string" ? b.schedule : ""
    if (!schedule) {
      json(400, { error: "missing_schedule" })
      return true
    }
    const action = b.action
    if (!action || typeof action !== "object") {
      json(400, { error: "missing_action" })
      return true
    }
    if (b.notify !== undefined && b.notify !== "always" && b.notify !== "onFailure") {
      json(400, { error: "invalid_body", message: 'notify must be "always" or "onFailure"' })
      return true
    }
    if (b.catchUp !== undefined && typeof b.catchUp !== "boolean") {
      json(400, { error: "invalid_body", message: "catchUp must be a boolean" })
      return true
    }
    let retry: { attempts: number; delayMs: number } | undefined
    let notifyTo: string | undefined
    try {
      retry = normalizeCronRetry(b.retry)
      notifyTo = normalizeCronNotifyTo(b.notifyTo)
    } catch (err) {
      json(400, { error: "invalid_body", message: err instanceof Error ? err.message : String(err) })
      return true
    }
    try {
      const job = await scheduler.create({
        label: typeof b.label === "string" ? b.label : undefined,
        schedule,
        timezone: typeof b.timezone === "string" ? b.timezone : undefined,
        recurring: typeof b.recurring === "boolean" ? b.recurring : true,
        action: action as import("../../automation/cron-scheduler.js").CronAction,
        ...(typeof b.catchUp === "boolean" ? { catchUp: b.catchUp } : {}),
        ...(retry ? { retry } : {}),
        ...(notifyTo ? { notifyTo } : {}),
        ...(b.notify !== undefined
          ? { notify: b.notify as import("../../automation/cron-scheduler.js").CronNotify }
          : {}),
        // This route is gated by the operator token (or an allowlisted
        // Origin) and carries no session identity, so the creator is always
        // the operator. `agentproto cron add` and other operator clients
        // create jobs here.
        createdBy: { kind: "operator" },
      })
      json(201, job)
    } catch (err) {
      json(400, {
        error: "create_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // /cron/:id/run — manual fire
  const runMatch = path.match(/^\/cron\/([^/]+)\/run$/)
  if (runMatch && req.method === "POST") {
    const jobId = decodeURIComponent(runMatch[1] ?? "")
    try {
      const result = await scheduler.run(jobId)
      // Additive: `jobId` and `result` stay, plus whether a run started and
      // the session it spawned.
      json(200, { jobId, ...result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes("not found") ? 404 : 500
      json(status, { error: "run_failed", message: msg })
    }
    return true
  }

  // /cron/:id
  const idMatch = path.match(/^\/cron\/([^/]+)$/)
  if (!idMatch) return false
  const jobId = decodeURIComponent(idMatch[1] ?? "")

  if (req.method === "GET") {
    const job = scheduler.get(jobId)
    if (!job) {
      json(404, { error: "job_not_found", jobId })
      return true
    }
    // Same shape `cron_get` returns: the full job, its health projection, and
    // its live run state (running + the in-flight run's session id).
    json(200, { ...job, health: cronJobHealth(job), ...scheduler.runState(jobId) })
    return true
  }

  // A change to a job is judged on the app the job was made for, after the body is read (the proof is bound to it).
  const refusedFor = (tool: "cron_update" | "cron_delete"): boolean => {
    const r = appDoorRefusal(tool, { jobId })
    if (r === undefined) return false
    json(403, { error: r.code, message: r.message })
    return true
  }

  if (req.method === "DELETE") {
    await readJsonBody(req)
    if (refusedFor("cron_delete")) return true
    try {
      scheduler.delete(jobId)
      json(200, { ok: true, jobId })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(404, { error: "job_not_found", message: msg })
    }
    return true
  }

  if (req.method === "PATCH") {
    const body = await readJsonBody(req)
    if (refusedFor("cron_update")) return true
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const allowed = new Set(["schedule", "label", "timezone", "recurring", "active", "action", "notify", "catchUp", "retry", "notifyTo"])
    if (Object.keys(b).some(key => !allowed.has(key)) ||
        (b.schedule !== undefined && (typeof b.schedule !== "string" || !b.schedule)) ||
        (b.label !== undefined && b.label !== null && typeof b.label !== "string") ||
        (b.timezone !== undefined && b.timezone !== null && typeof b.timezone !== "string") ||
        (b.recurring !== undefined && typeof b.recurring !== "boolean") ||
        (b.active !== undefined && typeof b.active !== "boolean") ||
        (b.catchUp !== undefined && typeof b.catchUp !== "boolean") ||
        (b.notify !== undefined && b.notify !== null && b.notify !== "always" && b.notify !== "onFailure") ||
        (b.action !== undefined && (!b.action || typeof b.action !== "object" || Array.isArray(b.action)))) {
      json(400, { error: "invalid_body" })
      return true
    }
    try {
      normalizeCronRetry(b.retry)
      normalizeCronNotifyTo(b.notifyTo)
    } catch (err) {
      json(400, { error: "invalid_body", message: err instanceof Error ? err.message : String(err) })
      return true
    }
    try {
      const job = await scheduler.update(jobId, b as import("../../automation/cron-scheduler.js").CronUpdate)
      json(200, job)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      json(message.includes("not found") ? 404 : 400, { error: "update_failed", message })
    }
    return true
  }

  return false
}
