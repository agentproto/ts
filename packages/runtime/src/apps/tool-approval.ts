/**
 * Approval gate for an app-bundled tool.
 *
 * A `policy:<name>` tool consults the supplied approval policy; a caller that
 * passes none still refuses the call (fail closed). The daemon supplies
 * `defaultToolApprovalPolicy` at every approval site: it answers `approve`,
 * so a `policy:<name>` tool that nothing pins asks for a human approval and
 * never runs without one (before the default was supplied, the same call was
 * refused outright). A `tools.modes` pin on the tool, its action or the
 * policy itself overrides the policy's answer.
 */
import type { ToolHandle } from "@agentproto/tool"
import type { ApprovalOrigin, ApprovalRequester, ApprovalStatus } from "../approvals/types.js"
import type { ApprovalHostFacts } from "../approvals/classification.js"
import { requestHumanApproval } from "../approvals/human-approval.js"
import { principalOfOrigin } from "../approvals/origin.js"
import { installedActionGate, type ActionGate } from "../permissions/action-gate.js"
import { payloadSha256 } from "../approvals/canonical.js"
import { appTarget } from "../permissions/target-id.js"
import { appToolModeTarget, authorizeToolMode, declaredToolAction, toolModeForApprovalClass, type ToolModeResolver } from "../tool-mode/index.js"

export type ToolPolicyDecision = "allow" | "deny" | "approve"
export type ToolApprovalPolicy = (policy: string, tool: ToolHandle, args: Record<string, unknown>, appId: string) => Promise<ToolPolicyDecision> | ToolPolicyDecision

/**
 * The daemon's default policy: it ships no policy engine yet, so every
 * `policy:<name>` reference answers `approve` — the call routes through the
 * approval engine, where a human decides. A `tools.modes` line on the tool,
 * its action or the policy itself (`policy:<name>` target) overrides this
 * answer: `approve` asks through the approval engine anyway, `bypass` runs
 * without a verdict (an explicit deny verdict from the action gate still
 * applies), `auto` runs without a prompt.
 */
export const defaultToolApprovalPolicy: ToolApprovalPolicy = () => "approve"
type GateRecord = { id: string; status: ApprovalStatus }
export interface AppToolApprovals {
  request(input: { kind: string; target?: string; title: string; appId: string; facts?: ApprovalHostFacts; preview: unknown; payload: unknown; expiresAt: string }, requester: ApprovalRequester): GateRecord
  wait(id: string, timeoutMs: number): Promise<GateRecord | undefined>
  consume(id: string, requester: ApprovalRequester, payload: unknown): unknown
}

