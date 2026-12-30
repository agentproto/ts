/**
 * A cross-app call to an `access: approve` tool, when the host can keep the request for the human who decides (AIP-53,
 * "A screen calling another app", rule 4; AIP-7). The host refuses such a call unless it is able to open the approval
 * request itself and wait for a person to answer it. That ability is the host's own permission to give, and no
 * declaration in an APP.md grants it: here it exists when the daemon's approval engine is wired into the route.
 *
 * What it does: opens one request for this very call (target app, tool, a digest of the arguments), waits for the
 * answer, and consumes the approval for that call only. The target's own gates then run as for any call to it,
 * including the approval class its TOOL.md declares. A request that is denied, expires or is cancelled leaves the tool
 * unrun. The page that asked is not the one that decides: the request goes to the approvals surface like any other.
 */

import type { AppExposedTool } from "@agentproto/app"
import { requestHumanApproval } from "../../approvals/human-approval.js"
import { payloadSha256 } from "../../approvals/canonical.js"
import { maskedPreview } from "../../approvals/masked-preview.js"
import { appTarget } from "../../permissions/target-id.js"
import type { AppToolApprovals } from "../tool-approval.js"

/** What `holdCrossAppApproval` answers when the request was opened and no one answered before its end. */
export const CROSS_APP_APPROVAL_TIMED_OUT = "approval timed out; tool was not executed"

const DEFAULT_APPROVAL_TIMEOUT_MS = 45_000

export interface CrossAppApprovalCall {
  readonly originApp: string
  readonly targetApp: string
  readonly entry: AppExposedTool
  readonly args: Record<string, unknown>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** `undefined` when a person approved this call and it was consumed; else why the tool must not run. */
export async function holdCrossAppApproval(approvals: AppToolApprovals, call: CrossAppApprovalCall): Promise<string | undefined> {
  const { originApp, targetApp, entry, args } = call
  const tool = entry.id
  const payload = { kind: "cross-app-call", originApp, targetApp, toolId: tool, inputHash: payloadSha256(args) }
  const timeoutMs = call.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  const preview = maskedPreview(args)
  const requester = { operator: true } as const
  const outcome = await requestHumanApproval(approvals, {
    kind: `cross-app-call:${targetApp}/${tool}`,
    target: appTarget(targetApp, tool),
    title: `Approve ${tool} of ${targetApp}, asked by a page of ${originApp}`,
    appId: targetApp,
    // The target's page calls are judged by the daemon; the origin is what the calling page declared, not proved.
    facts: { attested: true, source: { type: "app", id: targetApp, verified: true }, control: "host", reason: "declared-default" },
    card: { tool: { name: tool, description: entry.description }, args },
    preview: { originApp, targetApp, toolId: tool, args: JSON.stringify(preview).length > 4000 ? "[preview too large]" : preview },
    payload,
    expiresAt: new Date(deadline).toISOString(),
  }, requester, { deadline, ...(call.signal ? { signal: call.signal } : {}) })
  if (outcome.outcome === "expired") return CROSS_APP_APPROVAL_TIMED_OUT
  if (outcome.outcome === "cancelled") return "approval cancelled; tool was not executed"
  if (outcome.outcome === "disappeared") return "approval disappeared; tool was not executed"
  if (outcome.status !== "approved") return `approval ${outcome.status}; tool was not executed`
  approvals.consume(outcome.id, requester, { ...payload, inputHash: payloadSha256(args) })
  return undefined
}
