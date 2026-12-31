import { READ_ONLY_NATIVE_TOOLS } from "../../permissions/default-action-declarations.js"
import { decideCrossAppCall } from "../cross-app/decide.js"
import { appUiToolAllowlist } from "../page-only/index.js"
import type { AppRegistry } from "../registry.js"
import { declaringAppOfWorkflowFile } from "../workflow-file-owner.js"
import { OWNER_PAGE_HOST_TOOLS, OWNER_PAGE_SESSION_ARGS, ownerPageClosedTool, type OwnerRefusalWhere } from "./closed-set.js"
import { cardSaysRead, unwrapOwnerTool, type OwnerAppFacts } from "./decide.js"
import { OWN_APP_READS, ownAppProblem } from "./own-app.js"
import { redactOwnerResult } from "./redact.js"

export type OwnerPageDecision =
  | { open: true; tool: string; args: Record<string, unknown>; runner: "app" | "host" | "imported"; read: boolean; approveCrossApp: boolean }
  | { open: false; reason: string; tool: string; read: boolean; where?: OwnerRefusalWhere }

/** For the audit only. Never log the arguments, even when an envelope is invalid. */
export function ownerInnerName(tool: string, args: Record<string, unknown>): string {
  for (let depth = 0; tool === "app_tool_call" && depth < 3; depth++) {
    if (typeof args.tool !== "string") break
    tool = args.tool
    const inner = args.args
    if (inner === null || typeof inner !== "object" || Array.isArray(inner)) break
    args = inner as Record<string, unknown>
  }
  const name = importedName(tool, args) ?? tool
  return /^[\w./:@-]{1,200}$/.test(name) ? redactOwnerResult(name) : "invalid_tool_name"
}

function importedName(tool: string, args: Record<string, unknown>): string | undefined {
  return tool === "mcp_imported_call" && typeof args.alias === "string" && typeof args.toolName === "string"
    ? `imported:${args.alias}/${args.toolName}` : undefined
}

/** A page names a gateway, never an address of its own. The value may arrive as JSON text. */
function pageRouteOk(value: unknown): boolean {
  let route = value
  if (typeof route === "string") { try { route = JSON.parse(route) } catch { return false } }
  if (route === undefined) return true
  return route !== null && typeof route === "object" && !Array.isArray(route) &&
    Object.keys(route).every(key => key === "gateway") && typeof (route as { gateway?: unknown }).gateway === "string"
}

/** What a page may say when it starts a session, for the arguments that also take a configuration: the plain choice, never its settings. */
function pageStartOk(args: Record<string, unknown>): boolean {
  const { origin, worktree, sandbox, orchestrator } = args
  const slug = (value: unknown): boolean => value === undefined || (typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value))
  const base = worktree !== null && typeof worktree === "object" && !Array.isArray(worktree) ? worktree : undefined
  return slug(origin) && slug(sandbox) && (orchestrator === undefined || typeof orchestrator === "boolean") &&
    (worktree === undefined || typeof worktree === "boolean" ||
      (base !== undefined && Object.keys(base).every(key => key === "base") && typeof Reflect.get(base, "base") === "string"))
}

const nativeReads: ReadonlySet<string> = new Set(READ_ONLY_NATIVE_TOOLS)
// The in-process dispatcher forwards the object directly to the registration's
// handler. Keep runner-only fields such as callerApp out of a page request.
const workflowFileArgs = new Set(["path", "input", "appId", "cwd", "workspaceSlug", "cacheKey", "concurrencyGroup", "concurrencyLimit"])

