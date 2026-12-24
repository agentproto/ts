import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@agentproto/governance-engine", () => ({ recordAuditEvent: async () => undefined }))

import { RULES_APPLY_MARKER } from "../../rules-change/apply.js"
import { createHumanProof } from "../../rules/human-proof.js"
import { hashRulesBlock, RULES_SEAL_FILE, sealRules } from "../../rules/seal.js"
import { snapshotOf } from "../../call-gate/rules-read.js"
import { previewForAgent } from "../../rules/view.js"
import { createDraft } from "../create.js"
import { buildDraft, type DraftDeps } from "../draft.js"
import { createDraftStore } from "../store.js"

const proof = () => createHumanProof({ channel: "test", actor: "owner", decidedAt: "2026-12-24T10:00:00.000Z" })
const SEND = "app:crm/send_mail"
const deny = { kind: "set", layer: { kind: "agent", name: "drafter" }, target: SEND, verdict: "deny" }
const OTHER = { agents: { other: { rules: { "app:x/y": "ask" } } } }
const META = { id: "rd_test", owner: "reader-1", now: 1_000, ttlMs: 600_000 }

let dir: string
let deps: DraftDeps
const seal = (block: unknown = OTHER) => sealRules(deps.stateDir, block, proof())
const writeConfig = (config: unknown): void => writeFileSync(deps.configPath, JSON.stringify(config))
const filesOf = (): string[] => readdirSync(dir).sort()
const draftOf = async (raw: unknown) => {
  const r = await buildDraft(deps, raw, META)
  if (!r.ok) throw new Error(`${r.code}: ${r.message}`)
  return r.draft
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rules-draft-"))
  mkdirSync(join(dir, "state"))
  deps = { stateDir: join(dir, "state"), configPath: join(dir, "config.json") }
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe("a draft on sealed rules", () => {
  it("builds the block, the difference and the hashes, and writes nothing", async () => {
    await seal()
    const before = [filesOf(), readdirSync(deps.stateDir)]
    const d = await draftOf(deny)
    expect(d.block).toEqual({ agents: { ...OTHER.agents, drafter: { rules: { [SEND]: "deny" } } } })
    expect(d.hash).toBe(hashRulesBlock(d.block))
    expect(d).toMatchObject({ baseHash: hashRulesBlock(OTHER), copyHash: "none", id: "rd_test", owner: "reader-1", createdAt: 1_000, expiresAt: 601_000 })
    expect(d.changeHash).toMatch(/^[0-9a-f]{64}$/)
    expect(d.diff.tightens).toHaveLength(1)
    expect(d.diffText).toContain("Tightens")
    expect(d.copyDiff).toBeUndefined()
    expect([filesOf(), readdirSync(deps.stateDir)]).toEqual(before)
  })
  it("gives the same change hash for the same change, and another for another", async () => {
    await seal()
    const a = await draftOf(deny)
    expect((await draftOf(deny)).changeHash).toBe(a.changeHash)
    expect((await draftOf({ ...deny, verdict: "ask" })).changeHash).not.toBe(a.changeHash)
  })
})

describe("what the real gate says before and after", () => {
  it("a refusal of a call that was let through says so, for the agent and the tool", async () => {
    await sealRules(deps.stateDir, { defaults: { "*": "allow" } }, proof())
    const d = await draftOf(deny)
    expect(d.preview).toMatchObject({ agent: "operator:drafter", target: SEND, unchanged: false, before: { decision: { kind: "pass" } }, after: { decision: { kind: "refuse" } } })
    expect(d.preview?.because).toContain("now the gate lets the call through")
    expect(d.preview?.because).toContain("after the change it refuses it")
  })
  it("a rule that changes nothing for this agent and tool says why", async () => {
    await sealRules(deps.stateDir, { defaults: { rules: { "app:crm/*": "deny" } } }, proof())
    const d = await draftOf({ ...deny, verdict: "deny" })
    expect(d.preview?.unchanged).toBe(true)
    expect(d.preview?.because).toContain("does not alter the answer")
    expect(d.preview?.because).toContain("app:crm/send_mail")
  })
  it("a wide allow under an agent's own refusal changes nothing for that agent, and the message says so", async () => {
    await sealRules(deps.stateDir, { agents: { drafter: { rules: { [SEND]: "deny" } } } }, proof())
    const d = await draftOf({ kind: "set", layer: { kind: "defaults" }, target: SEND, verdict: "allow", preview: { agent: "drafter", target: SEND } })
    expect(d.preview?.before.decision.kind).toBe("refuse")
    expect(d.preview?.after.decision.kind).toBe("refuse")
    expect(d.preview?.unchanged).toBe(true)
    expect(d.preview?.because).toContain("does not alter the answer")
  })
  it("asks for an agent and a tool when the gesture names none and the pattern covers many", async () => {
    await seal()
    const d = await draftOf({ kind: "set", layer: { kind: "defaults" }, target: "app:crm/*", verdict: "ask" })
    expect(d.preview).toBeUndefined()
    const named = await draftOf({ kind: "set", layer: { kind: "defaults" }, target: "app:crm/*", verdict: "ask", preview: { agent: "drafter", target: SEND } })
    expect(named.preview).toMatchObject({ agent: "operator:drafter", target: SEND })
    expect(named.preview?.after.decision.kind).toBe("ask")
  })
  it("a removed rule is judged as the rest of the rules judge", async () => {
    await sealRules(deps.stateDir, { defaults: { "*": "allow" }, agents: { drafter: { rules: { [SEND]: "deny" } } } }, proof())
    const d = await draftOf({ kind: "remove", layer: { kind: "agent", name: "drafter" }, target: SEND })
    expect(d.preview).toMatchObject({ before: { decision: { kind: "refuse" } }, after: { decision: { kind: "pass" } }, unchanged: false })
    expect(d.diff.loosens).toHaveLength(1)
  })
  it("always says the input and the command are not judged", async () => {
    await seal()
    expect((await draftOf(deny)).notJudged.join(" ")).toContain("not judged")
  })
})

describe("what is shown of a copy that differs", () => {
  it("shows what the configuration holds that the change would overwrite", async () => {
    await sealRules(deps.stateDir, { defaults: { "*": "allow" } }, proof())
    writeConfig({ approvals: { rules: { defaults: { "*": "allow" }, agents: { drafter: { rules: { "app:other/x": "deny" } } } } } })
    const d = await draftOf(deny)
    expect(d.copyHash).not.toBe(d.baseHash)
    expect(d.copyDiff?.loosens.join(" ")).toContain("app:other/x")
  })
})

describe("doubt closes", () => {
  it("refuses a gesture it cannot read, and a block it cannot build", async () => {
    await seal()
    expect(await buildDraft(deps, { kind: "set" }, META)).toMatchObject({ ok: false, code: "invalid_gesture" })
    expect(await buildDraft(deps, { kind: "remove", layer: { kind: "defaults" }, target: "x" }, META)).toMatchObject({ ok: false, code: "no_such_rule" })
    expect(await buildDraft(deps, { ...deny, layer: { kind: "agent", name: "Not An Agent!" } }, META)).toMatchObject({ ok: false, code: "invalid_rule" })
  })
  it("refuses when the configuration cannot be read", async () => {
    writeFileSync(deps.configPath, "{ not json")
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "config_unreadable" })
  })
  it("refuses when the seal cannot be read", async () => {
    writeFileSync(join(deps.stateDir, RULES_SEAL_FILE), "{ not json")
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "seal_corrupt" })
  })
  it("refuses when the seal is gone while the journal keeps the trace of a change", async () => {
    mkdirSync(join(deps.stateDir, "audit"))
    writeFileSync(join(deps.stateDir, "audit", "audit-log.jsonl"), `${JSON.stringify({ action: "approval.rule_changed", entityId: "approvals.rules" })}\n`)
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "seal_missing" })
    // Nothing else was said first: not "nothing is sealed", not "unsealed rules".
    writeConfig({ approvals: { rules: { defaults: { "*": "allow" } } } })
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "seal_missing" })
  })
  it("refuses while a rules write is left half done", async () => {
    writeFileSync(join(deps.stateDir, RULES_APPLY_MARKER), "{}")
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "write_unfinished" })
  })
  it("refuses to seal rules nobody sealed", async () => {
    writeConfig({ approvals: { rules: { defaults: { "*": "allow" } } } })
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "copy_unsealed" })
  })
  it("does not touch the seal or the configuration, whatever the answer", async () => {
    await sealRules(deps.stateDir, { defaults: { "*": "allow" } }, proof())
    writeConfig({ approvals: { rules: { defaults: { "*": "allow" } } } })
    const seal = readFileSync(join(deps.stateDir, RULES_SEAL_FILE), "utf8")
    const config = readFileSync(deps.configPath, "utf8")
    const listing = readdirSync(deps.stateDir)
    await buildDraft(deps, deny, META)
    await buildDraft(deps, { kind: "set" }, META)
    expect(readFileSync(join(deps.stateDir, RULES_SEAL_FILE), "utf8")).toBe(seal)
    expect(readFileSync(deps.configPath, "utf8")).toBe(config)
    expect(readdirSync(deps.stateDir)).toEqual(listing)
  })
})

