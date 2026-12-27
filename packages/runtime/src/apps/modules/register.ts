/**
 * The two daemon tools of AIP-53 module slots: `app_modules` (read, from either side of the agreement) and
 * `app_module_call` (a host agent calls a role of a module bound to its own app).
 */

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { AppExposedTool } from "@agentproto/app"
import type { WorkflowRunner } from "../../orchestration/workflow-runner.js"
import type { SessionsRegistry } from "../../sessions/types.js"
import { exposedToolGrantsFor, resolveExposedToolsMode } from "../../tools/exposed-tools-policy.js"
import type { CallerRefusals } from "../../tools/inherit-deny.js"
import { appCallVia } from "../app-call-caller.js"
import { exposedCallRefusal } from "../exposed-call-refusal.js"
import { errorResult, textResult } from "../install/tool-result.js"
import type { AppRegistry, InstalledApp } from "../registry.js"
import { performModuleRoleCall, resolveModuleRole, type ModuleCallPorts } from "./call.js"
import { readAppModules } from "./read.js"

export interface ModuleToolsContext {
  readonly server: McpServer
  readonly appRegistry: AppRegistry
  readonly sessions: Pick<SessionsRegistry, "get">
  readonly appCallToken?: string
  readonly callerSessionId?: string
  readonly callerRefusals: () => Promise<CallerRefusals | undefined>
  readonly denyTools?: ReadonlySet<string>
  readonly workflowRunner?: WorkflowRunner
  readonly guard: ModuleCallPorts["guard"]
  /** Runs one `exposes.tools` entry of an installed app, as an exposed call (`performExposedToolCall`). */
  readonly runExposed: (module: InstalledApp, entry: AppExposedTool, args: Record<string, unknown>, signal: AbortSignal | undefined) => Promise<unknown>
}

export function registerModuleTools(ctx: ModuleToolsContext): void {
  const { server, appRegistry } = ctx

  server.tool(
    "app_modules",
    "Read the module slots of one installed app, from either side of the agreement (AIP-53). On a host, `slots` is what it declares and each `modules` list is what the host can call through it: `bound: true` with the module's validated `descriptor`, or `bound: false` with a `reason` (not-installed, version-mismatch, slot-unknown, descriptor-missing, descriptor-invalid, role-missing, role-undeclared, role-kind-mismatch, role-access-wider, role-not-offered) and a `detail` naming what failed. On a module, `slots` holds one entry per binding it declares, with the module itself. `version` is the slot's version as the host knows it, present only when that host is installed and declares the slot. A module that is not installed is not listed. Read-only: it binds, installs and repairs nothing.",
    { appId: z.string().describe("The installed app to read, a host or a module.") },
    async input => {
      const result = await readAppModules(appRegistry, input.appId)
      return result === undefined ? errorResult(`app_modules: app "${input.appId}" is not installed.`) : textResult(result)
    },
  )

  server.tool(
    "app_module_call",
    "Call one role of a module bound to the caller's own app (AIP-53 module slots). `appId` names the module, `slot` and `role` the place it fills; the host is the caller's app, proved by the call token (header `x-agentproto-app-call`) or by the workflow the call comes from, like `app_call`. Every check of the binding runs again on the call; only the entry the module named for that role is reachable, and it runs as a normal call: its own access class, its approvals, its deny and allow lists. A tool role takes `input` as the tool's arguments and returns the tool's result. A workflow role starts the module's workflow like `app_call` does (`wait`, `timeoutMs`; the run id is the one `workflow_status` and `workflow_cancel` carry). A role of a module bound to another app, an undeclared role, an unfilled role and a module whose binding no longer holds are refused, naming why.",
    {
      callerAppId: z.string().optional().describe("The installed host app making the call. Optional with a valid call token, which names the app itself."),
      appId: z.string().describe("The module app id: it must be bound to the caller's own app."),
      slot: z.string().describe("A slot id the caller's app declares."),
      role: z.string().describe("A role of that slot the module fills."),
      input: z.record(z.string(), z.unknown()).optional().describe("Tool arguments for a tool role; workflow input for a workflow role."),
      timeoutMs: z.number().int().positive().optional().describe("Workflow role only: bounded wait in milliseconds. Default 60000, capped at 300000. A bound reached first returns the run reference."),
      wait: z.boolean().optional().describe("Workflow role only. Default true. false returns `{ runId, status: \"running\" }` once the run has started."),
    },
    async (input, extra) => {
      const via = await appCallVia({ token: ctx.appCallToken, declaredApp: input.callerAppId, targetApp: input.appId, sessions: ctx.sessions, args: input, tool: "app_module_call" })
      if (!via.ok) return errorResult(via.error, via.errorCode)
      const resolved = await resolveModuleRole(appRegistry, { hostId: via.caller.appId, moduleId: input.appId, slot: input.slot, role: input.role }, "app_module_call")
      if (!resolved.ok) return errorResult(resolved.error, resolved.code)
      const ports: ModuleCallPorts = {
        ...(ctx.workflowRunner ? { runner: ctx.workflowRunner } : {}),
        guard: ctx.guard,
        callerApp: via.caller,
        log: line => console.error(line),
        callTool: async (module, entry, args) => {
          const refusals = await ctx.callerRefusals()
          const session = ctx.callerSessionId !== undefined ? ctx.sessions.get(ctx.callerSessionId) : undefined
          const caller = ctx.callerSessionId === undefined ? undefined : {
            sessionId: ctx.callerSessionId,
            optIn: session?.exposedToolOptIn,
            grants: exposedToolGrantsFor(appRegistry, session?.meta),
            ...(refusals?.denyGrants ? { denyGrants: refusals.denyGrants } : {}),
            ...(refusals?.inherited ? { inherited: refusals.inherited } : {}),
          }
          const refusal = exposedCallRefusal(module, entry, await resolveExposedToolsMode(), caller, ctx.denyTools ? { denyTools: ctx.denyTools } : undefined)
          if (refusal !== undefined) return errorResult(`app_module_call: tool "${entry.id}" of app "${module.appId}" ${refusal}`)
          return ctx.runExposed(module, entry, args, extra.signal)
        },
      }
      const outcome = await via.within(() => performModuleRoleCall(resolved, { input: input.input, wait: input.wait, timeoutMs: input.timeoutMs }, ports, "app_module_call"))
      if (!outcome.ok) return errorResult(outcome.error, outcome.code)
      if (outcome.kind === "tool") return outcome.result as ReturnType<typeof textResult>
      const { run } = outcome
      return textResult({ ok: true, ...("status" in run ? { status: run.status } : { output: run.output }), runId: run.runId, durationMs: run.durationMs })
    },
  )
}
