import { describe, expect, it } from "vitest"
import { parseRulesBlock } from "../rules/parse.js"
import { translateRules } from "../harness-translate/index.js"

const H = "harness:opencode/"
const run = (rules: Record<string, unknown>) =>
  translateRules({ harness: "opencode", agent: { operator: "operator:drafter" }, rules: { sealed: parseRulesBlock({ defaults: { rules } }), unsealed: { state: "absent" } } })
const NO = { decision: "deny", exception: "none" }
const lines = (t: ReturnType<typeof run>) => t.entries.map(e => e.text)

describe("a rule becomes an ask line OpenCode can spell: its own tool name, never a pattern", () => {
  it.each(["shell", "write", "edit", "webfetch", "read", "glob", "grep", "websearch"])("the verified tool %s is asked by its name", name => {
    expect(lines(run({ [`${H}${name}`]: NO }))).toEqual([name])
  })

  it("a rule on a command, a path or an address asks its whole tool (a wrapper escapes a pattern), and says so", () => {
    const t = run({ [`${H}shell(rm *)`]: NO, [`${H}webfetch[url=http://x.test/]`]: NO })
    expect(lines(t)).toEqual(["shell", "webfetch"])
    expect(t.untranslatable.map(u => u.reason).sort()).toEqual(["field_pattern", "glob_not_expressible"])
    expect(t.retainByRules).toBe(true)
  })

  it("a tool name that is not verified asks every tool, and says so", () => {
    const t = run({ [`${H}skill`]: NO })
    expect(lines(t)).toEqual(["*"])
    expect(t.untranslatable[0]).toMatchObject({ coveredBy: "*" })
  })

  it("a prefix (a server's tools) asks every tool", () => {
    expect(lines(run({ [`${H}srv_*`]: "ask" }))).toEqual(["*"])
  })

  it("a lone allow gives nothing, and Claude Code's names are not written for OpenCode", () => {
    expect(lines(run({ [`${H}shell`]: "allow" }))).toEqual([])
    expect(lines(run({ "harness:claude-code/Bash": NO }))).toEqual([])
  })
})

describe("the tool doc lists the names the translator writes", () => {
  it("every verified name appears in the OpenCode coverage pitfall of session_capabilities", async () => {
    const { sessionObserveToolDoc } = await import("../../tool-docs/session-observe.js")
    const text = JSON.stringify(sessionObserveToolDoc)
    const { OPENCODE_VERIFIED_KEYS } = await import("../harness-translate/opencode.js")
    expect(OPENCODE_VERIFIED_KEYS).toHaveLength(8)
    expect(text).toContain("Lines are written by name for ")
    for (const name of OPENCODE_VERIFIED_KEYS) expect(text).toContain(`\`${name}\``)
  })
})
