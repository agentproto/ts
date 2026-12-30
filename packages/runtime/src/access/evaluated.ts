/**
 * What this version evaluates of a binding. Evaluated: `user://` persons on
 * record, `role://owner`, `permissions` lists, a resource path, `until` and
 * `when.channel`. A deny also evaluates `public://…` (everyone), and agent and
 * app principals (never a person).
 *
 * Every other part is not evaluated yet, or cannot be resolved: an allow holding
 * one grants nothing, a deny reads it as matching. An unread condition makes a
 * deny apply whatever its other conditions say; `until` still ends it.
 */

import type { AccessRegistry, Binding } from "./format.js"
import { canonicalResource, decodeResource } from "./resource-path.js"

/** The adapters whose ids a `when.channel` condition can be read against. */
export const CHANNELS: readonly string[] = ["machine", "paired-browser", "device", "telegram", "signed-link", "agent-key"]

export const OWNER_ROLE = "role://owner"

export type UnevaluatedPart = "who" | "role" | "on" | "when.channel" | "when.identity_origin" | "when.hours" | "when (unknown key)"

export function isPublicPrincipal(who: string): boolean {
  return who === "public://all" || who === "public://authenticated"
}

/** An agent, or an app as a service identity: well formed, and never a person. */
function isNotAPerson(who: string): boolean {
  if (/^(operator|session):\/\/[^\s*]+$/.test(who)) return true
  // `app://<app-id>`, the id spelled as in a resource path.
  return who.startsWith("app://") && decodeResource(`host/apps/${who.slice("app://".length)}`)?.kind === "app"
}

/** The parts of `binding` this version does not evaluate. Empty: the binding means exactly what it says. */
export function unevaluatedParts(binding: Binding, registry: Pick<AccessRegistry, "persons">): UnevaluatedPart[] {
  const parts = new Set<UnevaluatedPart>()
  const deny = binding.effect === "deny"
  const { who } = binding
  const onRecord = registry.persons.some(p => who === `user://${p.id}`)
  const forDeny = isPublicPrincipal(who) || isNotAPerson(who)
  if (!onRecord && !(deny && forDeny)) parts.add("who")
  if (!binding.permissions && binding.role !== OWNER_ROLE) parts.add("role")
  if (canonicalResource(binding.on) === undefined) parts.add("on")
  for (const [key, value] of Object.entries(binding.when ?? {})) {
    if (key === "channel") {
      const channel = value as readonly string[] | { not: readonly string[] }
      const named = "not" in channel ? channel.not : channel
      if (!named.every(c => CHANNELS.includes(c))) parts.add("when.channel")
    } else if (key === "identity_origin" || key === "hours") {
      parts.add(`when.${key}`)
    } else {
      parts.add("when (unknown key)")
    }
  }
  return [...parts]
}

/** One line per binding not fully evaluated: its id, the parts and what that does. Ids only, no name or account. */
export function registryWarnings(registry: AccessRegistry): string[] {
  return registry.bindings.flatMap(binding => {
    const parts = unevaluatedParts(binding, registry)
    if (parts.length === 0) return []
    const effect = binding.effect !== "deny" ? "grants nothing" : parts.includes("who") ? "blocks everyone" : "read as matching"
    return [`binding ${binding.id}: ${parts.join(", ")} not evaluated; ${binding.effect ?? "allow"} ${effect}`]
  })
}
