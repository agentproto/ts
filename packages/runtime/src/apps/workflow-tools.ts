import { dirname, resolve } from "node:path"
import { loadAppBundledTools } from "@agentproto/app"
import { normalizeToolId } from "@agentproto/driver"
import type { RunLauncher } from "@agentproto/run"
import type { ToolHandle } from "@agentproto/tool"
import { driversPassEnv } from "../approvals/app-calls/launch.js"
import { scrubCallTokenError, scrubCallTokens } from "../approvals/app-calls/scrub.js"
import { APP_CALL_TOKEN_ENV, mintCallToken, revocationMark, revokedSince } from "../approvals/app-calls/tokens.js"
import type { GateCall } from "../approvals/call-gate/index.js"
import { APP_CALLER_SESSION_ENV } from "../sessions/contract.js"
import type { SessionsRegistry } from "../sessions/types.js"
import { listsRefusal } from "../tools/launcher-gate.js"
import { outsideRunLaunchers } from "../orchestration/run-launchers-context.js"
import { pageOnlyIdsAt } from "./page-only/index.js"
import { reachableNames } from "./reachable-names.js"
import { toolDenyRefusal } from "../tools/tool-deny-gate.js"
import { grantsJudgedFor, launchersNow } from "../sessions/launcher-grants.js"
import type { AppToolRegistry } from "../tools/workflow-tool-registry.js"
import { appManifestOf } from "./approval-manifest.js"
import { resolveToolBindings, withToolBindings } from "./data-bindings.js"
import { findAppRootFromFile } from "./path-helpers.js"
import type { AppRegistry } from "./registry.js"
import { executeWithSecrets, type AppSecretSource } from "./secret-resolution.js"
import { authorizeAppTool, type AppToolApprovals, type ToolApprovalPolicy } from "./tool-approval.js"

/** What the workflow's tool steps need to judge a call, and for whom. */
export interface WorkflowToolDeps {
  approvals?: AppToolApprovals
  toolApprovalPolicy?: ToolApprovalPolicy
  approvalTimeoutMs?: number
  appSecrets?: AppSecretSource
  /** The sessions that started the run: each tool step is judged for each of them. None: judged as it always was (no session). */
  launchers?: readonly RunLauncher[]
  sessions?: Pick<SessionsRegistry, "get">
  /** The run's workflow is one an installed app declares: the launchers' allow lists and profiles do not refuse its steps. */
  declared?: boolean
  /** Told of a declared workflow's step outside a launcher's allow list or profile (it still runs). */
  note?: (line: string) => void
}

/**
 * Load the AIP-14/AIP-30 tool/driver bundles (BRIEF-D) that a `kind:"tool"`
 * step's driver scripts resolve against.
 *
 * F40 (AIP-58 dogfood): `workflowMdPath`, when given (a `workflow_run_file`
 * run), takes priority — the app root is resolved by walking UP from the
 * WORKFLOW.md's own directory ({@link findAppRootFromFile}), never from the
 * `app_install` registry. Without this, a WORKFLOW.md loaded from a git
 * worktree copy of an app still ran the INSTALLED copy's tool/driver
 * scripts (looked up by workflow id, which both copies declare identically)
 * — editing the worktree's DRIVER.md had no effect on the run it was
 * supposedly testing. No ancestor `.agentproto/APP.md` found ⇒ undefined
 * (a plain WORKFLOW.md with no owning app bundle), deliberately NOT falling
 * back to an id-based registry lookup — that fallback is exactly the bug.
 *
 * `workflowMdPath` omitted (a `workflow_start` run, addressed by workflow
 * id/app id, no file of its own) ⇒ the pre-F40 behaviour: the owning
 * installed app, found by `workflowId` in the registry.
 *
 * Either way this re-reads `<dir>/.agentproto/tools|drivers/*` off disk on
 * every call — the compiled `ToolHandle`/`DriverHandle` objects (with live
 * `execute` closures) aren't persisted on the `InstalledApp` record. Returns
 * undefined when the resolved dir bundles no tools/drivers either, so
 * `mergeAppAndDaemonToolRegistry` (workflow-tool-registry.ts) can treat
 * "nothing to merge" uniformly.
 */
