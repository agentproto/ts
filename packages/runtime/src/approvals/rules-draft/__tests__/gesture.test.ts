import { describe, expect, it } from "vitest"

import { hashRulesBlock } from "../../rules/seal.js"
import { GESTURE_LIMITS, applyGesture, parseGesture, sameRules, type Gesture } from "../gesture.js"

const gesture = (raw: unknown): Gesture => {
  const parsed = parseGesture(raw)
  if (!parsed.ok) throw new Error(`${parsed.code}: ${parsed.message}`)
  return parsed.gesture
}
const built = (base: unknown, raw: unknown): Record<string, unknown> => {
  const r = applyGesture(base, gesture(raw))
  if (!r.ok) throw new Error(`${r.code}: ${r.message}`)
  return r.block
}
const agentSet = { kind: "set", layer: { kind: "agent", name: "drafter" }, target: "app:crm/send_mail", verdict: "deny" }

describe("reading a gesture", () => {
  it("takes a set and a remove", () => {
    expect(parseGesture(agentSet)).toMatchObject({ ok: true, gesture: { kind: "set", verdict: "deny" } })
    expect(parseGesture({ kind: "remove", layer: { kind: "defaults" }, target: "*" })).toMatchObject({ ok: true, gesture: { kind: "remove" } })
  })
  it.each([
    ["a whole block", { kind: "set", block: {} }],
    ["no kind", { layer: { kind: "defaults" }, target: "x", verdict: "deny" }],
    ["an unknown field on a set", { ...agentSet, extra: 1 }],
    ["a verdict nobody knows", { ...agentSet, verdict: "permit" }],
    ["a verdict that is inherited, not own", { ...agentSet, verdict: "toString" }],
    ["an empty target", { ...agentSet, target: " " }],
    ["a target past its limit", { ...agentSet, target: "a".repeat(201) }],
    ["a defaults layer with a name", { ...agentSet, layer: { kind: "defaults", name: "x" } }],
    ["a group without a name", { ...agentSet, layer: { kind: "group" } }],
    ["a layer named __proto__", { ...agentSet, layer: { kind: "group", name: "__proto__" } }],
    ["responders on a deny", { ...agentSet, responders: ["owner"] }],
    ["an exception on an ask", { ...agentSet, verdict: "ask", exception: ["owner"] }],
    ["an empty responder list", { ...agentSet, verdict: "ask", responders: [] }],
    ["too many responders", { ...agentSet, verdict: "ask", responders: Array.from({ length: 9 }, () => "owner") }],
    ["a responder that is not text", { ...agentSet, verdict: "ask", responders: [1] }],
    ["a remove with a verdict", { kind: "remove", layer: { kind: "defaults" }, target: "x", verdict: "deny" }],
    ["a preview naming nobody", { ...agentSet, preview: { agent: "not an agent !" } }],
    ["an array", []],
    ["null", null],
  ])("refuses %s", (_name, raw) => {
    expect(parseGesture(raw)).toMatchObject({ ok: false, code: "invalid_gesture" })
  })
})

