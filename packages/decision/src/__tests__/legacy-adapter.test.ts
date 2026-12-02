import { describe, expect, it } from "vitest"
import { decide, clearDecisionCache } from "../decision.js"
import { parseDecisionPolicy } from "../decision-policy.js"

const md = `---
schema: 1
choices: [light, standard, deep]
default: deep
criteria: {light: l, standard: s, deep: d}
rules:
  - id: nested
    when: {"field": "enemy.dx", "lte": 47}
    choose: light
  - id: floor-std
    when: {"field": "risky", "eq": true}
    choose: standard
    floor: true
---
`
const policy = () => {
  const p = parseDecisionPolicy(md)
  if (!p.ok) throw new Error(p.errors.join())
  return p.policy
}

describe("legacy decide() on the ladder", () => {
  it("a rule on a nested field resolves, source rule", async () => {
    clearDecisionCache()
    const o = await decide(policy(), { enemy: { dx: 3 } }, {}, { cache: false })
    expect(o).toMatchObject({ choice: "light", source: "rule", status: "decided", matchedRules: ["nested"] })
  })
  it("a floor raises a rule below it", async () => {
    const o = await decide(policy(), { enemy: { dx: 3 }, risky: true }, {}, { cache: false })
    expect(o).toMatchObject({ choice: "standard", source: "rule-floor", clampedToFloor: true })
  })
  it("nothing settles: default, fallback status", async () => {
    const o = await decide(policy(), {}, {}, { cache: false })
    expect(o).toMatchObject({ choice: "deep", source: "default", status: "fallback" })
  })
  it("classifier accepted, then escalation not called", async () => {
    let esc = 0
    const o = await decide(policy(), {}, {
      classify: async () => ({ ok: true, choice: "standard", probabilities: { light: 0.02, standard: 0.95, deep: 0.03 } }),
      escalate: async () => { esc++; return { ok: true, choice: "deep" } },
    }, { cache: false })
    expect(o).toMatchObject({ choice: "standard", source: "classifier" })
    expect(esc).toBe(0)
  })
})