export async function resolveAppToolsForWorkflow(
  appRegistry: AppRegistry,
  workflowId: string,
  workflowMdPath?: string,
  approvalDeps: WorkflowToolDeps = {},
): Promise<AppToolRegistry | undefined> {
  const dir =
    workflowMdPath !== undefined
      ? findAppRootFromFile(dirname(resolve(workflowMdPath)))
      : appRegistry.listApps().find(a => a.workflows.some(w => w.id === workflowId))?.dir
  if (dir === undefined) return undefined
  const bundled = await loadAppBundledTools(dir)
  const installed = appRegistry.listApps().find(a => resolve(a.dir) === resolve(dir))
  // A tool the app reserves to its page is not a step's to run: it is left out of the tools and out of every driver.
  const reserved = await pageOnlyIdsAt(dir, installed)
  const tools = bundled.tools.filter(t => !reserved.has(t.id))
  const kept = (id: string): boolean => !reserved.has(normalizeToolId(id))
  const drivers = bundled.drivers
    .map(d => ({ ...d, implements: d.implements.filter(i => kept(i.tool)), execute: Object.fromEntries(Object.entries(d.execute).filter(([id]) => kept(id))) }))
    .filter((d, i) => d.implements.length > 0 || bundled.drivers[i]!.implements.length === 0) // a driver left with nothing to implement is dropped
  if (tools.length === 0 && drivers.length === 0) return undefined
  const toolsById: Record<string, ToolHandle> = {}
  for (const tool of tools) toolsById[tool.id] = tool
  const appId = installed?.appId ?? `workflow:${workflowId}`
  const launchers = approvalDeps.launchers ?? []
  const gatedDrivers = drivers.map(driver => ({
    ...driver,
    execute: Object.fromEntries(Object.entries(driver.execute).map(([id, execute]) => {
      const tool = toolsById[normalizeToolId(id)]
      if (!tool) return [id, execute]
      // Outside the context of the step that may have opened this run: this step is judged here, for the sessions of its own run.
      return [id, (args: Parameters<typeof execute>[0]) => outsideRunLaunchers(async () => {
        // Taken before the first await: a session that retires while the approval is awaited is not handed a token afterwards.
        const mark = revocationMark()
        const input = (args.input ?? {}) as Record<string, unknown>
        // Never more rights than the sessions behind the run: what any of them is explicitly refused stays refused here.
        const names = reachableNames(installed, tool.id, appId)
        const now = await launchersNow(launchers, approvalDeps.sessions)
        for (const l of now.launchers) {
          const refused = names.map(n => toolDenyRefusal(grantsJudgedFor(l, n, now.mode), n, l.sessionId)).find(r => r !== undefined)
          if (refused) throw new Error(`tool "${tool.id}" is refused to the session that started this run (${l.sessionId}): ${refused.reason}`)
        }
        // The recorded tool lists of each starting session, as for a daemon tool step; a session that is gone refuses the step.
        if (approvalDeps.sessions !== undefined) {
          const listed = listsRefusal({ tool: tool.id, names, launchers, sessions: approvalDeps.sessions, apps: () => appRegistry.listApps(), declared: approvalDeps.declared, note: approvalDeps.note })
          if (listed !== undefined) throw new Error(listed)
        }
        // The call is made for the latest of them (the one that is told of the run); the others are asked the same questions.
        const callFor = launchers.at(-1)
        const sessionOf = (l: RunLauncher | undefined): string | undefined => (l !== undefined && approvalDeps.sessions?.get(l.sessionId) !== undefined ? l.sessionId : undefined)
        const declaresToken = driversPassEnv(drivers, tool.id, APP_CALL_TOKEN_ENV)
        const linkSession = declaresToken && callFor?.proved === true ? sessionOf(callFor) : undefined
        let approvalId: string | undefined
        let lifted: true | undefined
        let gateCall: GateCall | undefined
        let held: string | undefined
        // Judged once for each session still there and once for the sessions that are gone (an unidentified caller); the latest launcher, who makes the call, last.
        const liveIds = [...new Set(launchers.map(sessionOf).filter((x): x is string => x !== undefined))]
        const anyGone = launchers.length === 0 || launchers.some(l => sessionOf(l) === undefined)
        const callSid = sessionOf(callFor)
        const goneLauncher = launchers.find(l => sessionOf(l) === undefined)
        const units: Array<string | undefined> = callSid !== undefined ? [...liveIds.filter(x => x !== callSid), ...(anyGone ? [undefined] : []), callSid] : [...liveIds, ...(anyGone ? [undefined] : [])]
        for (const [i, sid] of units.entries()) {
          const last = i === units.length - 1
          await authorizeAppTool(tool, appId, input, {
            approvals: approvalDeps.approvals,
            policy: approvalDeps.toolApprovalPolicy,
            callerSessionId: sid,
            ...(sid === undefined && goneLauncher !== undefined ? { unidentified: goneLauncher.sessionId } : {}),
            signal: args.signal,
            timeoutMs: approvalDeps.approvalTimeoutMs,
            ...(last ? { onApproved: (aid: string, exception?: true) => { approvalId = aid; lifted = exception }, onGateCall: (c: GateCall) => { gateCall = c } } : {}),
            ...(last && linkSession !== undefined ? { linkSession, onHeld: (hid: string) => { held = hid } } : {}),
          })
        }
        let started = false
        try {
          if (args.signal.aborted) throw new Error("workflow cancelled; tool was not executed")
          // What each session is refused now, a gone one's copy included: the token keeps it. Read before the last look at the sessions below.
          const behindNow = declaresToken ? (await launchersNow(launchers, approvalDeps.sessions)).launchers : []
          const granted = installed && await resolveToolBindings(installed, tool.id)
          // A call token goes only to a tool whose driver asks for it by name, and only for a run a session started; it dies with the call.
          const sid = sessionOf(callFor)
          // No token for a launcher that is gone or that retired while the approval was awaited: a token without a live session would read as the operator's.
          const call = launchers.length > 0 && declaresToken && callFor !== undefined && sid !== undefined && !revokedSince(callFor.sessionId, mark)
            ? mintCallToken({ appId, toolId: tool.id, sessionProved: callFor?.proved === true, timeoutMs: tool.timeoutMs, ...(sid !== undefined ? { sessionId: sid } : {}), ...(gateCall ? { gateCall } : {}), ...(approvalId ? { approvalId } : {}), ...(lifted ? { approvalException: true as const } : {}), ...(held ? { reservedApprovalId: held } : {}), ...(appManifestOf(installed) ? { declared: appManifestOf(installed)! } : {}), launchers: behindNow })
            : undefined
          if (call === undefined && held !== undefined) throw new Error("the session ended; tool was not executed")
          const hostEnv = {
            ...(args.driverCtx?.hostEnv ?? {}),
            ...(sid !== undefined ? { [APP_CALLER_SESSION_ENV]: sid } : {}),
            ...(approvalId ? { AGENTPROTO_APP_APPROVAL_ID: approvalId } : {}),
            ...(call ? { [APP_CALL_TOKEN_ENV]: call.token } : {}),
          }
          const withEnv = launchers.length > 0 ? { ...args, driverCtx: { ...args.driverCtx, hostEnv } } : args
          started = true
          try {
            const out = await executeWithSecrets(execute, withToolBindings(withEnv, granted), { source: approvalDeps.appSecrets, appId, appDir: dir, toolId: tool.id, requested: driver.auth?.state?.env ?? [] })
            return call ? scrubCallTokens(out) : out
          } catch (err) {
            throw call ? scrubCallTokenError(err) : err
          } finally {
            call?.end()
          }
        } catch (err) {
          if (!started && held !== undefined && linkSession !== undefined) approvalDeps.approvals?.releaseReserved?.(held, linkSession)
          throw err
        }
      })]
    })),
  }))
  return { tools: toolsById, candidates: gatedDrivers }
}
