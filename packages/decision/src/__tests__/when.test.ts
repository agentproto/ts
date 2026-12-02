import { describe, expect, it } from "vitest"
import { evaluateWhen, parseWhen } from "../when.js"
import { parseDecisionPolicy } from "../decision-policy.js"

const ok = (v: unknown) => {
  const r = parseWhen(v)
  if (!r.ok) throw new Error(r.errors.join("; "))
  return r.when
}

describe("parseWhen strictness", () => {
  it("rejects an unknown key beside a combinator (the old schema stripped it)", () => {
    const r = parseWhen({ allOf: [{ field: "x", gte: 1 }], phase: ["play"] })
    expect(r.ok).toBe(false)
  })
  it("rejects an unknown key inside a leaf", () => {
    expect(parseWhen({ field: "x", gte: 1, lte: 2 }).ok).toBe(false)
    expect(parseWhen({ field: "x", gte: 1, extra: true }).ok).toBe(false)
  })
  it("rejects an unknown key at depth", () => {
    expect(parseWhen({ allOf: [{ anyOf: [{ not: { field: "x", eq: 1, bogus: 1 } }] }] }).ok).toBe(false)
  })
  it("parseDecisionPolicy now fails on an unknown key in a rule's when", () => {
    const md = `---\nschema: 1\nchoices: [a, b]\ndefault: a\ncriteria: {a: x, b: y}\nrules:\n  - id: r\n    when: {"allOf":[{"field":"x","gte":1}],"phase":["play"]}\n    choose: b\n---\n`
    expect(parseDecisionPolicy(md).ok).toBe(false)
  })
  it("accepts lt and gt leaves", () => {
    expect(parseWhen({ field: "x", lt: 3 }).ok).toBe(true)
    expect(parseWhen({ field: "x", gt: 3 }).ok).toBe(true)
  })
})

describe("evaluateWhen", () => {
  it("fires on a nested field (enemy.dx) read from nested evidence", () => {
    const when = ok({ allOf: [{ field: "camX", gte: 1060 }, { field: "enemy.dx", lte: 47 }] })
    expect(evaluateWhen(when, { camX: 1100, enemy: { dx: 32 } })).toBe(true)
    expect(evaluateWhen(when, { camX: 1100, enemy: { dx: 90 } })).toBe(false)
  })
  it("does not read a flat key named with a dot", () => {
    expect(evaluateWhen(ok({ field: "enemy.dx", lte: 47 }), { "enemy.dx": 3 })).toBe(false)
  })
  it("lt and gt are strict", () => {
    expect(evaluateWhen(ok({ field: "x", lt: 3 }), { x: 2 })).toBe(true)
    expect(evaluateWhen(ok({ field: "x", lt: 3 }), { x: 3 })).toBe(false)
    expect(evaluateWhen(ok({ field: "x", gt: 3 }), { x: 4 })).toBe(true)
    expect(evaluateWhen(ok({ field: "x", gt: 3 }), { x: 3 })).toBe(false)
  })
  it("a missing field never matches a positive comparison", () => {
    for (const leaf of [{ eq: 1 }, { neq: 1 }, { gte: 1 }, { lte: 1 }, { lt: 1 }, { gt: 1 }, { contains: 1 }]) {
      expect(evaluateWhen(ok({ field: "a.b", ...leaf }), {})).toBe(false)
    }
  })
  it("lt/gt reject non-numbers and NaN", () => {
    expect(evaluateWhen(ok({ field: "x", lt: 3 }), { x: "2" })).toBe(false)
    expect(evaluateWhen(ok({ field: "x", gt: 3 }), { x: Number.NaN })).toBe(false)
  })
  it("not keeps its meaning: true around a comparison on a missing field", () => {
    expect(evaluateWhen(ok({ not: { field: "x", gte: 1 } }), {})).toBe(true)
  })
})
