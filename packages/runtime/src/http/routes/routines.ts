import { type IncomingMessage, type ServerResponse } from "node:http"
import { appDoorRefusal } from "../../apps/isolated/reach.js"
import { readJsonBody } from "../http-request-body.js"
import { RoutineError, type RoutineErrorCode } from "../../routines/routine-error.js"
import { parseSetEnabledInput } from "../../routines/agent-routine-consent.js"

const routineErrorStatus: Record<RoutineErrorCode, number> = {
  ROUTINE_NOT_FOUND: 404,
  ROUTINE_FINGERPRINT_MISMATCH: 409,
  ROUTINE_UNRESOLVED: 422,
  ROUTINE_INVALID: 400,
}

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
 *   POST /routine-defs/:ref/enabled {enabled} → turn an installed app's routine, or an agent card's
 *   routine, on or off (`routine_set_enabled`; `:ref` is the URL-encoded `<appId>/<id>` or
 *   full `agent:<cardKey>/<id>` name; the body is `{ enabled, fingerprint? }`, any other field is refused).
 *   Errors include ROUTINE_NOT_FOUND (404), ROUTINE_FINGERPRINT_MISMATCH (409),
 *   ROUTINE_UNRESOLVED (422) and ROUTINE_INVALID (400).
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

  // `.+`: an agent routine's full name (`agent:<cardKey>/<id>`) may hold `/`, raw or encoded.
  const enabledMatch = path.match(/^\/routine-defs\/(.+)\/enabled$/)
  if (enabledMatch && req.method === "POST") {
    let ref: string
    try {
      ref = decodeURIComponent(enabledMatch[1] ?? "")
    } catch {
      json(400, { error: "ROUTINE_INVALID", message: "ref is not valid URL encoding" })
      return true
    }
    const body = (await readJsonBody(req)) as Record<string, unknown> | null
    // The ref is the URL's: a `ref` in the body is an unknown field, like any other.
    const fields = body && typeof body === "object" && !Array.isArray(body) ? body : {}
    const input = "ref" in fields ? { ok: false as const, message: "unknown field(s): ref; only enabled and fingerprint are accepted in the body" } : parseSetEnabledInput({ ...fields, ref })
    if (!input.ok) {
      json(400, { error: "ROUTINE_INVALID", message: input.message })
      return true
    }
    const refused = appDoorRefusal("routine_set_enabled", { ref })
    if (refused) {
      json(403, { error: refused.code, message: refused.message })
      return true
    }
    try {
      json(200, { ref, enabled: input.enabled, ...(await registrar.setAppRoutineEnabled(ref, input.enabled, input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : undefined)) })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(err instanceof RoutineError ? routineErrorStatus[err.code] : 500, { error: err instanceof RoutineError ? err.code : "set_enabled_failed", message: msg })
    }
    return true
  }

  const triggerMatch = path.match(/^\/routine-defs\/(.+)\/trigger$/)
  if (triggerMatch && req.method === "POST") {
    try {
      const routineId = decodeURIComponent(triggerMatch[1] ?? "")
      const result = await registrar.trigger(routineId)
      json(200, { routineId, ...result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof RoutineError) {
        json(routineErrorStatus[err.code], { error: err.code, message: msg })
      } else {
        json(500, { error: "trigger_failed", message: msg })
      }
    }
    return true
  }

  return false
}
