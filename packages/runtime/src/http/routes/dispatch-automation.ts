/**
 * HTTP dispatch for the cron, routine and workflow automation routes,
 * extracted from `http-server.ts` (whose size is capped by the runtime
 * freeze). Behaviour is unchanged.
 */

import { type IncomingMessage, type ServerResponse } from "node:http"
import type { RuntimeHttpServerOptions } from "../http-server-options.js"
import { handleCron } from "./cron.js"
import { handleRoutinesListing, handleRoutineDefs } from "./routines.js"
import { handleWorkflowDefinitions } from "./workflow-definitions.js"
import { handleWorkflows } from "./workflows.js"
import { handleCapabilitiesCatalog } from "./capabilities-catalog.js"
import type { WorkflowSourcesDeps } from "../../workflows/sources.js"
import type { CatalogDeps } from "../../catalog/types.js"

export interface DispatchAutomationRouteHelpers {
  refuseUnlessAuthorizedWrite(req: IncomingMessage, res: ServerResponse, label: string): boolean
}

export type DispatchAutomationRouteOptions = Pick<
  RuntimeHttpServerOptions,
  | "routineRegistrar"
  | "workflowRunner"
  | "cronScheduler"
  | "appRegistry"
  | "workflowDefinitionSources"
  | "sessions"
  | "mcpProxy"
  | "listAgentAdapters"
  | "mcpObservations"
  | "remote"
  | "listRegisteredToolIds"
> & { meta?: RuntimeHttpServerOptions["meta"] }

export async function dispatchAutomationRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  opts: DispatchAutomationRouteOptions,
  helpers: DispatchAutomationRouteHelpers,
): Promise<boolean> {
  // Capability catalogue — GET /capabilities/catalog, the HTTP twin of the
  // MCP `capabilities_catalog` tool (one shared builder).
  if (path === "/capabilities/catalog") {
    const catalogDeps: CatalogDeps = {
      ...(opts.sessions ? { registry: opts.sessions } : {}),
      ...(opts.mcpProxy ? { mcpProxy: opts.mcpProxy } : {}),
      ...(opts.listAgentAdapters ? { listAgentAdapters: opts.listAgentAdapters } : {}),
      ...(opts.mcpObservations ? { mcpObservations: opts.mcpObservations } : {}),
      ...(opts.remote ? { remote: opts.remote } : {}),
      ...(opts.listRegisteredToolIds ? { listRegisteredToolIds: opts.listRegisteredToolIds } : {}),
      ...(opts.appRegistry ? { appRegistry: opts.appRegistry } : {}),
      ...(opts.workflowDefinitionSources ? { workflowDefinitionSources: opts.workflowDefinitionSources } : {}),
      ...(opts.routineRegistrar ? { routineRegistrar: opts.routineRegistrar } : {}),
      ...(opts.cronScheduler ? { cronScheduler: opts.cronScheduler } : {}),
      ...(opts.workflowRunner ? { workflowRunner: opts.workflowRunner } : {}),
      ...(opts.meta?.workspace ? { workspace: opts.meta.workspace } : {}),
      ...(opts.meta?.version ? { version: opts.meta.version } : {}),
    }
    return handleCapabilitiesCatalog(req, res, path, catalogDeps)
  }

  // Workflow definition reads — GET /workflow-definitions[/:ref], the HTTP
  // twins of `workflow_definition_list` / `workflow_definition_get`.
  if (path === "/workflow-definitions" || path.startsWith("/workflow-definitions/")) {
    const sources: WorkflowSourcesDeps = {
      apps: () => opts.appRegistry?.listApps() ?? [],
      ...opts.workflowDefinitionSources,
    }
    return handleWorkflowDefinitions(req, res, path, sources)
  }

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
