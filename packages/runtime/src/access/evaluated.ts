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
import { decodeResource } from "./resource-path.js"

/**
 * The adapters known here, and whether a human acts through each: through one
 * that does not, nobody can answer or change anything, so it is not a way in for
 * the last owner.
 */
export const HUMAN_ACTS_THROUGH: Readonly<Record<string, boolean>> = {
  machine: true,
  "paired-browser": true,
  device: true,
  telegram: true,
  "signed-link": false,
  "agent-key": false,
}

/** The adapters whose ids a `when.channel` condition can be read against. */
export const CHANNELS: readonly string[] = Object.keys(HUMAN_ACTS_THROUGH)

/**
 * The only subject of a `machine` identity. The registry belongs to one host and
 * the operator proof is what proves this identity: the value identifies nothing
 * secret and survives a credential rotation.
 */
export const MACHINE_SUBJECT = "local"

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

export function personIds(registry: Pick<AccessRegistry, "persons">): ReadonlySet<string> {
  return new Set(registry.persons.map(p => p.id))
}

/**
 * The parts of `binding` this version does not evaluate, given the persons on
 * record (`personIds`). Empty: the binding means exactly what it says.
 */
export function unevaluatedParts(binding: Binding, persons: ReadonlySet<string>): UnevaluatedPart[] {
  const parts = new Set<UnevaluatedPart>()
  const deny = binding.effect === "deny"
  const { who } = binding
  const onRecord = who.startsWith("user://") && persons.has(who.slice("user://".length))
  const forDeny = isPublicPrincipal(who) || isNotAPerson(who)
  if (!onRecord && !(deny && forDeny)) parts.add("who")
  if (!binding.permissions && binding.role !== OWNER_ROLE) parts.add("role")
  if (decodeResource(binding.on) === undefined) parts.add("on")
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

/** What a deny does because of a part it cannot evaluate. */
const DENY_EFFECT: ReadonlyArray<[part: (p: UnevaluatedPart) => boolean, effect: string]> = [
  [p => p === "who", "blocks everyone"],
  [p => p === "role", "applies to every permission"],
  [p => p === "on", "applies on every resource"],
  [p => p.startsWith("when"), "applies whatever its conditions"],
]

/**
 * One line per binding not fully evaluated: its id, the parts and what that
 * does at `now`. Ids only, no name or account.
 */
export function registryWarnings(registry: AccessRegistry, now: Date): string[] {
  const persons = personIds(registry)
  return registry.bindings.flatMap(binding => {
    const parts = unevaluatedParts(binding, persons)
    if (parts.length === 0) return []
    const effect = binding.effect ?? "allow"
    let does = "grants nothing"
    if (binding.until && now.getTime() >= Date.parse(binding.until)) does = "expired, no effect"
    else if (effect === "deny") does = DENY_EFFECT.filter(([part]) => parts.some(part)).map(([, text]) => text).join(", ")
    return [`binding ${binding.id}: ${parts.join(", ")} not evaluated; ${effect} ${does}`]
  })
}