export function decideOwnerPageTool(input: {
  registry: AppRegistry; originId: string; facts: OwnerAppFacts; cross: boolean; tool: string; args: Record<string, unknown>;
  fromButton: boolean; canKeepApproval: boolean;
}): OwnerPageDecision {
  const { facts, registry, originId, cross } = input
  const innerName = ownerInnerName(input.tool, input.args)
  const unwrapped = unwrapOwnerTool(facts, input.tool, input.args, 1)
  if ("open" in unwrapped) return { open: false, tool: innerName, reason: unwrapped.reason, read: false }
  const { tool, args } = unwrapped
  const card = facts.cards.get(tool)
  const runner = tool.startsWith("imported:") || (tool === "mcp_imported_call" && card === undefined) ? "imported" : card ? "app" : "host"
  const read = facts.cardsReadable && (runner === "app"
    ? cardSaysRead(card!) && (facts.exposes.get(tool) === undefined || facts.exposes.get(tool) === "read")
    : runner === "host" && nativeReads.has(tool))
  const refuse = (reason: string, where?: OwnerRefusalWhere): OwnerPageDecision => ({ open: false, reason, tool: innerName, read, ...(where ? { where } : {}) })
  const closed = ownerPageClosedTool(tool)
  if (closed) return refuse("closed_set", closed.where)
  const imported = importedName(tool, args)
  if (facts.remoteClose.includes(tool) || (imported !== undefined && facts.remoteClose.includes(imported))) return refuse("closed_by_app")
  if (!facts.cardsReadable) return refuse("no_card")
  if (!cross && !appUiToolAllowlist(facts.uiTools, registry.getApp(facts.appId), true).includes(tool)) return refuse("not_in_ui_tools")
  if (!read && !input.fromButton) return refuse("button_required", "reopen")

  let approveCrossApp = false
  if (cross) {
    const shared = decideCrossAppCall(registry, originId, facts.appId, tool, input.canKeepApproval)
    if (!shared.ok) return refuse(`cross_app_${shared.code}`)
    if (runner === "host" || tool === "mcp_imported_call") return refuse("cross_app_runner")
    approveCrossApp = shared.access === "approve"
    if (approveCrossApp && runner === "imported") return refuse("imported_guard_needs_approval")
  }
  if (runner === "host") {
    if (!OWNER_PAGE_HOST_TOOLS.has(tool)) return refuse("unclassified_host_tool")
    const problem = ownAppProblem(tool, args, facts.appId)
    if (problem !== undefined) return refuse(problem)
    const sessionArgs = OWNER_PAGE_SESSION_ARGS.get(tool)
    if (sessionArgs !== undefined) {
      if (!input.fromButton) return refuse("button_required", "reopen")
      if (Object.keys(args).some(key => !sessionArgs.has(key))) return refuse("session_args")
      const access = args.access
      if (access !== undefined && (access === null || typeof access !== "object" || Array.isArray(access) ||
          Object.keys(access).some(key => key !== "profileRef") ||
          typeof (access as { profileRef?: unknown }).profileRef !== "string")) return refuse("session_args")
      if (!pageRouteOk(args.route)) return refuse("session_args")
      if (tool === "agent_start" && !pageStartOk(args)) return refuse("session_args")
    } else if (args.asSessionId !== undefined || args.callerSessionId !== undefined || args.supervisorSessionId !== undefined || args.parentSessionId !== undefined ||
        (args.sessionId !== undefined && OWN_APP_READS[tool]?.field !== "sessionId") || args.idOrName !== undefined ||
        (args.slug !== undefined && /^(?:agent|session|transcript)_/.test(tool))) return refuse("session_named")
    // A saved preset is applied by a later `agent_start`: the same rule holds for the route a page saves in one.
    if (tool === "user_preset_save") {
      const config = args.config
      const addressed = (value: unknown): boolean => value !== null && typeof value === "object" && !Array.isArray(value) && ("base_url" in value || "baseUrl" in value)
      if (addressed(args.options) || addressed((config as { options?: unknown } | undefined)?.options)) return refuse("session_args")
      if (!pageRouteOk(args.route) || (config !== undefined && (config === null || typeof config !== "object" || Array.isArray(config) || !pageRouteOk((config as { route?: unknown }).route)))) return refuse("session_args")
    }
    if ((tool === "mcp_imported_list" || tool === "mcp_discovered_list") && (args.full === true || args.compact === false)) {
      return refuse("connection_details")
    }
    if (tool === "file_read" && args.encoding === "base64") return refuse("encoded_file")
    if (tool === "workflow_run_file") {
      if (typeof args.path !== "string" || declaringAppOfWorkflowFile(registry, args.path) !== facts.appId ||
          (args.appId !== undefined && args.appId !== facts.appId) || Object.keys(args).some(key => !workflowFileArgs.has(key))) return refuse("not_own_workflow")
    }
    if (tool === "workflow_cancel" || tool === "workflow_retry") {
      const problem = ownAppProblem("workflow_status", args, facts.appId)
      if (problem !== undefined) return refuse(problem)
    }
    if (tool === "app_run" && args.appId !== facts.appId) return refuse("not_own_app")
    if (tool === "app_stop") {
      const problem = ownAppProblem("app_status", args, facts.appId)
      if (problem !== undefined) return refuse(problem)
    }
  }
  return { open: true, tool, args, runner, read, approveCrossApp }
}
