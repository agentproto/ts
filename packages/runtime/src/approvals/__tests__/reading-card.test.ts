/**
 * The request a rule opens on the command a part really runs says which command made the rule play, and the daemon line for it is masked like any preview.
 */
import { describe, expect, it } from "vitest"

import { createCallGate } from "../call-gate/gate.js"
import { buildReadableCard } from "../readable-card.js"
import { readingText } from "../reading-text.js"
import { parseRulesBlock } from "../rules/parse.js"
import type { RulesInput } from "../rules/types.js"

const SH = "agentproto/shell"
const rules: RulesInput = { sealed: parseRulesBlock({ defaults: { "*": "allow", rules: { [`${SH}(deploy *)`]: "ask" } } }), unsealed: { state: "absent" } }
const gate = createCallGate({
  loadRules: async () => ({ input: rules, sealMissing: false }),
  chainOf: () => ({ agent: { operator: "operator:writer" }, launchers: [] }),
  attestedOperatorOf: () => undefined,
  findApprovalForCall: () => undefined,
})
const check = (matchString: string) => gate.check({ site: "harness", target: SH, shell: true, matchString, payload: { command: matchString }, sessionId: "sess_x" })

describe("the request opened by a rule on a read command", () => {
  it("carries the command that made the rule play", async () => {
    const d = await check("sudo -u ops deploy prod")
    expect(d.kind).toBe("ask")
    expect(d.kind === "ask" ? d.open.facts.reading : undefined).toEqual({ text: "deploy prod", doubtful: false, via: "sudo" })
  })
  it("carries nothing when the rule played on the text as written", async () => {
    const d = await check("deploy prod")
    expect(d.kind === "ask" ? d.open.facts.reading : "no ask").toBeUndefined()
  })
  it("the text names the command, how it was reached and the doubt", () => {
    expect(readingText({ text: "deploy prod", doubtful: false, via: "sudo" })).toBe("`deploy prod` (through sudo)")
    expect(readingText({ text: "deploy prod", doubtful: true, via: "" })).toContain("could not be read with certainty, so a person decides")
  })
  it("a long command is cut and says its true length", () => {
    const t = readingText({ text: `deploy ${"x".repeat(900)}`, doubtful: false, via: "" })
    expect(t.length).toBeLessThan(300)
    expect(t).toContain("(907 chars)")
  })
  it("the card shows it as one of the daemon's own lines", () => {
    const card = buildReadableCard({ title: "Approve", category: "tool", categoryVerified: true, requester: { sessionId: "sess_x" }, readAs: readingText({ text: "deploy prod", doubtful: false, via: "sudo" }) })
    expect(card.sections.find(s => s.title === "Read as")?.text).toBe("`deploy prod` (through sudo)")
    expect(buildReadableCard({ title: "Approve", category: "tool", categoryVerified: true, requester: { sessionId: "sess_x" } }).sections.some(s => s.title === "Read as")).toBe(false)
  })
})
