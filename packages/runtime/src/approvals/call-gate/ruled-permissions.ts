/**
 * The harness permissions a rule is looking at. A held prompt under an `ask` has no request of its own yet (the full
 * card is not enforced yet), so the daemon remembers here who the rule named to answer it. `permissions_respond` reads it:
 * an orchestrator inside its delegation may approve such a prompt only if it is a responder the rule named, with the
 * same checks a request gets (`responders/answer.ts`): an attested operator other than the requester's, a delegation
 * that covers the target now, and for `supervisor` the attested operator of the direct parent only.
 *
 * A prompt is marked `checking` before the first await that looks at the rules, so a quick yes cannot get in before
 * they are known; after a failed check it is `unknown`, and only the owner approves it. Without a block the mark is
 * cleared and nothing changes. Entries leave when the permission is resolved by whatever route.
 */

import { canonicalOperatorRef } from "../../sessions/operator.js"
import { operatorOfEntry } from "../responders/steps.js"
import type { ResponderStepRecord } from "../types.js"

export type RuledPermission =
  | { state: "checking" }
  | { state: "unknown" }
  | { state: "ruled"; responders: ResponderStepRecord[]; target: string; rule?: string }

const MAX = 1000
const ruled = new Map<string, RuledPermission>()

/** Who waits for a prompt to stop being `checking`. */
const settling = new Map<string, Array<() => void>>()
const settle = (permissionId: string): void => {
  const waiting = settling.get(permissionId)
  if (!waiting) return
  settling.delete(permissionId)
  for (const resume of waiting) resume()
}

export function markRuledPermission(permissionId: string, info: RuledPermission): void {
  if (!ruled.has(permissionId) && ruled.size >= MAX) ruled.delete(ruled.keys().next().value as string)
  ruled.set(permissionId, info)
  if (info.state !== "checking") settle(permissionId)
}

export const ruledPermissionOf = (permissionId: string): RuledPermission | undefined => ruled.get(permissionId)
export function forgetRuledPermission(permissionId: string): void {
  ruled.delete(permissionId)
  settle(permissionId)
}

/**
 * Resolves once the rules have been read for this prompt: at once when they are not being read. A site that announces the
 * prompt waits here, so what it announces agrees with what the rules said. `maxMs` is only a net for a reading that never
 * ends: the prompt is then announced as it always was, never left unseen.
 */
export function whenRulesRead(permissionId: string, maxMs = 120_000): Promise<void> {
  if (ruled.get(permissionId)?.state !== "checking") return Promise.resolve()
  return new Promise<void>(resolve => {
    const done = (): void => { clearTimeout(timer); resolve() }
    // The net firing leaves only this wait: others on the same prompt are woken by the reading, as before.
    const timer = setTimeout(() => {
      const rest = (settling.get(permissionId) ?? []).filter(w => w !== done)
      if (rest.length > 0) settling.set(permissionId, rest)
      else settling.delete(permissionId)
      done()
    }, maxMs)
    timer.unref?.()
    settling.set(permissionId, [...(settling.get(permissionId) ?? []), done])
  })
}

/** How many sites still wait for this prompt's rules to be read. */
export const rulesWaitersOf = (permissionId: string): number => settling.get(permissionId)?.length ?? 0

export interface DelegateContext {
  /** The answering session's attested operator. */
  operator: string | undefined
  /** The attested operator of the session the prompt belongs to, and of its direct parent. */
  requesterOperator: string | undefined
  parentOperator: string | undefined
  /** The delegation in force for this operator over the target, read now. */
  resolveDelegation: ((operator: string, target: string) => Promise<{ until?: number } | undefined> | { until?: number } | undefined) | undefined
  nowMs: number
}

export type DelegateCheck = { ok: true } | { ok: false; code: "not_a_responder" | "retry"; message: string }

const refused = (message: string): DelegateCheck => ({ ok: false, code: "not_a_responder", message })

/** May this delegate approve? A no is never asked about here. */
export async function delegateMayApprove(info: RuledPermission, ctx: DelegateContext): Promise<DelegateCheck> {
  if (info.state === "checking") return { ok: false, code: "retry", message: "the rules are still being read for this request: try again in a moment" }
  if (info.state === "unknown") return refused("the rules for this request could not be read, so only the owner can approve it")
  const operator = ctx.operator === undefined ? undefined : canonicalOperatorRef(ctx.operator)
  if (operator === undefined) return refused("your session has no operator proved at its launch (named without the operator proof, or not named): it cannot answer as anyone's delegate, and the request stays open for the next responder")
  if (ctx.requesterOperator !== undefined && canonicalOperatorRef(ctx.requesterOperator) === operator) return refused("you cannot answer a request of your own identity")
  const step = info.responders[0]
  if (step === undefined || "all" in step || step.who === "owner") return refused("a rule reserves this request for the owner or a joint group")
  let mine = step.who === "delegate"
  if (step.who === "supervisor") mine = ctx.parentOperator !== undefined && canonicalOperatorRef(ctx.parentOperator) === operator
  else if (step.who !== "delegate") mine = operatorOfEntry(step.who) === operator
  if (!mine) return refused("a rule names another responder for this request")
  const grant = await ctx.resolveDelegation?.(operator, info.target)
  if (grant === undefined || (grant.until !== undefined && grant.until <= ctx.nowMs)) return refused("you hold no delegation over this target now")
  return { ok: true }
}
