import { describe, expect, it } from "vitest"

import { parseRulesBlock } from "../parse.js"
import { resolvePolicy } from "../resolve.js"
import type { AgentIdentity, PolicyCall, RulesInput, Verdict } from "../types.js"

const SEND = "app:crm/send_mail"
const agent: AgentIdentity = { operator: "operator:drafter" }
const boss: AgentIdentity = { operator: "operator:boss" }
const OTHER = "app:crm/read_thread"

type Copy = "sealed" | "unsealed"
const rulesOf = (block: unknown, copy: Copy): RulesInput =>
  copy === "sealed" ? { sealed: parseRulesBlock(block), unsealed: { state: "absent" } } : { sealed: { state: "absent" }, unsealed: parseRulesBlock(block) }

const run = (rules: RulesInput, launchers: AgentIdentity[], target = SEND) => {
  const call: PolicyCall = { target }
  return resolvePolicy({ agent, launchers, rules, call })
}

// The launcher writes a rule, the agent has a layer of its own (or not) that says nothing about the call.
const launcherBlock = (verdict: Verdict | "star-ask", ownLayer: boolean) => ({
  ...(verdict === "star-ask" ? { defaults: { "*": "ask" } } : {}),
  agents: {
    boss: verdict === "star-ask" ? {} : { rules: { [SEND]: verdict } },
    ...(ownLayer ? { drafter: { rules: { "app:crm/read_*": "allow" } } } : {}),
  },
})

describe("a written answer wins over an implied one of the same rank", () => {
  for (const copy of ["sealed", "unsealed"] as const) {
    for (const ownLayer of [false, true]) {
      it(`launcher ask, ${copy}, agent ${ownLayer ? "with" : "without"} a layer of its own`, () => {
        const r = run(rulesOf(launcherBlock("ask", ownLayer), copy), [boss])
        expect(r.verdict).toBe("ask")
        expect(r.impliedDefault).toBeUndefined()
        expect(r.ruleIds).toEqual(["boss:app:crm/send_mail"])
        expect(r.origin.kind).not.toBe("star")
      })
      it(`launcher deny, ${copy}, agent ${ownLayer ? "with" : "without"} a layer of its own`, () => {
        const r = run(rulesOf(launcherBlock("deny", ownLayer), copy), [boss])
        expect(r.verdict).toBe("deny")
        expect(r.ruleIds).toEqual(["boss:app:crm/send_mail"])
      })
      if (copy === "sealed") it(`written star ask, ${copy}, agent ${ownLayer ? "with" : "without"} a layer of its own`, () => {
        const r = run(rulesOf(launcherBlock("star-ask", ownLayer), copy), [boss], OTHER)
        expect(r.verdict).toBe("ask")
        expect(r.impliedDefault).toBeUndefined()
      })
    }
  }

  it("a call nothing names stays implied (the path), launcher or not", () => {
    for (const ownLayer of [false, true]) {
      const r = run(rulesOf({ agents: { boss: { rules: { [SEND]: "ask" } }, ...(ownLayer ? { drafter: { rules: { "app:crm/read_*": "allow" } } } : {}) } }, "sealed"), [boss], "app:crm/other")
      expect(r.impliedDefault).toBe(true)
    }
  })

  it("between two written answers of the same rank the nearest still wins", () => {
    const rules = rulesOf({ agents: { drafter: { rules: { [SEND]: { decision: "ask", approver: ["owner"], timeoutMs: 1000 } } }, boss: { rules: { [SEND]: { decision: "ask", timeoutMs: 5000 } } } } }, "sealed")
    const r = run(rules, [boss])
    expect(r.verdict).toBe("ask")
    expect(r.timeoutMs).toBe(1000)
  })

  it("an unsealed ask is not lost to the implied ask of the sealed copy", () => {
    const rules: RulesInput = { sealed: parseRulesBlock({ agents: { drafter: {} } }), unsealed: parseRulesBlock({ agents: { drafter: { rules: { [SEND]: "ask" } } } }) }
    const r = run(rules, [])
    expect(r.verdict).toBe("ask")
    expect(r.ruleIds).toEqual(["drafter:app:crm/send_mail"])
    expect(r.impliedDefault).toBeUndefined()
  })

  it("a sealed written ask keeps the answer against an unsealed ask of the same rank", () => {
    const rules: RulesInput = { sealed: parseRulesBlock({ agents: { drafter: { rules: { [SEND]: "ask" } } } }), unsealed: parseRulesBlock({ agents: { drafter: { rules: { [SEND]: "ask" } } } }) }
    expect(run(rules, []).source).toBe("sealed")
  })

  it("an agent that cannot be named: a written ask of any layer is not lost to the implied one", () => {
    const rules = rulesOf({ agents: { boss: { rules: { [SEND]: "ask" } } } }, "sealed")
    const r = resolvePolicy({ agent: {}, launchers: [], rules, call: { target: SEND } })
    expect(r.verdict).toBe("ask")
    expect(r.ruleIds).toEqual(["boss:app:crm/send_mail"])
  })
})

describe("several subjects: an implied answer and a written ask", () => {
  const rules = rulesOf({ defaults: { rules: { [SEND]: "ask" } } }, "sealed")
  for (const order of ["implied first", "written first"] as const) {
    it(`origin and ruleIds name the written rule, ${order}`, () => {
      const subjects = order === "implied first" ? [{ target: "app:crm/other" }, { target: SEND }] : [{ target: SEND }, { target: "app:crm/other" }]
      const [head, ...rest] = subjects
      const r = resolvePolicy({ agent, launchers: [], rules, call: { ...head!, subjects: rest } })
      expect(r.verdict).toBe("ask")
      expect(r.impliedDefault).toBeUndefined()
      expect(r.ruleIds).toEqual(["defaults:app:crm/send_mail"])
      expect(r.origin.kind).not.toBe("star")
      expect(r.rule).toBe("defaults:app:crm/send_mail")
    })
  }
})
