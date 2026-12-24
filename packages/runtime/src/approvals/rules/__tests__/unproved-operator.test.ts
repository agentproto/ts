import { describe, expect, it } from "vitest"

import { parseRulesBlock } from "../parse.js"
import { resolvePolicy } from "../resolve.js"
import type { PolicyCall, RulesInput } from "../types.js"

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const proved = { operator: "operator:drafter" }
const unproved = { operator: "operator:drafter", unproved: true as const }
const call = (target: string): PolicyCall => ({ target })

const rules = sealed({
  defaults: { rules: { "app:inherited/ask": "ask", "app:inherited/deny": "deny", "app:inherited/open": "allow" } },
  agents: {
    drafter: {
      rules: {
        "app:own/open": "allow",
        "app:own/ask": "ask",
        "app:own/deny": "deny",
        "app:inherited/ask": "allow",
        "app:inherited/deny": "allow",
      },
    },
  },
})

describe("an agent whose operator was not proved at launch", () => {
  it("keeps the allow it wrote for itself when the operator was proved", () => {
    expect(resolvePolicy({ agent: proved, rules, call: call("app:own/open") })).toMatchObject({ verdict: "allow" })
  })

  it("loses that allow: the rules go on as if it had not been written", () => {
    const r = resolvePolicy({ agent: unproved, rules, call: call("app:own/open") })
    expect(r.verdict).toBe("ask")
    expect(r.ignoredOwnAllow).toEqual(["drafter:app:own/open"])
  })

  it("an allow of its own over an inherited ask or deny falls back to the inherited rule", () => {
    expect(resolvePolicy({ agent: unproved, rules, call: call("app:inherited/ask") })).toMatchObject({ verdict: "ask", ignoredOwnAllow: ["drafter:app:inherited/ask"] })
    expect(resolvePolicy({ agent: unproved, rules, call: call("app:inherited/deny") })).toMatchObject({ verdict: "deny", ignoredOwnAllow: ["drafter:app:inherited/deny"] })
  })

  it("keeps its own ask and deny, and the allow it inherits", () => {
    expect(resolvePolicy({ agent: unproved, rules, call: call("app:own/ask") }).verdict).toBe("ask")
    expect(resolvePolicy({ agent: unproved, rules, call: call("app:own/deny") }).verdict).toBe("deny")
    const open = resolvePolicy({ agent: unproved, rules, call: call("app:inherited/open") })
    expect(open.verdict).toBe("allow")
    expect(open.ignoredOwnAllow).toBeUndefined()
  })

  it("a star allow of its own is ignored too, and named", () => {
    const star = sealed({ agents: { drafter: { rules: { "*": "allow" } } } })
    expect(resolvePolicy({ agent: proved, rules: star, call: call("app:x/y") }).verdict).toBe("allow")
    const r = resolvePolicy({ agent: unproved, rules: star, call: call("app:x/y") })
    expect(r.verdict).toBe("ask")
    expect(r.ignoredOwnAllow).toEqual(["drafter:*"])
  })

  it("reads exactly as the same rules with the agent's own allow removed", () => {
    const without = sealed({
      defaults: { rules: { "app:inherited/ask": "ask", "app:inherited/deny": "deny", "app:inherited/open": "allow" } },
      agents: { drafter: { rules: { "app:own/ask": "ask", "app:own/deny": "deny" } } },
    })
    for (const target of ["app:own/open", "app:own/ask", "app:own/deny", "app:inherited/ask", "app:inherited/deny", "app:inherited/open", "app:unknown/tool"]) {
      const a = resolvePolicy({ agent: unproved, rules, call: call(target) })
      const b = resolvePolicy({ agent: proved, rules: without, call: call(target) })
      expect(a.verdict, target).toBe(b.verdict)
      expect(a.responders, target).toEqual(b.responders)
    }
  })

  it("a layer extended by the agent keeps its allow: only the agent's own layer is read as unwritten", () => {
    const extended = sealed({
      agents: { team: { rules: { "app:team/tool": "allow" } }, drafter: { extends: "team", rules: { "app:own/open": "allow" } } },
    })
    expect(resolvePolicy({ agent: unproved, rules: extended, call: call("app:team/tool") }).verdict).toBe("allow")
    expect(resolvePolicy({ agent: unproved, rules: extended, call: call("app:own/open") }).verdict).toBe("ask")
  })
})