describe("when nothing is sealed", () => {
  it("makes no draft: a first set of rules is decided whole", async () => {
    const r = await buildDraft(deps, deny, META)
    expect(r).toMatchObject({ ok: false, code: "no_sealed_rules" })
    expect(readdirSync(deps.stateDir)).toEqual([])
  })
  it("says copy_unsealed, not this, when the configuration already holds rules", async () => {
    writeConfig({ approvals: { rules: { defaults: { "*": "allow" } } } })
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "copy_unsealed" })
  })
  it("is right: with the real gate, a call no rule names goes its own path before a seal and is asked after one", async () => {
    const call = { target: "app:other/tool" }
    const read = () => snapshotOf({}, deps.stateDir).loaded
    const without = await previewForAgent({ operator: "operator:drafter", loaded: read(), call })
    expect(without.decision.kind).toBe("path")
    await seal({ agents: { drafter: { rules: { [SEND]: "deny" } } } })
    const withSeal = await previewForAgent({ operator: "operator:drafter", loaded: read(), call })
    expect(withSeal.decision.kind).toBe("ask")
  })
})

describe("a change that changes nothing", () => {
  it("is refused rather than made into something to confirm", async () => {
    await seal({ agents: { drafter: { rules: { [SEND]: "deny" } } } })
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "no_change" })
  })
  it("is refused too when the sealed rule is the object form of the same verdict, and the draft leaves that form to the other rules", async () => {
    await seal({ agents: { drafter: { rules: { [SEND]: { decision: "deny" } } } } })
    expect(await buildDraft(deps, deny, META)).toMatchObject({ ok: false, code: "no_change" })
  })
  it("is a real change when the sealed rule has one field more than the verdict", async () => {
    await seal({ agents: { drafter: { rules: { [SEND]: { decision: "deny", exception: "none" } } } } })
    const d = await buildDraft(deps, deny, META)
    expect(d).toMatchObject({ ok: true })
  })
  it("is not refused when the same verdict comes with other words (responders)", async () => {
    await seal({ agents: { drafter: { rules: { [SEND]: "ask" } } } })
    expect(await buildDraft(deps, { ...deny, verdict: "ask", responders: ["owner"] }, META)).toMatchObject({ ok: true })
  })
})