describe("the block a gesture makes", () => {
  const base = { defaults: { rules: { "app:crm/*": "ask" } }, agents: { drafter: { rules: { "app:crm/read": "allow" } } } }

  it("adds a refusal to an agent's layer and leaves the rest as it was", () => {
    const before = hashRulesBlock(base)
    expect(built(base, agentSet)).toEqual({ ...base, agents: { drafter: { rules: { "app:crm/read": "allow", "app:crm/send_mail": "deny" } } } })
    expect(hashRulesBlock(base)).toBe(before)
  })
  it("starts a layer and a block that were not there", () => {
    expect(built({}, agentSet)).toEqual({ agents: { drafter: { rules: { "app:crm/send_mail": "deny" } } } })
    expect(built({}, { kind: "set", layer: { kind: "group", name: "writers" }, target: "*", verdict: "ask" })).toEqual({ groups: { writers: { rules: { "*": "ask" } } } })
    expect(built({}, { kind: "set", layer: { kind: "defaults" }, target: "app:x/y", verdict: "allow" })).toEqual({ defaults: { rules: { "app:x/y": "allow" } } })
  })
  it("writes who answers on a rule that asks, and who may admit a call on a refusal", () => {
    expect(built({}, { ...agentSet, verdict: "ask", responders: ["owner", "supervisor"] })).toEqual({ agents: { drafter: { rules: { "app:crm/send_mail": { decision: "ask", approver: ["owner", "supervisor"] } } } } })
    expect(built({}, { ...agentSet, exception: "none" })).toEqual({ agents: { drafter: { rules: { "app:crm/send_mail": { decision: "deny", exception: "none" } } } } })
  })
  it("replaces the whole rule at a place", () => {
    const withTimeout = { agents: { drafter: { rules: { "app:crm/send_mail": { decision: "ask", approver: ["owner"], timeoutMs: 1000 } } } } }
    expect(built(withTimeout, { ...agentSet, verdict: "allow" })).toEqual({ agents: { drafter: { rules: { "app:crm/send_mail": "allow" } } } })
  })
  it("removes a named rule, and only that one", () => {
    expect(built(base, { kind: "remove", layer: { kind: "agent", name: "drafter" }, target: "app:crm/read" })).toEqual({ defaults: base.defaults, agents: { drafter: { rules: {} } } })
  })
  it("refuses to remove what is not there", () => {
    for (const raw of [
      { kind: "remove", layer: { kind: "agent", name: "drafter" }, target: "nope" },
      { kind: "remove", layer: { kind: "agent", name: "someone" }, target: "x" },
      { kind: "remove", layer: { kind: "group", name: "g" }, target: "x" },
      { kind: "remove", layer: { kind: "defaults" }, target: "toString" },
    ]) expect(applyGesture(base, gesture(raw))).toMatchObject({ ok: false, code: "no_such_rule" })
  })
  it("refuses what the reader of rules would not read", () => {
    expect(applyGesture({}, gesture({ ...agentSet, layer: { kind: "agent", name: "Not An Agent!" } }))).toMatchObject({ ok: false, code: "invalid_rule" })
    expect(applyGesture({}, gesture({ ...agentSet, verdict: "ask", responders: ["nobody"] }))).toMatchObject({ ok: false, code: "invalid_rule" })
  })
  it("refuses a sealed block it cannot build on", () => {
    expect(applyGesture([], gesture(agentSet))).toMatchObject({ ok: false, code: "invalid_rule" })
    expect(applyGesture({ agents: [] }, gesture(agentSet))).toMatchObject({ ok: false, code: "invalid_rule" })
  })
  it("never reaches a prototype with a key that names one", () => {
    const r = applyGesture({}, gesture({ kind: "set", layer: { kind: "defaults" }, target: "__proto__", verdict: "deny" }))
    expect(({} as Record<string, unknown>).rules).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "rules")).toBe(false)
    if (r.ok) expect(Object.keys((r.block.defaults as { rules: object }).rules)).toEqual(["__proto__"])
  })
  it("refuses a block that would be too large", () => {
    const big: Record<string, unknown> = {}
    for (let i = 0; i < 3000; i++) big[`app:t${i}/${"x".repeat(100)}`] = "ask"
    expect(applyGesture({ defaults: { rules: big } }, gesture(agentSet))).toMatchObject({ ok: false, code: "block_too_large" })
  })
  it("counts the size of the block in bytes, not in characters", () => {
    // Characters stay under the limit; the bytes of the same text do not.
    const groups: Record<string, unknown> = {}
    for (let i = 0; i < 1500; i++) groups[`g${i}${"\u00e9".repeat(100)}`] = {}
    const base = { groups }
    const text = JSON.stringify(base)
    expect(text.length).toBeLessThan(GESTURE_LIMITS.block)
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(GESTURE_LIMITS.block)
    expect(applyGesture(base, gesture(agentSet))).toMatchObject({ ok: false, code: "block_too_large" })
    expect(applyGesture({ groups: { g: {} } }, gesture(agentSet))).toMatchObject({ ok: true })
  })
})

describe("when two blocks say the same", () => {
  const object = (rule: unknown) => ({ agents: { drafter: { rules: { "app:crm/send_mail": rule, "app:crm/read": { decision: "allow" } } } } })
  it("reads a rule that is a verdict and nothing else as the bare verdict, in both directions", () => {
    expect(sameRules(object({ decision: "deny" }), object("deny"))).toBe(true)
    expect(sameRules(object("deny"), object({ decision: "deny" }))).toBe(true)
    expect(sameRules(object({ decision: "deny" }), object({ decision: "deny" }))).toBe(true)
  })
  it("keeps a rule that has one field more as a different rule", () => {
    for (const extra of [{ approver: ["owner"] }, { exception: "none" }, { timeoutMs: 1000 }]) {
      expect(sameRules(object({ decision: "ask", ...extra }), object("ask")), JSON.stringify(extra)).toBe(false)
      expect(sameRules(object("ask"), object({ decision: "ask", ...extra })), JSON.stringify(extra)).toBe(false)
    }
    expect(sameRules(object("deny"), object("ask"))).toBe(false)
  })
  it("compares groups and defaults too, and never rewrites what it compares", () => {
    const a = { defaults: { rules: { x: { decision: "deny" } } }, groups: { g: { rules: { y: { decision: "ask" } } } } }
    const b = { defaults: { rules: { x: "deny" } }, groups: { g: { rules: { y: "ask" } } } }
    const copy = JSON.stringify(a)
    expect(sameRules(a, b)).toBe(true)
    expect(JSON.stringify(a)).toBe(copy)
    expect(sameRules(a, { ...b, defaults: { rules: { x: "ask" } } })).toBe(false)
  })
  it("leaves the other rules of the block as they were when a gesture is applied", () => {
    const base = { agents: { drafter: { rules: { "app:crm/send_mail": { decision: "deny" }, "app:crm/read": { decision: "allow" } } } } }
    const r = applyGesture(base, gesture(agentSet))
    if (!r.ok) throw new Error(r.message)
    expect(r.block).toEqual({ agents: { drafter: { rules: { "app:crm/send_mail": "deny", "app:crm/read": { decision: "allow" } } } } })
  })
})
