import { loadAppBundledTools } from "@agentproto/app"
import { AccessWithdrawnError, recheckBeforeRunning, type RecheckBeforeRun } from "./call-seams.js"
import type { InheritedNow } from "../tools/inherit-deny.js"
import type { Grant } from "@agentproto/policy"
import { runTool } from "@agentproto/driver"
import { ToolError, validateInput } from "@agentproto/tool"
import { APP_CALLER_SESSION_ENV, APP_DATA_DIR_ENV } from "../sessions/contract.js"
import { appManifestOf } from "./approval-manifest.js"
import { driversPassEnv, sessionProvedForLaunch } from "../approvals/app-calls/launch.js"
import { scrubCallTokenError, scrubCallTokens } from "../approvals/app-calls/scrub.js"
import { currentRunLaunchers } from "../orchestration/run-launchers-context.js"
import { currentDetachContext, DETACHABLE_CALL_TIMEOUT_MS } from "../tool-jobs/detach-context.js"
import { APP_CALL_TOKEN_ENV, mintCallToken, revocationMark, revokedSince } from "../approvals/app-calls/tokens.js"
import { CallGateRefusal, type GateCall } from "../approvals/call-gate/index.js"
import { APP_DATA_BINDINGS_ENV, resolveToolBindings } from "./data-bindings.js"
import type { InstalledApp } from "./registry.js"
import { driverRequestedSecrets, mergeDeclaredSecrets, type AppSecretSource } from "./secret-resolution.js"
import { reachableNames } from "./reachable-names.js"
import { ApprovalRefusal, authorizeAppTool, type AppToolApprovals, type OwnerAppApproval, type ToolApprovalPolicy } from "./tool-approval.js"

/**
 * Run one of the app's OWN bundled TOOL.md contracts through its DRIVER.md
 * implementations (AIP-30 `runTool`). `found: false` when the app bundles no
 * such tool. Re-read from disk per call: the compiled handles are not
 * persisted on the InstalledApp record. The registered data dir and the
 * calling session reach the driver (only if it declares the name in
 * sandbox.env.pass): docs/design/app-bundled-tool-data-dir.md.
 */