describe("keeping a draft", () => {
  beforeEach(async () => { await seal() })
  it("keeps one per owner, the new one replacing the old, and a refusal keeps the old one", async () => {
    const store = createDraftStore()
    const first = await createDraft(deps, store, "reader-1", deny)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(await createDraft(deps, store, "reader-1", { kind: "set" })).toMatchObject({ ok: false, code: "invalid_gesture" })
    expect(store.current("reader-1")?.id).toBe(first.draft.id)
    const second = await createDraft(deps, store, "reader-1", { ...deny, verdict: "ask" })
    if (!second.ok) throw new Error("not ok")
    expect(store.lookup(first.draft.id)).toEqual({ state: "replaced" })
    expect(store.current("reader-1")?.id).toBe(second.draft.id)
  })
  it("never shows a reader another reader's draft", async () => {
    const store = createDraftStore()
    const mine = await createDraft(deps, store, "reader-1", deny)
    expect(mine.ok).toBe(true)
    expect(store.current("reader-2")).toBeUndefined()
  })
  it("hands out drafts that nobody can change", async () => {
    const store = createDraftStore()
    const r = await createDraft(deps, store, "reader-1", deny)
    if (!r.ok) throw new Error("not ok")
    expect(() => { (r.draft.block as { agents: object }).agents = {} }).toThrow()
    expect(() => { (r.draft as { hash: string }).hash = "x" }).toThrow()
  })
  it("says a draft expired, then forgets nothing it was asked about", async () => {
    let t = 0
    const store = createDraftStore({ now: () => t, ttlMs: 1000 })
    const r = await createDraft(deps, store, "reader-1", deny)
    if (!r.ok) throw new Error("not ok")
    expect(store.lookup(r.draft.id).state).toBe("live")
    t = 1000
    expect(store.lookup(r.draft.id)).toEqual({ state: "expired" })
    expect(store.current("reader-1")).toBeUndefined()
    expect(store.lookup("rd_never")).toEqual({ state: "unknown" })
  })
  it("has a ceiling over all owners, and a refusal says why", async () => {
    const store = createDraftStore({ max: 2 })
    expect((await createDraft(deps, store, "a", deny)).ok).toBe(true)
    expect((await createDraft(deps, store, "b", deny)).ok).toBe(true)
    expect(await createDraft(deps, store, "c", deny)).toMatchObject({ ok: false, code: "too_many_drafts" })
    expect((await createDraft(deps, store, "a", deny)).ok).toBe(true)
  })
})
