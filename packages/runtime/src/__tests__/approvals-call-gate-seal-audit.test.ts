/**
 * The seal against the REAL audit log: no simulation of the journal. A sealed change leaves `approval.rule_changed`
 * in `audit/audit-log.jsonl`, and a seal that vanished afterwards makes the daemon's gate ask the owner.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createDaemonCallGate } from "../approvals/call-gate/daemon.js"
import { journalHasRuleChange } from "../approvals/call-gate/journal.js"
import { createHumanProof } from "../approvals/rules/human-proof.js"
import { RULES_SEAL_FILE, readRulesSeal, sealRules } from "../approvals/rules/seal.js"

const TARGET = "app:crm/merge"
const BLOCK = { defaults: { rules: { [TARGET]: "allow" } } }
let dir: string
let configPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seal-audit-"))
  configPath = join(dir, "config.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const gate = () => createDaemonCallGate({ registry: { get: () => ({ operator: "operator:writer" }) } as never, findApprovalForCall: () => undefined, stateDir: dir, configPath, log: () => {} })
const call = { site: "daemon" as const, target: TARGET, sessionId: "sess_w", payload: {} }

describe("a sealed change in the real audit log", () => {
  it("is written as approval.rule_changed and found again by the journal reader", async () => {
    await sealRules(dir, BLOCK, createHumanProof({ channel: "web_click", actor: "owner", decidedAt: new Date().toISOString() }))
    const lines = readFileSync(join(dir, "audit", "audit-log.jsonl"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as { action: string })
    expect(lines.map(l => l.action)).toContain("approval.rule_changed")
    expect(journalHasRuleChange(dir)).toBe(true)
  })

  it("a seal that vanished while the journal records one asks the owner, where it passed before", async () => {
    await sealRules(dir, BLOCK, createHumanProof({ channel: "web_click", actor: "owner", decidedAt: new Date().toISOString() }))
    writeFileSync(configPath, JSON.stringify({ version: 1, approvals: { rules: BLOCK } }))
    expect((await gate().check(call)).kind).toBe("pass")
    rmSync(join(dir, RULES_SEAL_FILE))
    expect(readRulesSeal(dir).kind).toBe("absent")
    const after = await gate().check(call)
    expect(after.kind).toBe("ask")
    expect(after.kind === "ask" && after.open.facts.responders).toEqual([{ who: "owner" }])
    expect(after.reports.map(r => r.code)).toContain("seal_missing")
  })
})

describe("a seal that cannot be read", () => {
  const sealThenBreak = async (write: (path: string) => void) => {
    await sealRules(dir, BLOCK, createHumanProof({ channel: "web_click", actor: "owner", decidedAt: new Date().toISOString() }))
    writeFileSync(configPath, JSON.stringify({ version: 1, approvals: { rules: BLOCK } }))
    write(join(dir, RULES_SEAL_FILE))
  }
  const cases: Array<[string, (path: string) => void]> = [
    ["unreadable JSON", path => writeFileSync(path, "{ not json")],
    ["a missing field", path => writeFileSync(path, JSON.stringify({ version: 1 }))],
    ["a block that does not match its hash", path => { const raw = JSON.parse(readFileSync(path, "utf8")) as { block: { defaults: { rules: Record<string, string> } } }; raw.block.defaults.rules[TARGET] = "deny"; writeFileSync(path, JSON.stringify(raw)) }],
  ]
  for (const [name, write] of cases) {
    it(`${name}: the owner is asked, with a seal_corrupt report of its own`, async () => {
      await sealThenBreak(write)
      expect(readRulesSeal(dir).kind).toBe("corrupt")
      const g = await gate().check(call)
      expect(g.kind).toBe("ask")
      expect(g.kind === "ask" && g.open.facts.responders).toEqual([{ who: "owner" }])
      expect(g.reports.map(r => r.code)).toContain("seal_corrupt")
      expect(g.reports.map(r => r.code)).not.toContain("seal_missing")
    })
  }

  it("a corrupt seal with no trace in the journal still asks; a refusal stays a refusal", async () => {
    await sealThenBreak(path => writeFileSync(path, "{ not json"))
    rmSync(join(dir, "audit"), { recursive: true, force: true })
    expect(journalHasRuleChange(dir)).toBe(false)
    expect((await gate().check(call)).kind).toBe("ask")
    const denied = createDaemonCallGate({ registry: { get: () => ({ operator: "operator:writer" }) } as never, findApprovalForCall: () => undefined, stateDir: dir, configPath, log: () => {} })
    writeFileSync(configPath, JSON.stringify({ version: 1, approvals: { rules: { defaults: { rules: { [TARGET]: "deny" } } } } }))
    expect((await denied.check(call)).kind).toBe("refuse")
  })
})
