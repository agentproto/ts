/** Approval gate for an app-bundled tool. Unknown policy references fail closed. */
import type { ToolHandle } from "@agentproto/tool"
import type { ApprovalRequester, ApprovalStatus } from "../approvals/types.js"
import { installedActionGate, type ActionGate } from "../permissions/action-gate.js"
import { payloadSha256 } from "../approvals/canonical.js"

export type ToolPolicyDecision = "allow" | "deny" | "approve"
export type ToolApprovalPolicy = (policy: string, tool: ToolHandle, args: Record<string, unknown>, appId: string) => Promise<ToolPolicyDecision> | ToolPolicyDecision
type GateRecord = { id: string; status: ApprovalStatus }
export interface AppToolApprovals {
  request(input: { kind: string; title: string; appId: string; preview: unknown; payload: unknown; expiresAt: string }, requester: ApprovalRequester): GateRecord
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

/** Never execute without the declared policy and a human decision when required. */
export async function authorizeAppTool(
  tool: ToolHandle,
  appId: string,
  args: Record<string, unknown>,
  opts: { approvals?: AppToolApprovals; policy?: ToolApprovalPolicy; callerSessionId?: string; signal?: AbortSignal; timeoutMs?: number; actionGate?: ActionGate },
): Promise<void> {
  if (opts.signal?.aborted) throw new Error("approval cancelled; tool was not executed")
  let decision: ToolPolicyDecision
  const action = (opts.actionGate ?? installedActionGate())?.decide({
    site: "app",
    tool: `app:${appId}/${tool.id}`,
    callerSessionId: opts.callerSessionId,
    mutates: tool.mutates,
  })
  if (action?.verdict === "deny") throw new Error(`${action.reason}; tool was not executed`)
  if (tool.approval === "auto") return
  if (tool.approval === "on-mutate" && tool.mutates.length === 0) return
  if (tool.approval.startsWith("policy:")) {
    if (!opts.policy) throw new Error(`approval policy '${tool.approval}' is not configured; tool was not executed`)
    decision = await opts.policy(tool.approval.slice(7), tool, args, appId)
    if (opts.signal?.aborted) throw new Error("approval cancelled; tool was not executed")
    if (decision === "allow") return
    if (decision !== "approve") throw new Error(`approval policy '${tool.approval}' refused the call; tool was not executed`)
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
  const record = opts.approvals.request({
    kind: `app-tool:${appId}/${tool.id}`,
    title: `Approve ${tool.name}`,
    appId,
    preview: { appId, toolId: tool.id, approval: tool.approval, args: boundedPreview },
    payload,
    expiresAt: new Date(deadline).toISOString(),
  }, requester)
  let current = record
  while (current.status === "pending") {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error("approval timed out; tool was not executed")
    const waiting = opts.approvals.wait(record.id, Math.min(remaining, 30_000))
    const next = opts.signal ? await new Promise<GateRecord | undefined>((resolve, reject) => {
      const signal = opts.signal!
      const cancelled = () => { signal.removeEventListener("abort", cancelled); reject(new Error("approval cancelled; tool was not executed")) }
      if (signal.aborted) { cancelled(); return }
      signal.addEventListener("abort", cancelled, { once: true })
      waiting.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancelled))
    }) : await waiting
    if (!next) throw new Error("approval disappeared; tool was not executed")
    current = next
  }
  if (opts.signal?.aborted) throw new Error("approval cancelled; tool was not executed")
  if (current.status !== "approved") throw new Error(`approval ${current.status}; tool was not executed`)
  // Recompute the digest from the arguments about to be passed to the driver.
  opts.approvals.consume(record.id, requester, { ...payload, inputHash: payloadSha256(args) })
}
