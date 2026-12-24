/**
 * A call whose input cannot be read (an OpenCode `execute` fetch: the address is inside the program) is read as a doubtful call: a rule on a field
 * of its input may apply, so the answer is at least a question; a `deny` that it cannot read becomes a question, never a refusal.
 */
import { describe, expect, it } from "vitest"
import { parseRulesBlock } from "../rules/parse.js"
import { resolvePolicy } from "../rules/resolve.js"

const T = "harness:opencode/webfetch"
const decide = (rules: Record<string, unknown>, call: Record<string, unknown>) =>
  resolvePolicy({ agent: {}, rules: { sealed: parseRulesBlock({ defaults: { rules } }), unsealed: { state: "absent" } }, call: { target: T, ...call } as never })
const FIELD = `${T}[url=http://x.test/]`

describe("a call whose input is unknown", () => {
  it("a field rule that asks makes it ask (a call with a known input that differs is left alone)", () => {
    const r = decide({ [FIELD]: "ask" }, { inputUnknown: true })
    expect(r.verdict).toBe("ask")
    expect(r.reason).not.toBe("no-rule")
    expect(r.ruleIds).toHaveLength(1)
    expect(decide({ [FIELD]: "ask" }, { input: { url: "http://other.test/" } }).ruleIds).toEqual([])
  })

  it("a field rule that denies makes it ask, never refuse", () => {
    const r = decide({ [FIELD]: "deny" }, { inputUnknown: true })
    expect(r.verdict).toBe("ask")
    expect(r.ruleIds).toHaveLength(1)
    expect(r.final).not.toBe(true)
    expect(decide({ [FIELD]: "deny" }, { input: { url: "http://x.test/" } }).verdict).toBe("deny")
  })

  it("a rule on the whole tool is read as it always was: deny still refuses", () => {
    expect(decide({ [T]: "deny" }, { inputUnknown: true }).verdict).toBe("deny")
  })

  it("a field `allow` never loosens it", () => {
    expect(decide({ [FIELD]: "allow", [T]: "ask" }, { inputUnknown: true }).verdict).toBe("ask")
    expect(decide({ [FIELD]: "allow" }, { inputUnknown: true }).verdict).not.toBe("allow")
  })

  it("no rule on the tool: unchanged", () => {
    expect(decide({ "harness:opencode/shell": "deny" }, { inputUnknown: true }).ruleIds).toEqual([])
  })
})
