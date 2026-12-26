import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { translateRules } from "../harness-translate/index.js"
import { diffRules } from "../rules-change/diff.js"
import { applyGesture, type Gesture } from "../rules-draft/gesture.js"
import { createHumanProof } from "../rules/human-proof.js"
import { parseRulesBlock } from "../rules/parse.js"
import { sealRules } from "../rules/seal.js"
import { loadRulesInput } from "../rules/source.js"
import { rulesView } from "../rules/view.js"

const BASH = "harness:claude-code/Bash"
const when = { field: "git.branch", eq: "main" }
const list = [{ decision: "allow", when }, "ask"]
const block = { defaults: { rules: { [BASH]: list } } }
const unreadable = { defaults: { rules: { [BASH]: [{ decision: "allow", when: { field: "git.remote", eq: "x" } }] } } }

describe("a conditional rule in the other copies of the rules", () => {
  it.each(["allow", "notify", "ask", "deny"])("a harness gets a question for a conditional %s", decision => {
    const rules = { defaults: { rules: { [BASH]: [{ decision, when }] } } }
    const t = translateRules({ harness: "claude-code", agent: { operator: "operator:shipper" }, rules: { sealed: parseRulesBlock(rules), unsealed: { state: "absent" } } })
    expect(t.entries.map(e => [e.text, e.verdict])).toEqual([["Bash", "ask"]])
  })

  it.each(["set", "remove"] as const)("a %s gesture leaves a list alone", kind => {
    const common = { layer: { kind: "defaults" }, target: BASH } as const
    const gesture: Gesture = kind === "set" ? { kind, ...common, verdict: "allow" } : { kind, ...common }
    expect(applyGesture(block, gesture)).toMatchObject({ ok: false, code: "invalid_rule" })
  })

  it("a gesture on another pattern keeps the list whole", () => {
    const made = applyGesture(block, { kind: "set", layer: { kind: "defaults" }, target: "app:tickets/label", verdict: "ask" })
    expect(made).toMatchObject({ ok: true, block: { defaults: { rules: { [BASH]: list } } } })
  })

  it("a changed list is shown whole and read as able to loosen", () => {
    const diff = diffRules({ defaults: { rules: { [BASH]: "deny" } } }, block)
    expect(diff.loosens).toHaveLength(1)
    expect(diff.loosens[0]).toContain("git.branch")
    expect(diff.tightens).toEqual([])
  })

  it("reports a rule that cannot be read once, and shows it in the view", () => {
    const bad = { defaults: { rules: { [BASH]: ["allow", "allow"] } } }
    const input = loadRulesInput({ approvals: { rules: bad } }, "/nonexistent", { kind: "absent" })
    expect(input.reports?.filter(r => r.code === "rule_rejected")).toHaveLength(1)
    const view = rulesView({ loaded: { input, sealMissing: false }, seal: { kind: "absent" } })
    expect(view.handWritten).toMatchObject({ state: "rules", rules: [{ rejected: expect.any(String) }, { rejected: expect.any(String) }] })
  })

  it("a block with a rule that cannot be read is not sealed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rules-conditions-"))
    try {
      const proof = createHumanProof({ channel: "test", actor: "owner", decidedAt: "2026-01-01T00:00:00.000Z" })
      await expect(sealRules(dir, unreadable, proof)).rejects.toMatchObject({ code: "unreadable_rules" })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
