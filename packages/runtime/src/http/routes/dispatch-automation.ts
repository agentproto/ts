/**
 * HTTP dispatch for the cron, routine and workflow automation routes,
 * extracted from `http-server.ts` (whose size is capped by the runtime
 * freeze). Behaviour is unchanged.
 */

import { type IncomingMessage, type ServerResponse } from "node:http"
import type { RuntimeHttpServerOptions } from "../http-server-options.js"
import { handleCron } from "./cron.js"
import { handleRoutinesListing, handleRoutineDefs } from "./routines.js"
import { handleWorkflows } from "./workflows.js"

export interface DispatchAutomationRouteHelpers {
  refuseUnlessAuthorizedWrite(req: IncomingMessage, res: ServerResponse, label: string): boolean
}

export type DispatchAutomationRouteOptions = Pick<
  RuntimeHttpServerOptions,
  "routineRegistrar" | "workflowRunner" | "cronScheduler"
>

export async function dispatchAutomationRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  opts: DispatchAutomationRouteOptions,
  helpers: DispatchAutomationRouteHelpers,
): Promise<boolean> {
  // GET /routines — AIP-41 routine DEFINITIONS from the registrar.
  // Mirrors the MCP `routine_list` tool (orchestration-tools.ts).
  if (opts.routineRegistrar && path === "/routines") {
    return handleRoutinesListing(req, res, path, opts.routineRegistrar)
  }

  // Workflow routes — only registered when the gateway was built with
  // a WorkflowRunner. /workflows, /workflows/:id, /workflows/:id/cancel,
  // /workflows/:id/escalation/resolve. Mirrors the MCP `workflow_*`
  // tools (orchestration-tools.ts) — same WorkflowRunner instance.
  if (opts.workflowRunner && (path === "/workflows" || path.startsWith("/workflows/"))) {
    return handleWorkflows(req, res, path, opts.workflowRunner)
  }

  // Cron routes — only registered when the gateway was built with
  // a CronScheduler. /cron, /cron/:id, /cron/:id/run.
  if (opts.cronScheduler && path.startsWith("/cron")) {
    // Non-GET is a mutating action (create / update / delete / fire a
    // job that can spawn agents or run commands): same gate as the
    // mutating /sessions/* routes. GET stays open, like the other
    // read-only routes.
    if (helpers.refuseUnlessAuthorizedWrite(req, res, "/cron")) return true
    return handleCron(req, res, path, opts.cronScheduler)
  }

  // AIP-41 routine-def manual trigger + reconcile — deliberately NOT
  // under /routines/* (see routine-registrar.ts). /routine-defs/:id/trigger
  // and /routine-defs/reconcile.
  if (opts.routineRegistrar && path.startsWith("/routine-defs/")) {
    return handleRoutineDefs(req, res, path, opts.routineRegistrar)
  }

  return false
}
