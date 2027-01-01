/**
 * Pure rules the turn retry controller applies to a row: the backoff for the
 * `attempt`-th retry, whether the row runs in a box at all (the migration
 * gate), and why a model rotation target is or is not eligible. Moved verbatim
 * out of `turn-retry.ts`, which re-exports the public names.
 */

import type { ModelCooldowns } from "../model-cooldowns.js"
import { getModelListSource } from "../model-list-store.js"
import { checkModelPolicy } from "../model-policy.js"
import type { SessionDescriptor } from "../sessions/types.js"
import type { TurnRetryClass, TurnRetryPolicy, TurnRetryRotateTarget } from "./turn-retry-policy.js"

/** The parts of a `turnRetry` rule that steer the action decision. */
export type TurnRetryActionRule = Pick<TurnRetryPolicy, "action" | "maxRetries" | "maxMigrations">

/** What a retry-eligible failure becomes once the action is applied. */
export type TurnRetryActionDecision =
  /** Re-prompt the same live session after backoff (the default action, or a
   *  migrate-action fallback — `note` then explains the downgrade). */
  | { action: "retry"; errorClass: TurnRetryClass; attempt: number; delayMs: number; error?: string; note?: string }
  /** Move the sandbox session to a fresh box and re-prompt it there. */
  | { action: "migrate"; errorClass: TurnRetryClass; attempt: number; error?: string }
  /** Stop: no migration left AND no retry budget left. */
  | { action: "give-up"; errorClass: TurnRetryClass; attempts: number; migrations: number; error?: string }

/** Backoff for the `attempt`-th retry (0-indexed), raised to the provider's
 *  retry-after hint when one is given, and capped at `maxDelayMs`. */
export function computeTurnRetryDelayMs(
  policy: TurnRetryPolicy,
  attempt: number,
  retryAfterMs?: number,
): number {
  const backoff = policy.baseDelayMs * policy.factor ** attempt
  return Math.min(Math.max(backoff, retryAfterMs ?? 0), policy.maxDelayMs)
}

/** Does this row run in a sandbox box (rather than as a local subprocess)?
 *  A `device:` box also says `remote`, but the deep pre-flight (work branch,
 *  workspace remote, checkpoint) is `assessMigration`'s job — this is only
 *  the "CAN it be a box migration at all" gate, matching the class of
 *  session `turnRetry.action: "migrate"` is written for. */
export function isSandboxSession(desc: Pick<SessionDescriptor, "kind" | "remote">): boolean {
  return desc.kind === "agent-cli" && desc.remote === true
}

/** Pure part of rotation eligibility: same model, daemon-wide cooldown, the
 *  session's model policy, and the v1 same-profile limit. `undefined` = passes. */
export function rotationTargetRejection(
  desc: SessionDescriptor,
  target: TurnRetryRotateTarget,
  cooldowns: ModelCooldowns,
  now: number,
): string | undefined {
  if (target.model === desc.model) return "already the current model"
  const until = cooldowns.until(target.model)
  if (until !== undefined) return `cooling down for ${Math.max(1, Math.round((until - now) / 1000))}s more`
  const verdict = checkModelPolicy(target.model, desc.modelPolicy, getModelListSource())
  if (!verdict.ok) return `policy: ${verdict.reason}`
  const current = desc.accessProfile?.profileRef
  if (target.profileRef !== undefined && target.profileRef !== current) {
    return `needs profile "${target.profileRef}" (session runs ${current ? `"${current}"` : "the host default"}) — profile switching is not supported live`
  }
  return undefined
}

/** Async eligibility verdict for a rotation target: `undefined` = eligible,
 *  otherwise a short reason it is not. Runs the same checks a spawn would
 *  (adapter/route match, the profile's model allow-list). */
export type RotationTargetCheck = (
  desc: SessionDescriptor,
  target: TurnRetryRotateTarget,
) => Promise<string | undefined>

/** Turn-end reasons that are NOT a clean completion — they never reset the
 *  retry counter (our own stall interrupt ends a turn as `cancelled`/
 *  `aborted`, and must not wipe the count it is incrementing). */
export const NON_CLEAN_REASONS = new Set(["error", "aborted", "cancelled", "watchdog-timeout"])
