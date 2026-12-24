/**
 * The request a rule opens on the command a part really runs says which command made the rule play, and the daemon line for it is masked like any preview.
 */
import { describe, expect, it } from "vitest"

import { explainPolicy } from "../rules/explain.js"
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

  describe("the command is shown on one line, without control, format or direction characters", () => {
    const dirty = "deploy\nprod\u202Eevil\u200B\u0007 now"
    it("in the text", () => {
      const t = readingText({ text: dirty, doubtful: false, via: "" })
      expect(t).toBe("`deploy prodevil now`")
      expect(t).not.toMatch(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/)
    })
    it("cleaned first, then masked, then cut: a secret cut in two by a hidden character is still hidden", () => {
      const token = "tok_abcdef1234567890SECRETVALUE"
      const t = readingText({ text: `deploy -H "Authorization: Bearer ${token.slice(0, 10)}\u200B${token.slice(10)}"`, doubtful: false, via: "" })
      expect(t).not.toContain(token.slice(0, 10))
    })
    it("on the card and in the explanation of a policy", () => {
      const card = buildReadableCard({ title: "Approve", category: "tool", categoryVerified: true, requester: { sessionId: "sess_x" }, readAs: readingText({ text: dirty, doubtful: false, via: "" }) })
      expect(card.sections.find(s => s.title === "Read as")?.text).toBe("`deploy prodevil now`")
      const e = explainPolicy({ agent: { operator: "operator:writer" }, rules, call: { target: SH, shell: true, matchString: `sudo ${dirty}` } })
      expect(JSON.stringify(e)).not.toMatch(/\\u202e|\\u200b|\\u0007/i)
    })
  })

  describe("a secret pushed to the edge of what is scanned is not shown in part", () => {
    const token = "tok_abcdef1234567890SECRETVALUE"
    const secret = `Bearer ${token}`
    it.each([
      ["invisible characters", "\u200B"],
      ["spaces", " "],
      ["newlines", "\n"],
    ])("padded with %s", (_name, pad) => {
      for (const n of [1_990, 2_000, 2_010, 4_000, 10_000]) {
        const shown = readingText({ text: `deploy ${pad.repeat(n)}-H "Authorization: ${secret}"`, doubtful: false, via: "" })
        expect(shown, `${n}`).not.toContain(token.slice(0, 8))
        expect(shown, `${n}`).not.toContain("Bearer tok")
      }
    })
    it("a secret that starts in what is shown and runs on past the scan is hidden whole", () => {
      const shown = readingText({ text: `deploy Bearer ${"a".repeat(6_000)}`, doubtful: false, via: "" })
      expect(shown).not.toContain("aaaaaaaa")
    })
    it("a line of 1 MiB of invisible characters is cleaned in bounded time", () => {
      const start = Date.now()
      const shown = readingText({ text: `deploy ${"\u200B".repeat(1_048_576)} ${secret}`, doubtful: false, via: "" })
      expect(Date.now() - start).toBeLessThan(2_000)
      expect(shown).not.toContain(token)
    })
  })

  describe("a secret in the command is hidden before anything is shown or cut", () => {
    const token = "tok_abcdef1234567890SECRETVALUE"
    const line = `deploy prod -H "Authorization: Bearer ${token}"`
    it("in the text", () => {
      expect(readingText({ text: line, doubtful: false, via: "sudo" })).not.toContain(token)
      expect(readingText({ text: line, doubtful: false, via: "sudo" })).toContain("[redacted]")
    })
    it("a secret that a cut would split is not left half shown", () => {
      const long = `deploy ${"a ".repeat(95)}Bearer ${token}`
      const t = readingText({ text: long, doubtful: false, via: "" })
      expect(t).not.toContain("Bearer")
      expect(t).not.toContain(token.slice(0, 8))
    })
    it("on the card", () => {
      const card = buildReadableCard({ title: "Approve", category: "tool", categoryVerified: true, requester: { sessionId: "sess_x" }, readAs: readingText({ text: line, doubtful: false, via: "" }) })
      expect(JSON.stringify(card)).not.toContain(token)
    })
    it("in the explanation of a policy, in the sentence and in policy.reading", () => {
      const e = explainPolicy({ agent: { operator: "operator:writer" }, rules, call: { target: SH, shell: true, matchString: `sudo ${line}` } })
      expect(e.policy.reading).toBeDefined()
      expect(JSON.stringify(e)).not.toContain(token)
    })
  })
})
