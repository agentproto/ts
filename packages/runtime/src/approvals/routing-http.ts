/**
 * Operator HTTP twins over `approvals.routing` (reach/approval-routing.ts):
 *
 *   GET  /approvals/routing[?principal=<p>]       the table, validated
 *   GET  /approvals/routing/explain/<target>      how one target resolves
 *   POST /approvals/routing/<target>              set or unset one line
 *
 * The write route is an OPERATOR surface, like `POST /approvals/:id/cancel`
 * and the decide routes: every write is gated by the daemon's per-boot
 * bearer token (`auth.token`), checked here because these routes are not
 * decision routes, so the generic server only applies its browser-origin
 * guard to them. There is no MCP twin that writes: a session must never be
 * able to move where its own approvals are delivered, and `config_set`
 * refuses the key on purpose (it is not in `CONFIG_KEYS`). The CLI
 * (`agentproto approvals routing …`) is the operator's writer; the one MCP
 * surface is the read-only `approval_routing_explain` tool.
 *
 * Each write:
 *   1. clones the stored table and applies the target's new line (a set
 *      merges the given fields over the existing line, an unset removes it),
 *   2. validates the WHOLE resulting config with `loadApprovalRouting` (the
 *      same validator a boot applies: malformed lines, a key that is not a
 *      target id, and `channels` on a line whose `tools.modes` target is
 *      pinned `bypass` all refuse the write; a channel absent from the
 *      principal's `reach.routes` is a warning and is dropped),
 *   3. saves the validated (normalized) table and applies it hot: the
 *      resolver reads the config on every call, so the next approval
 *      already follows the new line,
 *   4. appends one hash-chained audit event under the approvals governance
 *      workspace (`approvals/governance.ts`) naming the principal, the
 *      target, and the previous and next line.
 */

import { answerBodyTooLarge, readApprovalBody } from "./bounded-body.js"
import type { IncomingMessage, ServerResponse } from "node:http"

import { recordAuditEvent } from "@agentproto/governance-engine"

import {
  CONFIG_FILE_PATH,
  loadConfig,
  withConfigLock,
  ConfigLockError,
  ConfigChangedError,
  saveConfigIfUnchanged,
  ConfigUnreadableError,
  setConfigKey,
} from "../config/config.js"
import { loadConfigStrictWithRaw } from "../config/config-strict.js"
import { InvalidLinkPolicyWriteError } from "../config/save-config.js"
import {
  APPROVAL_ROUTING_CONFIG_KEY,
  ApprovalRoutingError,
  explainApprovalRouting,
  isApprovalRoutingKey,
  loadApprovalRouting,
  reachRoutesForPrincipal,
  type ApprovalRoutingLine,
} from "../reach/approval-routing.js"
import type { ApprovalsEngine } from "./engine.js"
import { resolveApprovalsGovernanceConfig } from "./governance.js"

/** The parts of {@link ApprovalsHttpAuth} these routes use. */
export interface ApprovalRoutingHttpAuth {
  /** The daemon's per-boot bearer token. Absent ⇒ every write is refused
   *  401, the same fail-closed posture as a decide route with no secret. */
  token?: string
}

/** A principal block key: letters, digits, `_` and `-`, like a config key
 *  segment. A name with a dot would be indistinguishable from a dotted
 *  path, so it is refused here. */
const PRINCIPAL_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

/** Routing writes serialize in-process: load, validate and save are one
 *  critical section, so two routing writes cannot interleave. A write can
 *  still race a `config_set` (which carries its own revision discipline
 *  through deps these routes do not receive, `http-server.ts` being a
 *  frozen file); the audit event keeps either outcome traceable. */
let writeChain: Promise<unknown> = Promise.resolve()

