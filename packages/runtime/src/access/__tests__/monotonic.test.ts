/** Over random registries: adding a deny never opens anything, removing an allow never opens anything. */

import { describe, expect, it } from "vitest"
import { decide } from "../decide.js"
import type { Binding } from "../format.js"
import { registryRead } from "../read.js"
import { binding, identity, person, raw } from "./fixtures.js"

const PATHS = ["host", "host/apps/a", "host/apps/ab", "host/apps/a/data/x", "host/apps/a/tools/t", "host/folders/f", "space/s", "not a path"]
const RESOURCES = PATHS.slice(0, -1)
const PERMISSIONS = ["app.data.read", "app.data.write", "undeclared"]
const WHO = ["user://ada", "user://bob", "user://ghost", "group://g", "public://all", "public://authenticated", "session://s", "operator://o"]
const WHEN = [null, null, { channel: ["telegram"] }, { channel: { not: ["telegram"] } }, { hours: "00:00-12:00" }, { weather: "rain" }]
const CHANNELS = ["telegram", "machine", "carrier-pigeon"]
const through = (id: string) => person(id, { identities: CHANNELS.map(provider => identity(`subject-${id}`, { provider })) })
const persons = [through("ada"), through("bob")]
const now = new Date("2026-06-15T12:00:00Z")

/** mulberry32: a failing seed can be replayed. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(next: () => number, values: readonly T[]): T {
  return values[Math.floor(next() * values.length)]!
}

function randomBinding(next: () => number, id: string, effect: "allow" | "deny"): Binding {
  const listed = next() < 0.4
  return binding(id, {
    effect,
    who: next() < 0.5 ? "user://ada" : pick(next, WHO),
    ...(listed
      ? { role: null, permissions: [pick(next, PERMISSIONS.slice(0, 2))] }
      : { role: next() < 0.8 ? "role://owner" : "role://viewer" }),
    on: next() < 0.3 ? "host" : pick(next, PATHS),
    when: pick(next, WHEN),
    until: next() < 0.1 ? "2026-01-01T00:00:00Z" : null,
  })
}

function allowed(bindings: Binding[]): Set<string> {
  const registry = registryRead(raw({ persons, bindings }))
  const out = new Set<string>()
  for (const subject of ["subject-ada", "subject-bob", "nobody"]) {
    for (const resource of RESOURCES) {
      for (const permission of PERMISSIONS) {
        for (const channel of CHANNELS) {
          const d = decide({ registry, identity: { provider: channel, subject }, permission, resource, context: { now }, agent: null })
          if (d.allow) out.add([subject, resource, permission, channel].join(" "))
        }
      }
    }
  }
  return out
}

describe("monotonicity", () => {
  it("a deny added or an allow removed never opens anything", () => {
    let opened = 0
    let closedByDeny = 0
    let closedByRemoval = 0
    for (let seed = 1; seed <= 120; seed++) {
      const next = random(seed)
      const bindings = Array.from({ length: 1 + Math.floor(next() * 6) }, (_, i) =>
        randomBinding(next, `b${i}`, next() < 0.75 ? "allow" : "deny"),
      )
      const before = allowed(bindings)
      opened += before.size

      const withDeny = allowed([...bindings, randomBinding(next, "extra", "deny")])
      expect([...withDeny].filter(k => !before.has(k)), `seed ${seed}`).toEqual([])
      closedByDeny += before.size - withDeny.size

      const allows = bindings.filter(b => b.effect === "allow")
      if (allows.length === 0) continue
      const removed = pick(next, allows)
      const without = allowed(bindings.filter(b => b !== removed))
      expect([...without].filter(k => !before.has(k)), `seed ${seed}`).toEqual([])
      closedByRemoval += before.size - without.size
    }
    // The registries are not vacuous: some requests pass, and both changes close some.
    expect(opened).toBeGreaterThan(0)
    expect(closedByDeny).toBeGreaterThan(0)
    expect(closedByRemoval).toBeGreaterThan(0)
  })
})