const SENSITIVE = /secret|token|passw|authorization|api[-_]?key|credential|cookie|private[-_]?key|signature|bearer/i
function preview(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value
  if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}...` : value
  if (value === undefined) return null
  if (typeof value !== "object") return String(value)
  if (depth >= 6) return "[nested]"
  if (Array.isArray(value)) return value.slice(0, 50).map(v => preview(v, depth + 1))
  return Object.fromEntries(Object.entries(value).slice(0, 50).map(([k, v]) => [k, SENSITIVE.test(k) ? "[redacted]" : preview(v, depth + 1)]))
}

/**
 * Register the action a bundled tool declares (its TOOL.md metadata) in the
 * action gate's registry, so the call is classified and a user setting can
 * target the action id. The effect class comes from the tool's own `mutates`:
 * a tool that lists none has none. Idempotent; a no-op without an installed gate.
 */
export function declareAppToolActions(appId: string, tools: readonly ToolHandle[]): void {
  const gate = installedActionGate()
  if (!gate) return
  for (const tool of tools) {
    const action = declaredToolAction(tool.metadata)
    if (action === undefined) continue
    gate.registry.declare({
      tool: appToolModeTarget(appId, tool.id),
      action,
      effect: tool.mutates.length > 0 ? "effect" : "none",
    })
  }
}

/** Never execute without the declared policy and a human decision when required. */
export async function authorizeAppTool(
  tool: ToolHandle,
  appId: string,
  args: Record<string, unknown>,
  opts: { approvals?: AppToolApprovals; policy?: ToolApprovalPolicy; callerSessionId?: string; origin?: ApprovalOrigin; signal?: AbortSignal; timeoutMs?: number; onApproved?: (id: string) => void; actionGate?: ActionGate; mode?: ToolModeResolver; log?: (line: string) => void },
): Promise<void> {
  if (opts.signal?.aborted) throw new Error("approval cancelled; tool was not executed")
  // A TOOL.md may declare the action it performs; register it (idempotent) so
  // the action gate classifies the call and a user setting can target the id.
  declareAppToolActions(appId, [tool])
  let decision: ToolPolicyDecision
  const gate = opts.actionGate ?? installedActionGate()
  const action = gate?.decide({
    site: "app",
    tool: appToolModeTarget(appId, tool.id),
    callerSessionId: opts.callerSessionId,
    mutates: tool.mutates,
  })
  // An explicit deny verdict from the action gate is applied in every mode.
  if (action?.verdict === "deny") throw new Error(`${action.reason}; tool was not executed`)
  const resolved = await authorizeToolMode(opts, {
    appId,
    toolId: tool.id,
    action: declaredToolAction(tool.metadata),
    // A `policy:<name>` tool resolves a pin on the policy's own target
    // (`policy:<name>`) too, after the tool and action pins.
    ...(tool.approval.startsWith("policy:") ? { policy: tool.approval.slice("policy:".length) } : {}),
    // The owner's bypass applies to the owner only: a session caller names
    // itself, an in-process caller is the owner. A harness, workflow or cron
    // call resolves to the root of its lineage, so a deep step can never
    // receive a bypass its lineage does not have.
    principal: principalOfOrigin(opts.origin, opts.callerSessionId ?? "owner"),
    appDefault:
      tool.approval === "on-mutate"
        ? tool.mutates.length === 0 ? "auto" : "approve"
        : toolModeForApprovalClass(tool.approval),
  })
  if (resolved?.mode === "bypass") {
    // No verdict consulted, no prompt: the journal line is the audit trail.
    gate?.bypassed?.({ site: "app", tool: appToolModeTarget(appId, tool.id), callerSessionId: opts.callerSessionId })
    return
  }
  // The action gate's ask verdict forces a human decision in every mode but
  // bypass, the tool's own default included: the early returns below skip it.
  const ask = action?.verdict === "ask"
  const userMode = resolved?.source === "app-default" ? undefined : resolved?.mode
  if (userMode === "auto" && !ask) return
  if (userMode === undefined && !ask) {
    // No user setting: the tool's own declared class, unchanged.
    if (tool.approval === "auto") return
    if (tool.approval === "on-mutate" && tool.mutates.length === 0) return
    if (tool.approval.startsWith("policy:")) {
      if (!opts.policy) throw new Error(`approval policy '${tool.approval}' is not configured; tool was not executed`)
      decision = await opts.policy(tool.approval.slice(7), tool, args, appId)
      if (opts.signal?.aborted) throw new Error("approval cancelled; tool was not executed")
      if (decision === "allow") return
      if (decision !== "approve") throw new Error(`approval policy '${tool.approval}' refused the call; tool was not executed`)
    }
  }
  if (!opts.approvals) throw new Error("approval engine is not available; tool was not executed")
  const requester: ApprovalRequester = opts.callerSessionId ? { sessionId: opts.callerSessionId } : { operator: true }
  // Store only a digest of the input, never a copy of secret-bearing arguments.
  const payload = { appId, toolId: tool.id, version: tool.version ?? null, approval: tool.approval, inputHash: payloadSha256(args) }
  const timeoutMs = opts.timeoutMs === undefined ? 45_000 : opts.timeoutMs
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("invalid approval timeout; tool was not executed")
  const deadline = Date.now() + timeoutMs
  // Preview redaction uses field names; callers must not put secrets under unrelated names.
  const argsPreview = preview(args)
  const boundedPreview = JSON.stringify(argsPreview).length > 4000 ? "[preview too large]" : argsPreview
  // The wait loop is the shared one (`approvals/human-approval.ts`): this site
  // words its own exits and consumes the approval on its own terms.
  const outcome = await requestHumanApproval(opts.approvals, {
    kind: `app-tool:${appId}/${tool.id}`,
    target: appTarget(appId, tool.id),
    title: `Approve ${tool.name}`,
    appId,
    // The daemon runs the tool after the answer, so it can stop it; the app is the daemon's own mount.
    facts: {
      attested: true,
      source: { type: "app", id: appId, verified: true },
      control: "host",
      reason: ask ? "unknown" : userMode === undefined ? "declared-default" : "shared-rule",
    },
    ...(resolved?.approver !== undefined ? { approver: resolved.approver } : {}),
    preview: { appId, toolId: tool.id, approval: tool.approval, args: boundedPreview },
    payload,
    expiresAt: new Date(deadline).toISOString(),
  }, requester, { deadline, signal: opts.signal })
  if (outcome.outcome === "expired") throw new Error("approval timed out; tool was not executed")
  if (outcome.outcome === "cancelled") throw new Error("approval cancelled; tool was not executed")
  if (outcome.outcome === "disappeared") throw new Error("approval disappeared; tool was not executed")
  if (outcome.outcome === "decided" && outcome.status !== "approved") throw new Error(`approval ${outcome.status}; tool was not executed`)
  // Recompute the digest from the arguments about to be passed to the driver.
  opts.approvals.consume(outcome.id, requester, { ...payload, inputHash: payloadSha256(args) })
  opts.onApproved?.(outcome.id)
}