export async function runBundledAppTool(
  appDir: string,
  toolId: string,
  args: Record<string, unknown>,
  appDataDir?: string,
  secrets?: Record<string, string>,
  callerSessionId?: string,
  approvalContext?: { ownerApproval?: OwnerAppApproval; unidentified?: string; callerDenyGrants?: readonly Grant[]; callerInherited?: InheritedNow; appId: string; hostProblem?: string | undefined; approvals?: AppToolApprovals; policy?: ToolApprovalPolicy; signal?: AbortSignal; timeoutMs?: number; appSecrets?: AppSecretSource; installed?: InstalledApp; recheckBeforeRun?: RecheckBeforeRun; recheckEveryRun?: true; /** A person already said yes to this call before it got here (a cross-app `approve`). */ yesGiven?: boolean },
): Promise<{ found: false } | { found: true; output: unknown }> {
  // Taken before the first await: a session that retires while the manifest loads or the approval is awaited
  // must not be handed a token afterwards.
  const mark = revocationMark()
  const bundled = await loadAppBundledTools(appDir)
  const bundledTool = bundled.tools.find(t => t.id === toolId)
  if (!bundledTool) return { found: false }
  if (approvalContext?.hostProblem !== undefined) throw new Error(approvalContext.hostProblem)
  let approvalId: string | undefined
  let lifted: true | undefined
  let gateCall: GateCall | undefined
  let held: string | undefined
  let yes = approvalContext?.yesGiven === true
  // The app's own yes may be held for this call only when the app can consume it: its driver takes the token and the session is proved.
  const declaresToken = driversPassEnv(bundled.drivers, toolId, APP_CALL_TOKEN_ENV)
  const linkSession = declaresToken && callerSessionId !== undefined && sessionProvedForLaunch(callerSessionId) ? callerSessionId : undefined
  // A refusal or a stop of the authorization (no yes, no engine, a rule, a timeout) carries a code, so no caller has to read the text; any other error does not.
  try {
  await authorizeAppTool(bundledTool, approvalContext?.appId ?? "", args, {
    reachable: reachableNames(approvalContext?.installed, bundledTool.id, approvalContext?.appId ?? ""),
    approvals: approvalContext?.approvals, policy: approvalContext?.policy, callerSessionId, ...(approvalContext?.callerDenyGrants ? { callerDenyGrants: approvalContext.callerDenyGrants } : {}), ...(approvalContext?.callerInherited ? { callerInherited: approvalContext.callerInherited } : {}),
    ...(approvalContext?.ownerApproval ? { ownerApproval: approvalContext.ownerApproval } : {}),
    signal: approvalContext?.signal, timeoutMs: approvalContext?.timeoutMs,
    ...(approvalContext?.unidentified !== undefined ? { unidentified: approvalContext.unidentified } : {}),
    onApproved: (id, exception) => { approvalId = id; lifted = exception },
    onYes: () => { yes = true },
    onGateCall: c => { gateCall = c },
    ...(linkSession !== undefined ? { linkSession, onHeld: (id: string) => { held = id } } : {}),
  })
  } catch (err) {
    throw err instanceof ApprovalRefusal || err instanceof CallGateRefusal ? Object.assign(err, { errorCode: err instanceof ApprovalRefusal && err.pending ? "approval_pending" : err instanceof ApprovalRefusal && err.timedOut ? "approval_timed_out" : "approval_required" }) : err
  }
  // Held for this call and given back if the tool never starts; once it starts, the yes is the call's (or lost).
  let started = false
  try {
    const mergedSecrets = await mergeDeclaredSecrets({ source: approvalContext?.appSecrets, appId: approvalContext?.appId, appDir, toolId, requested: driverRequestedSecrets(bundled.drivers, toolId), supplied: secrets })
    const bindings = approvalContext?.installed && await resolveToolBindings(approvalContext.installed, toolId)
    // The ceiling this call really runs under, decided before anything is minted: a call
    // that may detach becomes a tool job (`withToolDetach`) whose work goes on after the
    // caller stops waiting, so the contract's own ceiling — meant for a call somebody is
    // waiting on — must not cut it. Same raise the imported-tool proxy applies to a
    // detachable call. The call token takes it too, or it would expire (and refuse the
    // tool's own app calls) while the tool is still working.
    const timeoutMs = currentDetachContext() !== undefined
      ? Math.max(bundledTool.timeoutMs ?? 0, DETACHABLE_CALL_TIMEOUT_MS)
      : undefined
    // A call token goes only to a tool whose driver asks for it by name; it dies with the call, however the call ends.
    const declared = appManifestOf(approvalContext?.installed)
    const call = driversPassEnv(bundled.drivers, toolId, APP_CALL_TOKEN_ENV) && !(callerSessionId !== undefined && revokedSince(callerSessionId, mark))
      ? mintCallToken({ appId: approvalContext?.appId ?? "", toolId, sessionProved: sessionProvedForLaunch(callerSessionId), timeoutMs: timeoutMs ?? bundledTool.timeoutMs, ...(callerSessionId !== undefined ? { sessionId: callerSessionId } : {}), ...(gateCall ? { gateCall } : {}), ...(approvalId ? { approvalId } : {}), ...(lifted ? { approvalException: true as const } : {}), ...(held ? { reservedApprovalId: held } : {}), ...(declared ? { declared } : {}), launchers: currentRunLaunchers()?.map(({ gone: _gone, ...l }) => l) })
      : undefined
    // Retired while the manifest or the approval was awaited: no token, so nothing could consume what was held.
    if (call === undefined && held !== undefined) throw new Error("the session ended; tool was not executed")
    try {
      const hostEnv: Record<string, string> = {
        ...(bindings ? { [APP_DATA_BINDINGS_ENV]: JSON.stringify(bindings) } : {}),
        ...(appDataDir !== undefined ? { [APP_DATA_DIR_ENV]: appDataDir } : {}),
        ...(callerSessionId !== undefined ? { [APP_CALLER_SESSION_ENV]: callerSessionId } : {}),
        ...(approvalId ? { AGENTPROTO_APP_APPROVAL_ID: approvalId } : {}),
        ...(call ? { [APP_CALL_TOKEN_ENV]: call.token } : {}),
      }
      // Nothing is awaited between this and the run.
      if (yes || approvalContext?.recheckEveryRun) await recheckBeforeRunning(approvalContext?.recheckBeforeRun, approvalContext?.signal)
      if (approvalContext?.signal?.aborted) throw new Error("approval cancelled; tool was not executed")
      // An input the tool's own schema refuses never reaches a driver: the hold is given back, the same error is raised.
      const inputCheck = validateInput(bundledTool, args)
      if (!inputCheck.ok) throw new ToolError(inputCheck.error)
      started = true
      const output = await runTool({
        tool: bundledTool,
        candidates: bundled.drivers,
        input: args,
        ...(approvalContext?.signal ? { signal: approvalContext.signal } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(mergedSecrets !== undefined ? { secrets: mergedSecrets } : {}),
        ...(bindings ? { appDataBindings: bindings } : {}),
        ...(Object.keys(hostEnv).length > 0 ? { hostEnv } : {}),
      })
      return { found: true, output: call ? scrubCallTokens(output) : output }
    } catch (err) {
      throw call ? scrubCallTokenError(err) : err
    } finally {
      call?.end()
    }
  } catch (err) {
    // A held yes the re-check refused stays held: it is spent, like one already consumed.
    if (!started && !(err instanceof AccessWithdrawnError) && held !== undefined && linkSession !== undefined) approvalContext?.approvals?.releaseReserved?.(held, linkSession)
    throw err
  }
}
