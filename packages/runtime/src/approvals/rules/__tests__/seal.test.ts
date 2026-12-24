import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const audit = vi.hoisted(() => [] as unknown[])
vi.mock("@agentproto/governance-engine", () => ({
  recordAuditEvent: async (_cfg: unknown, event: unknown) => { audit.push(event) },
}))

import { createHumanProof } from "../human-proof.js"
import * as barrel from "../index.js"
import { RULES_SEAL_FILE, hashRulesBlock, readRulesSeal, sealRules, SealRefused } from "../seal.js"
import { loadRulesInput } from "../source.js"
import { resolvePolicy } from "../resolve.js"

const SEND = "app:crm/send_mail"
const sealedBlock = { defaults: { "*": "allow", rules: { "app:crm/*": { decision: "deny", exception: ["owner"] } } } }
const proof = () => createHumanProof({ channel: "ui_card", actor: "owner", decidedAt: "2026-12-23T10:00:00.000Z" })
const decide = (dir: string, config: object | undefined, target = SEND, operator = "operator:drafter") =>
  resolvePolicy({ agent: { operator }, rules: loadRulesInput(config, dir), call: { target } })

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rules-seal-")) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe("sealing", () => {
  it("takes only a witness minted by the engine", async () => {
    const forged = { channel: "ui_card", actor: "owner", decidedAt: "x" } as never
    await expect(sealRules(dir, sealedBlock, forged)).rejects.toMatchObject({ code: "not_human_proof" })
    expect(readRulesSeal(dir).kind).toBe("absent")
  })
  it("never builds the witness from the public barrel", () => {
    expect(Object.keys(barrel)).not.toContain("createHumanProof")
    expect(Object.keys(barrel)).not.toContain("isHumanProof")
  })
  it("refuses a block nobody can read", async () => {
    await expect(sealRules(dir, { defaults: { rulez: 1 } }, proof())).rejects.toBeInstanceOf(SealRefused)
  })
  it("stores the exact block, hash, author, channel and date", async () => {
    const seal = await sealRules(dir, sealedBlock, proof(), () => new Date("2026-12-23T10:00:01.000Z"))
    expect(seal).toMatchObject({ block: sealedBlock, hash: hashRulesBlock(sealedBlock), author: "owner", channel: "ui_card", sealedAt: "2026-12-23T10:00:01.000Z" })
    expect(readRulesSeal(dir)).toEqual({ kind: "ok", seal })
    expect(audit.at(-1)).toMatchObject({ action: "approval.rule_changed", actorId: "owner", payload: { channel: "ui_card", hash: seal.hash } })
  })
})

describe("the sealed copy decides", () => {
  it("deleting the sealed deny from the file loosens nothing, and says so", async () => {
    await sealRules(dir, sealedBlock, proof())
    const input = loadRulesInput({ approvals: {} }, dir)
    expect(input.reports?.map(r => r.code)).toEqual(["unsealed_change"])
    expect(decide(dir, { approvals: {} })).toMatchObject({ verdict: "deny", source: "sealed" })
    expect(decide(dir, { approvals: { rules: { defaults: { rules: { "app:crm/*": "allow", [SEND]: "allow" } } } } }).verdict).toBe("deny")
  })
  it("an identical block in the file is not a change", async () => {
    await sealRules(dir, sealedBlock, proof())
    const input = loadRulesInput({ approvals: { rules: { defaults: sealedBlock.defaults } } }, dir)
    expect(input.reports).toEqual([])
    expect(input.unsealed.state).toBe("absent")
  })
  it("a seal whose block was edited is corrupt and not trusted", async () => {
    await sealRules(dir, sealedBlock, proof())
    const path = join(dir, RULES_SEAL_FILE)
    const raw = JSON.parse(readFileSync(path, "utf8")) as { block: { defaults: { "*": string } } }
    raw.block.defaults["*"] = "deny"
    writeFileSync(path, JSON.stringify(raw))
    expect(readRulesSeal(dir).kind).toBe("corrupt")
    expect(loadRulesInput({}, dir).reports?.[0]?.code).toBe("seal_corrupt")
    expect(decide(dir, {}).source).toBe("current-path")
  })
  it("a rule written by config_set, HTTP or hand without a seal is reported and only tightens", () => {
    const config = { approvals: { rules: { defaults: { rules: { "app:a/b": "allow", "app:a/c": "ask" } } } } }
    expect(loadRulesInput(config, dir).reports?.[0]?.code).toBe("unsealed_rules")
    expect(decide(dir, config, "app:a/b").source).toBe("current-path")
    expect(decide(dir, config, "app:a/c")).toMatchObject({ verdict: "ask", source: "unsealed-stricter" })
  })
  it("no block and no seal: nothing changes", () => {
    const input = loadRulesInput({ tools: { modes: { "app:a/b": { mode: "approve" } } } }, dir)
    expect(input.reports).toEqual([])
    expect(decide(dir, {}, "app:a/b")).toMatchObject({ verdict: undefined, source: "current-path" })
  })
  it("reads tools.modes into the sealed rules only", async () => {
    await sealRules(dir, { defaults: {} }, proof())
    expect(decide(dir, { tools: { modes: { "app:a/b": { mode: "approve" } } } }, "app:a/b")).toMatchObject({ verdict: "ask", source: "sealed" })
  })
  it("does not read an inherited property of the configuration", () => {
    const polluted = Object.create({ approvals: { rules: { defaults: { rules: { "app:a/b": "deny" } } } } })
    expect(decide(dir, polluted, "app:a/b").source).toBe("current-path")
  })
})

describe("rules of a space this reader does not know", () => {
  it("are reported for the sealed copy and for the unsealed block, and never applied", async () => {
    const block = { defaults: { "*": "allow", rules: { "zzz:thing/x": "deny" } } }
    await sealRules(dir, block, proof())
    const sealedInput = loadRulesInput({ approvals: { rules: block } }, dir)
    expect(sealedInput.reports?.filter(r => r.code === "rule_not_understood")).toHaveLength(1)
    expect(sealedInput.reports?.[0]?.message).toContain("sealed")
    const unsealedInput = loadRulesInput({ approvals: { rules: { defaults: { rules: { "zzz:other/y": "deny" } } } } }, dir)
    const messages = unsealedInput.reports?.filter(r => r.code === "rule_not_understood").map(r => r.message) ?? []
    expect(messages.some(m => m.includes("sealed rule") && m.includes("zzz:thing/x"))).toBe(true)
    expect(messages.some(m => m.includes("unsealed rule") && m.includes("zzz:other/y"))).toBe(true)
    expect(decide(dir, { approvals: { rules: block } }, "app:a/b").verdict).toBe("allow")
  })
})

describe("older settings of an unknown space", () => {
  it("are reported like any other rule kept and not applied", async () => {
    await sealRules(dir, { defaults: {} }, proof())
    const input = loadRulesInput({ tools: { modes: { "zzz:thing/x": { mode: "approve" } } } }, dir)
    const report = input.reports?.find(r => r.code === "rule_not_understood")
    expect(report?.message).toContain("zzz:thing/x")
  })
})
