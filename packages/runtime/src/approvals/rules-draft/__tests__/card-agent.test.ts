/**
 * The rule the approvals panel prepares from a waiting request's card is for the OPERATOR the daemon recognised for the session that asked, written as the key
 * the rules read (the operator reference without its scheme). The panel does this spelling; here the gate is asked whether it means that operator and no other.
 * The same table of operator references and keys is in the panel's own test (`approvals-draft-card.test.ts`).
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@agentproto/governance-engine", () => ({ recordAuditEvent: async () => undefined }))

import { createHumanProof } from "../../rules/human-proof.js"
import { sealRules } from "../../rules/seal.js"
import { buildDraft, type DraftDeps } from "../draft.js"

const SEND = "app:crm/send_mail"
const META = { id: "rd_card", owner: "reader-1", now: 1_000, ttlMs: 600_000 }
/** The operator reference a card carries, and the key the panel writes for it. */
const CASES: Array<[string, string]> = [["operator:drafter", "drafter"], ["ws://operators/drafter", "drafter"], ["operator:drafter@acme/ws", "drafter@acme/ws"]]

let dir: string
let deps: DraftDeps
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rules-card-"))
  mkdirSync(join(dir, "state"))
  deps = { stateDir: join(dir, "state"), configPath: join(dir, "config.json") }
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
const seal = (block: unknown) => sealRules(deps.stateDir, block, createHumanProof({ channel: "test", actor: "owner", decidedAt: "2026-12-24T10:00:00.000Z" }))
const draft = async (raw: unknown) => {
  const r = await buildDraft(deps, raw, META)
  if (!r.ok) throw new Error(`${r.code}: ${r.message}`)
  return r.draft
}
const deny = (key: string, preview: string) => ({ kind: "set", layer: { kind: "agent", name: key }, target: SEND, verdict: "deny", preview: { agent: preview, target: SEND } })

describe("a rule for the operator of a card", () => {
  it.each(CASES)("%s: written under %s, it changes the answer for that operator and for no other", async (operator, key) => {
    await seal({ defaults: { "*": "allow" } })
    const mine = await draft(deny(key, operator))
    expect(mine.preview).toMatchObject({ unchanged: false, before: { decision: { kind: "pass" } }, after: { decision: { kind: "refuse" } } })
    // The same change, looked at for another operator, leaves its answer as it was.
    const other = await draft(deny(key, "operator:someone-else"))
    expect(other.preview).toMatchObject({ unchanged: true, before: { decision: { kind: "pass" } }, after: { decision: { kind: "pass" } } })
    // The preview may be asked for with the key too: it reads as the same operator.
    expect((await draft(deny(key, key))).preview).toMatchObject({ unchanged: false, after: { decision: { kind: "refuse" } } })
  })
  it("goes in the layer already written for that agent: one entry, not two", async () => {
    await seal({ agents: { drafter: { rules: { "app:x/y": "ask" } } } })
    const d = await draft(deny("drafter", "operator:drafter"))
    expect(Object.keys((d.block as { agents: object }).agents)).toEqual(["drafter"])
    expect((d.block as { agents: { drafter: { rules: object } } }).agents.drafter.rules).toEqual({ "app:x/y": "ask", [SEND]: "deny" })
  })
  it("is refused when the layer is named with its scheme: a key spelled that way would never match anyone", async () => {
    await seal({ defaults: { "*": "allow" } })
    const r = await buildDraft(deps, deny("operator:drafter", "operator:drafter"), META)
    expect(r).toMatchObject({ ok: false, code: "invalid_rule" })
  })
})
