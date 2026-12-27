/**
 * `POST /apps/:hostApp/tool-call` with `{ moduleRole: { slot, role, module? }, args }`: the bridge's `callModuleRole(slot,
 * role, args)` (AIP-53, "Calling a module through a role"). The route's app is the host, the page's own app; the module is
 * the one bound module of the slot, or the one `module` names when several are bound.
 *
 * The host decides, on each call: the binding is evaluated again, only the entry the module named for the role is reached,
 * and it then takes the path a call across apps takes. It is not `ui.crossApp`: no tool id, no workflow id and no
 * undeclared role is ever reachable here. A `write` entry needs the module to have opened it to a page (`ui.tools`); an
 * `approve` entry never fills a role. A link or device token never calls a role, and an owner opening from a messaging
 * client reaches nothing here (its route refuses every tool call but the reads it opens, and a role is no tool of the host).
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { markRefusedByRule } from "../../apps/cross-app-count.js"
import { textResult } from "../../apps/install/tool-result.js"
import { performModuleRoleCall, resolveModuleRole, type ModuleCallErrorCode } from "../../apps/modules/call.js"
import type { AppRegistry } from "../../apps/registry.js"
import { appRunProblem, performAppToolCall, type AppToolCallDeps } from "../../apps/tools.js"
import type { WorkflowRunner } from "../../orchestration/workflow-runner.js"
import { resolveExposedToolsMode } from "../../tools/exposed-tools-policy.js"
import { APP_OPERATOR_HEADER } from "../../apps/app-operator.js"
import { fingerprintOf, MAX_REQUEST_ID_LENGTH, parseRequestId, toolCallDedupe } from "../tool-call-dedupe/store.js"
import type { CrossAppCall } from "./cross-app-call.js"

export interface ModuleRoleCallContext {
  readonly hostId: string
  readonly body: { moduleRole?: unknown; args?: unknown; requestId?: unknown }
  readonly appRegistry: AppRegistry
  readonly deps: AppToolCallDeps
  readonly workflowRunner?: WorkflowRunner | undefined
  readonly linkClaims?: Readonly<Record<string, string>> | undefined
  readonly anonymousOperator?: "read" | "refuse" | undefined
  readonly deviceCall?: boolean | undefined
  readonly crossCall?: CrossAppCall | undefined
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

export async function handleModuleRoleCall(req: IncomingMessage, res: ServerResponse, ctx: ModuleRoleCallContext): Promise<void> {
  const { hostId, appRegistry, deps } = ctx
  const refuse = (code: string, message: string, status = 403): void => {
    markRefusedByRule(res)
    json(res, status, { error: "module_role_refused", code, message: `module role call refused: ${message}` })
  }
  const named = ctx.body.moduleRole
  if (!isRecord(named) || typeof named.slot !== "string" || named.slot === "" || typeof named.role !== "string" || named.role === "" || (named.module !== undefined && typeof named.module !== "string")) {
    return json(res, 400, { error: "bad_request", message: 'a role call is `{ "moduleRole": { "slot": string, "role": string, "module"?: string }, "args"?: object }`.' })
  }
  const requestId = parseRequestId(ctx.body.requestId)
  if (requestId === null) {
    return json(res, 400, { error: "bad_request", message: `"requestId" must be a string of 1 to ${MAX_REQUEST_ID_LENGTH} characters from A-Z a-z 0-9 _ . : -.` })
  }
  // A role is not `?crossApp=`: the route's app is the host, and the page does not name another app's tool.
  if (ctx.crossCall !== undefined) return refuse("cross_app", "a role call is made from the host's own route, without `?crossApp=`.")
  // Rule 9: a link token or a device token never calls a role, whatever the slot, the role and the module.
  if (ctx.linkClaims !== undefined || ctx.deviceCall === true) return refuse("link_or_device_token", "a link-session or device token opens only its own app; it cannot call a role.")
  if (ctx.anonymousOperator !== undefined) return refuse("operator", "a role call needs the page of the host, not an operator session.")
  const input = isRecord(ctx.body.args) ? ctx.body.args : {}
  const slot = named.slot
  const role = named.role
  const moduleId = typeof named.module === "string" ? named.module : undefined

  const execute = async (signal: AbortSignal): Promise<{ status: number; body: unknown }> => {
    const resolved = await resolveModuleRole(appRegistry, { hostId, ...(moduleId !== undefined ? { moduleId } : {}), slot, role }, "callModuleRole")
    if (!resolved.ok) return roleRefusal(resolved.code, resolved.error)
    // Rule 6: a `write` entry is reachable from a page only when the module opened it to a page.
    if (resolved.fill.kind === "tool" && resolved.fill.entry.access === "write" && !(resolved.module.ui?.tools ?? []).includes(resolved.fill.entry.id)) {
      return roleRefusal("write-not-opened-to-page", `role "${role}" is filled by a write tool that "${resolved.module.appId}" has not listed in its ui.tools, so no page can reach it.`)
    }
    const exposedToolsMode = await resolveExposedToolsMode()
    const outcome = await performModuleRoleCall(resolved, { input }, {
      ...(ctx.workflowRunner ? { runner: ctx.workflowRunner } : {}),
      guard: module => appRunProblem(appRegistry, module),
      callerApp: { appId: hostId, proved: false },
      log: line => console.error(line),
      callTool: (module, entry, args) =>
        performAppToolCall(appRegistry, { appId: module.appId, tool: entry.id, args }, { ...deps, signal, exposedToolsMode }, undefined),
    }, "callModuleRole")
    if (!outcome.ok) return roleRefusal(outcome.code, outcome.error)
    if (outcome.kind === "tool") return { status: 200, body: outcome.result }
    const { run } = outcome
    return { status: 200, body: textResult({ ok: true, ...("status" in run ? { status: run.status } : { output: run.output }), runId: run.runId, durationMs: run.durationMs }) }
  }

  const clientGone = new AbortController()
  const onClose = (): void => { if (!res.writableEnded) clientGone.abort() }
  res.once("close", onClose)
  if (res.destroyed) clientGone.abort()
  try {
    if (requestId !== undefined) {
      const scope = JSON.stringify([hostId, "module-role", deps.caller?.sessionId ?? null, req.headers.authorization ?? null, req.headers.cookie ?? null, req.headers[APP_OPERATOR_HEADER] ?? null, req.url ?? null])
      const outcome = await toolCallDedupe().run(scope, requestId, fingerprintOf(`role:${slot}/${role}`, { moduleId: moduleId ?? null, input }, null), clientGone.signal, async signal => { const out = await execute(signal); return { status: out.status, body: JSON.stringify(out.body) } })
      if (clientGone.signal.aborted) return
      if (outcome.kind === "conflict") return json(res, 409, { error: "request_id_reused", message: "this requestId was already used for a different call; nothing was run." })
      res.writeHead(outcome.reply.status, { "content-type": "application/json" })
      res.end(outcome.reply.body)
      return
    }
    const result = await execute(clientGone.signal)
    if (clientGone.signal.aborted) return
    res.writeHead(result.status, { "content-type": "application/json" })
    res.end(JSON.stringify(result.body))
  } finally {
    res.removeListener("close", onClose)
  }
}

/** A refused role call is a 403 naming why, not a tool error: the host's rule said no before any tool ran. */
const roleRefusal = (code: ModuleCallErrorCode, message: string): { status: number; body: unknown } => {
  const body = { error: "module_role_refused", code, message: `module role call refused: ${message}` }
  return { status: 403, body }
}