async function withWriteLock<T>(run: () => Promise<T>): Promise<T> {
  const result = writeChain.then(run, run)
  writeChain = result.catch(() => undefined)
  return result
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const readJsonBody = readApprovalBody

/** The write options one POST carries. Fields the line does not name are
 *  left as they were (a set merges over the existing line); `unset` removes
 *  the whole line. */
interface RoutingWriteInput {
  unset?: boolean
  channels?: unknown
  urgency?: unknown
  ttlMs?: unknown
  onUndelivered?: unknown
}

/** The line fields the body names, validated one by one; a refusal names
 *  the field. `undefined` fields are simply not set. */
function parseLineFields(input: RoutingWriteInput): { line: ApprovalRoutingLine } | { error: string; message: string } {
  const line: ApprovalRoutingLine = {}
  if (input.channels !== undefined) {
    if (
      !Array.isArray(input.channels) ||
      input.channels.some(c => typeof c !== "string" || c.trim() === "")
    ) {
      return { error: "invalid_channels", message: "channels must be an array of non-empty route entry ids" }
    }
    line.channels = (input.channels as string[]).map(c => c.trim())
  }
  if (input.urgency !== undefined) {
    if (input.urgency !== "low" && input.urgency !== "normal" && input.urgency !== "high") {
      return { error: "invalid_urgency", message: 'urgency must be "low", "normal" or "high"' }
    }
    line.urgency = input.urgency
  }
  if (input.ttlMs !== undefined) {
    if (typeof input.ttlMs !== "number" || !Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
      return { error: "invalid_ttl", message: "ttlMs must be a positive integer of milliseconds" }
    }
    line.ttlMs = input.ttlMs
  }
  if (input.onUndelivered !== undefined) {
    if (input.onUndelivered !== "wait" && input.onUndelivered !== "deny") {
      return { error: "invalid_on_undelivered", message: 'onUndelivered must be "wait" or "deny"' }
    }
    line.onUndelivered = input.onUndelivered
  }
  return { line }
}

/** Dispatch the routing routes. Returns false for any path outside
 *  `/approvals/routing` so the surrounding approval routes continue. */
export async function handleApprovalRouting(req: IncomingMessage, res: ServerResponse, path: string, engine: ApprovalsEngine, auth: ApprovalRoutingHttpAuth): Promise<boolean> {
  try {
    return await handleApprovalRoutingRoutes(req, res, path, engine, auth)
  } catch (error) {
    if (answerBodyTooLarge(res, error)) return true
    throw error
  }
}

async function handleApprovalRoutingRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  engine: ApprovalsEngine,
  auth: ApprovalRoutingHttpAuth,
): Promise<boolean> {
  if (path !== "/approvals/routing" && !path.startsWith("/approvals/routing/")) return false
  const method = req.method ?? "GET"

  const explainMatch = path.match(/^\/approvals\/routing\/explain\/([^/]+)$/)
  if (explainMatch && method === "GET") {
    let target: string
    try {
      target = decodeURIComponent(explainMatch[1] ?? "")
    } catch {
      json(res, 400, { error: "invalid_target", message: "the target segment is not a valid encoding" })
      return true
    }
    const qs = new URLSearchParams(req.url?.split("?")[1] ?? "")
    // The doc's stated default is `owner`: an explain without --principal
    // resolves the owner's block WITH its route, so the reported channels
    // are what a boot would apply.
    const principal = qs.get("principal") ?? "owner"
    const action = qs.get("action") ?? undefined
    if (!PRINCIPAL_RE.test(principal)) {
      json(res, 400, { error: "invalid_principal", message: "principal must be a short block key" })
      return true
    }
    const config = await loadConfig()
    try {
      const route = reachRoutesForPrincipal(config, principal)
      const explain = explainApprovalRouting(config, {
        target,
        principal,
        ...(action !== undefined ? { action } : {}),
        ...(route ? { route } : {}),
      })
      json(res, 200, { path: CONFIG_FILE_PATH(), ...explain })
    } catch (err) {
      if (err instanceof ApprovalRoutingError) json(res, 400, { error: "invalid_routing", message: err.message, issues: err.issues })
      else json(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  if (path === "/approvals/routing" && method === "GET") {
    const qs = new URLSearchParams(req.url?.split("?")[1] ?? "")
    const principal = qs.get("principal") ?? undefined
    if (principal !== undefined && !PRINCIPAL_RE.test(principal)) {
      json(res, 400, { error: "invalid_principal", message: "principal must be a short block key" })
      return true
    }
    // Channel checks against a route are per principal (each principal has
    // its own `reach.routes.<principal>`): a `?principal=` filter checks
    // that principal's channels against its route, the same way a boot
    // does; the unfiltered table is validated shape-wise and the checks
    // apply when a principal is named.
    const config = await loadConfig()
    try {
      const route = principal ? reachRoutesForPrincipal(config, principal) : undefined
      const { routing, warnings } = loadApprovalRouting(config, route ? { route } : {})
      const blocks = principal !== undefined ? (routing[principal] !== undefined ? { [principal]: routing[principal] } : {}) : routing
      json(res, 200, { path: CONFIG_FILE_PATH(), routing: blocks, warnings })
    } catch (err) {
      if (err instanceof ApprovalRoutingError) json(res, 400, { error: "invalid_routing", message: err.message, issues: err.issues })
      else json(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const setMatch = path.match(/^\/approvals\/routing\/([^/]+)$/)
  if (setMatch && method === "POST") {
    return withWriteLock(() => handleRoutingWrite(req, res, setMatch[1] ?? "", engine, auth))
  }
/** The write half of `POST /approvals/routing/<target>`, under the
 *  module-level write lock. */
async function handleRoutingWrite(
  req: IncomingMessage,
  res: ServerResponse,
  encodedTarget: string,
  engine: ApprovalsEngine,
  auth: ApprovalRoutingHttpAuth,
): Promise<boolean> {
  // Operator write: the daemon's per-boot bearer token, the same gate the
  // decide routes apply. A write without it is refused 401 before the body
  // is even read, and nothing changes.
    const header = req.headers.authorization
    if (!auth.token || header !== `Bearer ${auth.token}`) {
      json(res, 401, { error: "unauthorized", message: "approvals routing writes require the daemon's bearer token." })
      return true
    }
    let target: string
    try {
      target = decodeURIComponent(encodedTarget)
    } catch {
      json(res, 400, { error: "invalid_target", message: "the target segment is not a valid encoding" })
      return true
    }
    if (target === "explain") {
      // `POST /approvals/routing/explain` is not a target: the explain
      // route above is read-only, and this spelling is a caller's typo.
      json(res, 400, { error: "invalid_target", message: `"explain" is not a target; explain is a GET under /approvals/routing/explain/` })
      return true
    }
    const body = await readJsonBody(req)
    if (!isJsonRecord(body)) {
      json(res, 400, { error: "invalid_body", message: "body must be a JSON object naming the line's fields" })
      return true
    }
    const wantsUnset = body.unset === true
    const principal = body.principal ?? "owner"
    if (typeof principal !== "string" || !PRINCIPAL_RE.test(principal)) {
      json(res, 400, { error: "invalid_principal", message: "principal must be a short block key" })
      return true
    }
    if (wantsUnset && (body.channels !== undefined || body.urgency !== undefined || body.ttlMs !== undefined || body.onUndelivered !== undefined)) {
      json(res, 400, { error: "invalid_body", message: "unset takes no line fields; it removes the whole line" })
      return true
    }
    let fields: { line: ApprovalRoutingLine } | { error: string; message: string }
    if (wantsUnset) fields = { line: {} }
    else {
      fields = parseLineFields(body as RoutingWriteInput)
      if ("error" in fields) {
        json(res, 400, fields)
        return true
      }
    }
    if (!isApprovalRoutingKey(target)) {
      json(res, 400, {
        error: "invalid_target",
        message: `"${target}" is not a target id, an action:<id>, a trailing-* prefix or "default"`,
      })
      return true
    }

    // Read, validate and write under the configuration lock, over the bytes read (a writer that read before, such as a phone connection revoke, is not
    // overwritten by an old copy). `handled` is true when a refusal was already answered.
    let previous: ApprovalRoutingLine | undefined
    let next: ApprovalRoutingLine | undefined
    let warnings: unknown
    let handled: true | undefined
    try {
      handled = await withConfigLock(CONFIG_FILE_PATH(), async (): Promise<true | undefined> => {
    let config
    let raw: string | null
    try {
      ;({ config, raw } = await loadConfigStrictWithRaw(undefined, { forWrite: true }))
    } catch (err) {
      if (err instanceof ConfigUnreadableError) {
        json(res, 409, { error: "config_unreadable", message: err.message })
        return true
      }
      throw err
    }
    // Work over the EFFECTIVE table, the same view a boot derives (legacy
    // settings converted, absent channels dropped): the previous and next
    // lines in the audit event are then what the daemon actually applies.
    // A table that is already invalid (a hand-edit that never loaded) also
    // refuses the write here, the same fail-closed way a boot would.
    let base
    try {
      const route = reachRoutesForPrincipal(config, principal)
      base = loadApprovalRouting(config, route ? { route } : {})
    } catch (err) {
      if (err instanceof ApprovalRoutingError) {
        json(res, 400, { error: "invalid_routing", message: err.message, issues: err.issues })
        return true
      }
      json(res, 400, { error: err instanceof Error ? err.message : String(err) })
      return true
    }
    previous = base.routing[principal]?.[target]
      ? { ...base.routing[principal]![target]! }
      : undefined
    const block: Record<string, ApprovalRoutingLine> = { ...(base.routing[principal] ?? {}) }
    if (wantsUnset) delete block[target]
    else block[target] = { ...(base.routing[principal]?.[target] ?? {}), ...fields.line }
    const nextConfig = setConfigKey(config, APPROVAL_ROUTING_CONFIG_KEY, { ...base.routing, [principal]: block })

    // 1. The U-4a validator over the WHOLE resulting config: a malformed
    //    line, a bad key or channels on a bypass line refuse the write
    //    here, before anything is saved or audited. A channel absent from
    //    the principal's route is a warning, and the saved line drops it.
    //    A line a legacy setting still derives re-appears on load, so an
    //    unset of a converted line only clears it once the legacy setting
    //    itself is gone.
    let loaded
    try {
      const route = reachRoutesForPrincipal(nextConfig, principal)
      loaded = loadApprovalRouting(nextConfig, route ? { route } : {})
    } catch (err) {
      if (err instanceof ApprovalRoutingError) {
        json(res, 400, { error: "invalid_routing", message: err.message, issues: err.issues })
        return true
      }
      json(res, 400, { error: err instanceof Error ? err.message : String(err) })
      return true
    }

    // 2. Persist the validated (normalized) table. Hot: the resolver reads
    //    the config on every call, so the next approval already follows it.
    await saveConfigIfUnchanged(setConfigKey(config, APPROVAL_ROUTING_CONFIG_KEY, loaded.routing), raw)
    next = loaded.routing[principal]?.[target]
    warnings = loaded.warnings
    return undefined
      })
    } catch (err) {
      if (err instanceof InvalidLinkPolicyWriteError) {
        json(res, 409, { error: "config_unreadable", message: err.message })
        return true
      }
      if (err instanceof ConfigLockError || err instanceof ConfigChangedError) {
        json(res, 503, { error: "write_failed", message: err.message })
        return true
      }
      throw err
    }
    if (handled) return true

    // 3. One audit event in the approvals governance chain: principal,
    //    target, and the previous and next line.
    try {
      await recordAuditEvent(resolveApprovalsGovernanceConfig(engine.governanceHomeDir), {
        actorKind: "operator",
        actorId: "local",
        entityType: "approval_routing",
        entityId: `${principal}.${target}`,
        action: wantsUnset ? "approval.routing_unset" : "approval.routing_set",
        payload: {
          principal,
          target,
          ...(previous !== undefined ? { previous } : {}),
          ...(next !== undefined ? { next } : {}),
          ...(wantsUnset ? { unset: true } : {}),
        },
      })
    } catch (err) {
      // The write already landed and applies; a failed audit append is
      // logged loudly, never a rollback of the operator's own change.
      console.error(`[approvals/routing] audit append failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    json(res, 200, {
      ok: true,
      principal,
      target,
      unset: wantsUnset || undefined,
      line: next ?? null,
      warnings,
    })
    return true
}

  if (path === "/approvals/routing" || setMatch || explainMatch || path.startsWith("/approvals/routing/")) {
    json(res, 405, { error: "method_not_allowed" })
    return true
  }
  return false
}
