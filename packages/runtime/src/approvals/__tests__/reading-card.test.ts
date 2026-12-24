/**
 * The request a rule opens on the command a part really runs says which command made the rule play, and the daemon line for it is masked like any preview.
 */
import { describe, expect, it } from "vitest"

import { createCallGate } from "../call-gate/gate.js"
import { readingLine } from "../call-gate/harness.js"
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
    expect(d.kind === "ask" ? d.reading : undefined).toEqual({ text: "deploy prod", doubtful: false, via: "sudo" })
  })
  it("carries nothing when the rule played on the text as written", async () => {
    const d = await check("deploy prod")
    expect(d.kind === "ask" ? d.reading : "no ask").toBeUndefined()
  })
  it("the daemon line names the command, how it was reached and the doubt", () => {
    expect(readingLine({ text: "deploy prod", doubtful: false, via: "sudo" })).toBe("[permission] a rule asked about the command read as `deploy prod` (through sudo)")
    expect(readingLine({ text: "deploy prod", doubtful: true, via: "" })).toContain("could not be read with certainty, so a person decides")
  })
  it("a long command is cut", () => {
    expect(readingLine({ text: `deploy ${"x".repeat(900)}`, doubtful: false, via: "" }).length).toBeLessThan(400)
  })
})
