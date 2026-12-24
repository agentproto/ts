/**
 * What answering a held permission really does: the option that will be sent decides, never the word beside it.
 * `selectPermissionOptionId` takes an explicit `optionId` before `decision`, so `{ decision: "deny", optionId: <an option
 * that allows> }` grants the request. Whatever checks who may answer, and whatever is recorded, reads the effect here.
 * Only an option that clearly refuses (`reject*` / `deny*`) or a cancellation is a refusal: everything else, an option
 * with no `kind` included, counts as an agreement.
 */

import { selectPermissionOptionId } from "../../sessions/stream-event.js"

export type OptionEffect = "refuse" | "grant" | "grant-always"
type Option = { optionId: string; kind?: string }
type Input = { decision: "approve" | "deny"; optionId?: string; scope?: "once" | "always" }

const refusing = (kind: string | undefined): boolean => typeof kind === "string" && (kind.startsWith("reject") || kind.startsWith("deny"))
const granting = (kind: string | undefined): boolean => typeof kind === "string" && kind.startsWith("allow")

/** The effect of the option `selectPermissionOptionId` would pick. A choice no offered option matches is a grant for the checks (the answer then fails by itself). */
export function optionEffect(options: ReadonlyArray<Option>, input: Input): OptionEffect {
  const selected = selectPermissionOptionId(options, input)
  if (selected === null) return "grant"
  if ("cancelled" in selected) return "refuse"
  const kind = options.find(o => o.optionId === selected.optionId)?.kind
  if (refusing(kind)) return "refuse"
  return typeof kind === "string" && kind.startsWith("allow_always") ? "grant-always" : "grant"
}

/** `decision` and `optionId` that say opposite things, by explicit kinds only. */
export function contradicts(options: ReadonlyArray<Option>, input: { decision?: "approve" | "deny"; optionId?: string }): boolean {
  if (input.decision === undefined || input.optionId === undefined) return false
  const kind = options.find(o => o.optionId === input.optionId)?.kind
  return input.decision === "approve" ? refusing(kind) : granting(kind)
}

/** The decision to record for what was sent. */
export function effectiveDecision(options: ReadonlyArray<Option>, selected: { optionId: string } | { cancelled: true } | null, said: "approve" | "deny"): "approve" | "deny" {
  if (selected === null) return said
  if ("cancelled" in selected) return "deny"
  return refusing(options.find(o => o.optionId === selected.optionId)?.kind) ? "deny" : "approve"
}
