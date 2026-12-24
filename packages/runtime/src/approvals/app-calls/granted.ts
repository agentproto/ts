/**
 * One card under an `ask` rule. The app opened its own request (about this tool's target) and a person said
 * yes; the call that follows names that approval (`approvalId`, a top-level argument of the tool) and the
 * daemon, instead of opening a second card, holds the approval for that call. The app consumes it with the
 * call token, which carries the id (`reservedApprovalId`).
 *
 * The daemon never guesses: no name, or an approval that does not meet every criterion, and the call gets
 * the daemon's own card as before. The name gives no right by itself.
 */

import type { ToolHandle } from "@agentproto/tool"
import type { ApprovalRecord } from "../types.js"
import type { ResponderStepRecord } from "../types.js"
import { hasLapsed, requestClassOf, targetOfRecord } from "../request-intake/lookup.js"
import { validateResponders } from "../responders/steps.js"

/** What today's rule resolution says about the call: the same two things a request opened for it would carry. */
export interface RuleAnswer {
  policyRuleIds: readonly string[] | undefined
  responders: readonly ResponderStepRecord[] | undefined
}

export interface GrantedLink {
  reserveGranted(id: string, sessionId: string, accepts: (record: ApprovalRecord) => boolean): boolean
}

const NAME = "approvalId"

/**
 * Does the tool declare `approvalId` as a top-level input, in its zod `inputSchema` or its JSON Schema `inputs`?
 * A tool that declares it commits to consume the named approval with the content it is about to run, BEFORE
 * acting, and to refuse otherwise: the daemon does not compare the content. A schema that is absent or cannot be
 * read says no.
 */
export function declaresApprovalInput(tool: Pick<ToolHandle, "inputSchema" | "inputs">): boolean {
  try {
    const zod = tool.inputSchema as unknown as { shape?: unknown; _def?: { shape?: unknown } } | undefined
    const shape = zod === undefined ? undefined : typeof zod._def?.shape === "function" ? (zod._def.shape as () => unknown)() : zod.shape ?? zod._def?.shape
    if (typeof shape === "object" && shape !== null && Object.prototype.hasOwnProperty.call(shape, NAME)) return true
    const json = tool.inputs as { type?: unknown; properties?: unknown } | undefined
    if (json === undefined || (json.type !== undefined && json.type !== "object")) return false
    return typeof json.properties === "object" && json.properties !== null && Object.prototype.hasOwnProperty.call(json.properties, NAME)
  } catch {
    return false
  }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

function answersToday(record: ApprovalRecord, today: RuleAnswer): boolean {
  if (record.policyRuleIds === undefined || today.policyRuleIds === undefined || record.policyRuleIds.length === 0) return false
  if (record.responders === undefined || today.responders === undefined) return false
  try {
    return same(record.policyRuleIds, today.policyRuleIds) && same(record.responders, validateResponders(today.responders, false))
  } catch {
    return false
  }
}

/**
 * Hold the approval named by the call for this call, or return `undefined` (a normal card). Every criterion is
 * required: approved, unused, unexpired and unreserved (checked where it is written), this app, this tool's target,
 * control `service`, opened with a verified source of this very app (a call token), requested by the session the daemon proved for the call, an ordinary request, and the same
 * rule ids and responders as the rule gives today (a rule that changed since the request opened is no link).
 */
export function holdGranted(
  approvals: Partial<GrantedLink>,
  ask: { named: unknown; appId: string; target: string; sessionId: string; today: RuleAnswer },
): string | undefined {
  if (typeof ask.named !== "string" || ask.named === "" || approvals.reserveGranted === undefined) return undefined
  const named = ask.named
  const held = approvals.reserveGranted(named, ask.sessionId, r =>
    r.id === named &&
    r.source?.type === "app" && r.source.id === ask.appId && r.source.verified === true &&
    !hasLapsed(r) &&
    r.appId === ask.appId &&
    targetOfRecord(r) === ask.target &&
    r.control === "service" &&
    "sessionId" in r.requestedBy && r.requestedBy.sessionId === ask.sessionId &&
    requestClassOf(r) === "ordinary" &&
    answersToday(r, ask.today))
  return held ? named : undefined
}
