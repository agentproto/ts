import { type IncomingMessage, type ServerResponse } from "node:http"
import { appDoorRefusal } from "../../apps/isolated/reach.js"
import { readJsonBody } from "../http-request-body.js"

/**
 * GET /routines → { routines: RoutineListEntry[] } — the AIP-41
 * registrar's `list()` (routine DEFINITIONS from `.routines/*`, installed apps
 * and agent cards, each with its owner, source and real state), mirroring
 * the MCP `routine_list` tool in orchestration-tools.ts.
 *
 * Returns `true` when it handled the request so the dispatcher skips the
 * 404 path.
 */
export async function handleRoutinesListing(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  routineRegistrar: import("../../automation/routine-registrar.js").RoutineRegistrar,
): Promise<boolean> {
  if (path !== "/routines" || req.method !== "GET") return false
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({ routines: routineRegistrar.list() }))
  return true
}

/**
 * /routine-defs routes:
 *   POST /routine-defs/:id/trigger → fire an AIP-41 routine's target
 *   immediately, bypassing its schedule (mirrors POST /cron/:id/run).
 *   POST /routine-defs/:ref/enabled {enabled} → turn an installed app's routine on or off
 *   (`routine_set_enabled`; `:ref` is the URL-encoded `<appId>/<id>`).
 *   POST /routine-defs/reconcile → re-scan `.routines/*` and
 *   register/update/remove live cron jobs to match (the boot-time pass,
 *   callable on demand — see `routine_reconcile` in orchestration-tools.ts).
 *
 * Mounted at a different prefix than /routines (the AIP-41 registrar
 * listing) on purpose — see routine-registrar.ts SPEC note.
 */
export async function handleRoutineDefs(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registrar: import("../../automation/routine-registrar.js").RoutineRegistrar,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/routine-defs/reconcile" && req.method === "POST") {
    try {
      const result = await registrar.reconcile()
      json(200, result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(500, { error: "reconcile_failed", message: msg })
    }
    return true
  }

  const enabledMatch = path.match(/^\/routine-defs\/([^/]+)\/enabled$/)
  if (enabledMatch && req.method === "POST") {
    const ref = decodeURIComponent(enabledMatch[1] ?? "")
    const body = (await readJsonBody(req)) as { enabled?: unknown } | null
    if (typeof body?.enabled !== "boolean") {
      json(400, { error: "invalid_enabled", message: "body must be { enabled: boolean }" })
      return true
    }
    const refused = appDoorRefusal("routine_set_enabled", { ref })
    if (refused) {
      json(403, { error: refused.code, message: refused.message })
      return true
    }
    try {
      json(200, { ref, enabled: body.enabled, ...(await registrar.setAppRoutineEnabled(ref, body.enabled)) })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(msg.includes("not found") ? 404 : 500, { error: "set_enabled_failed", message: msg })
    }
    return true
  }

  const triggerMatch = path.match(/^\/routine-defs\/([^/]+)\/trigger$/)
  if (triggerMatch && req.method === "POST") {
    const routineId = decodeURIComponent(triggerMatch[1] ?? "")
    try {
      const result = await registrar.trigger(routineId)
      json(200, { routineId, ...result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes("not found") ? 404 : 500
      json(status, { error: "trigger_failed", message: msg })
    }
    return true
  }

  return false
}
