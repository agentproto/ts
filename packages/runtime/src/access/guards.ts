/**
 * What the writer refuses, whoever asks: each rule compares the registry as it
 * is with the registry as it would be. Kept here, and called by the writer only,
 * so that no later caller can skip one.
 */

import { decide } from "./decide.js"
import { HUMAN_ACTS_THROUGH, MACHINE_SUBJECT, OWNER_ROLE, personIds, unevaluatedParts } from "./evaluated.js"
import { UNDECLARED_PERMISSION, type AccessRegistry, type Binding, type Person } from "./format.js"
import { decodeResource } from "./resource-path.js"

export const EMPTY_REGISTRY: AccessRegistry = { version: 1, revision: 0, persons: [], bindings: [], roles: [], groups: [], agents: [] }

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The bindings of `next` that `current` does not hold as they are. */
function changedBindings(current: AccessRegistry, next: AccessRegistry): Binding[] {
  const before = new Map(current.bindings.map(b => [b.id, b]))
  return next.bindings.filter(b => !same(before.get(b.id), b))
}

/**
 * A deny on a group filled by a rule would follow whatever the rule reads: it is
 * never written, nor made by giving a rule to a group that is denied.
 */
function ruleFedDeny(current: AccessRegistry, next: AccessRegistry): string | undefined {
  const denied = (registry: AccessRegistry): Set<string> => {
    const fed = new Set(registry.groups.filter(g => g.rule).map(g => g.id))
    return new Set(registry.bindings.filter(b => b.effect === "deny" && fed.has(b.who)).map(b => b.id))
  }
  const before = denied(current)
  const changed = new Set(changedBindings(current, next).map(b => b.id))
  const gained = [...denied(next)].find(id => !before.has(id) || changed.has(id))
  return gained === undefined ? undefined : `binding ${gained}: a deny cannot target a group filled by a rule`
}

/**
 * A binding the engine does not fully evaluate is not added or changed: such a
 * deny would lock the owner out, such an allow would give nothing. Those already
 * there are left alone, unless the change makes one of them less evaluated.
 */
function unevaluated(current: AccessRegistry, next: AccessRegistry): string | undefined {
  const changed = new Set(changedBindings(current, next))
  const personsBefore = personIds(current)
  const personsAfter = personIds(next)
  for (const binding of next.bindings) {
    const known: readonly string[] = changed.has(binding) ? [] : unevaluatedParts(binding, personsBefore)
    const gained = unevaluatedParts(binding, personsAfter).filter(part => !known.includes(part))
    if (gained.length > 0) return `binding ${binding.id}: ${gained.join(", ")} not evaluated by this version, so it cannot be written`
  }
  return undefined
}

/**
 * A path carries an app's name, so an app installed again would find the
 * bindings of the one removed: nothing is bound on an app, on anything below it,
 * or to an app. This guard goes once uninstalling an app removes those bindings
 * in the same write.
 */
function boundToAnApp(current: AccessRegistry, next: AccessRegistry): string | undefined {
  const app = changedBindings(current, next).find(b => b.who.startsWith("app://") || decodeResource(b.on)?.kind.startsWith("app"))
  return app === undefined
    ? undefined
    : `binding ${app.id}: nothing can be bound on an app or to an app yet, as an app reinstalled under the same name would find it again. ` +
        "To close an app remotely, use the closedApps setting (apps.ownerOpening.closedApps)"
}

/** No door could ever prove another `machine` subject. */
function machineSubject(current: AccessRegistry, next: AccessRegistry): string | undefined {
  const keys = (registry: AccessRegistry): string[] =>
    registry.persons.flatMap(p => p.identities.filter(i => i.provider === "machine" && i.subject !== MACHINE_SUBJECT).map(i => JSON.stringify([p.id, i.subject])))
  const before = new Set(keys(current))
  return keys(next).every(key => before.has(key)) ? undefined : `a machine identity has one subject only: "${MACHINE_SUBJECT}"`
}

/** Bound to `role://owner` directly on `host`, by an allow that neither ends nor depends on anything. */
export function ownsHostForGood(registry: AccessRegistry, person: Person): boolean {
  return registry.bindings.some(
    b => b.who === `user://${person.id}` && b.role === OWNER_ROLE && b.on === "host" && (b.effect ?? "allow") === "allow" && !b.until && !b.when,
  )
}

/**
 * Whether an active owner of `host` still gets in through an active identity a
 * human acts through. `decide()` itself answers for the way in: it lets no
 * disabled person and no identity that is not active through, and a deny that
 * stops this identity at `host`, for any permission it names, closes it; a deny
 * lower in the tree does not.
 */
export function keepsAnOwner(registry: AccessRegistry, now: Date): boolean {
  const read = { state: "ok", registry, warnings: [] } as const
  const probes = [UNDECLARED_PERMISSION, ...new Set(registry.bindings.flatMap(b => (b.effect === "deny" ? (b.permissions ?? []) : [])))]
  return registry.persons.some(
    person =>
      ownsHostForGood(registry, person) &&
      person.identities.some(
        identity =>
          HUMAN_ACTS_THROUGH[identity.provider] === true &&
          (identity.provider !== "machine" || identity.subject === MACHINE_SUBJECT) &&
          probes.every(permission => decide({ registry: read, identity, permission, resource: "host", context: { now }, agent: null }).allow),
      ),
  )
}

/** A change that only removes denies gives nobody less, so it is never refused for want of an owner. */
function onlyLiftsDenies(current: AccessRegistry, next: AccessRegistry): boolean {
  const kept = new Set(next.bindings.map(b => b.id))
  const lifted = current.bindings.filter(b => !kept.has(b.id))
  return (
    lifted.length > 0 &&
    lifted.every(b => b.effect === "deny") &&
    same({ ...current, revision: 0, bindings: current.bindings.filter(b => kept.has(b.id)) }, { ...next, revision: 0 })
  )
}

function lastOwner(current: AccessRegistry, next: AccessRegistry, now: Date): string | undefined {
  if (onlyLiftsDenies(current, next) || keepsAnOwner(next, now)) return undefined
  return "no active owner of the host would be left with a way in that a human acts through"
}

/** Why `next` may not replace `current`, if it may not. */
export function refusal(current: AccessRegistry, next: AccessRegistry, now: Date): string | undefined {
  return ruleFedDeny(current, next) ?? boundToAnApp(current, next) ?? unevaluated(current, next) ?? machineSubject(current, next) ?? lastOwner(current, next, now)
}
