/**
 * Follow-up ledger (`followups/ledger.ts`, `followups/store.ts`): ownership by
 * agent identity, evidence on `kept`, the redate bound counted over the
 * lineage, no path to a human's answer, and the versioned store.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  FOLLOWUP_SCHEMA_VERSION,
  FollowupError,
  FollowupStoreError,
  createFollowupLedger,
  migrateFollowupDocument,
  parseIsoDurationMs,
  type FollowupActor,
  type FollowupLedger,
} from "../followups/index.js"

let home: string
let clock: number
const T0 = Date.parse("2026-12-11T10:00:00Z")
const agentA: FollowupActor = { kind: "agent", id: "ops", sessionId: "sess_1" }
const agentB: FollowupActor = { kind: "agent", id: "other" }
const operator: FollowupActor = { kind: "operator" }

const make = (): FollowupLedger => createFollowupLedger({ homeDir: home, now: () => clock })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "followups-ledger-"))
  clock = T0
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const expectCode = (fn: () => unknown, code: string): void => {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(FollowupError)
    expect((err as FollowupError).code).toBe(code)
    return
  }
  throw new Error(`expected FollowupError ${code}`)
}

describe("follow-up ledger: records", () => {
  it("opens a commitment owned by the agent identity, with a due resolved from the host clock", () => {
    const ledger = make()
    const f = ledger.open({ kind: "commitment", title: "Re-check staging", due: { in: "PT4H" } }, agentA)
    expect(f.owner).toBe("ops")
    expect(f.owner).not.toMatch(/^sess_/)
    expect(f.state).toBe("open")
    expect(f.due).toEqual({ at: new Date(T0 + 4 * 3_600_000).toISOString() })
    expect(f.closes).toEqual({ by: "owner" })
    expect(f.lineage).toBe(f.id)
  })

  it("persists before returning: a second ledger on the same dir reads the record", () => {
    const f = make().open({ kind: "commitment", title: "Write the report", due: { in: "P1D" } }, agentA)
    expect(make().get(f.id)?.title).toBe("Write the report")
  })

  it("an agent sees and closes only its own follow-ups", () => {
    const ledger = make()
    const f = ledger.open({ kind: "commitment", title: "mine", due: { in: "P1D" } }, agentA)
    expect(ledger.get(f.id, agentB)).toBeUndefined()
    expectCode(() => ledger.close(f.id, { outcome: "released", reason: "x" }, agentB), "followup_not_found")
    expectCode(() => ledger.open({ kind: "commitment", title: "t", owner: "other" }, agentA), "forbidden")
  })

  it("an agent cannot choose the principal of a wait", () => {
    expectCode(
      () =>
        make().open(
          { kind: "wait", title: "q", principal: "someone", ask: { options: [{ id: "a", label: "A" }], ifUnanswered: "nothing happens" } },
          agentA,
        ),
      "forbidden",
    )
  })

  it("dedupeKey returns the existing open record", () => {
    const ledger = make()
    const a = ledger.open({ kind: "commitment", title: "x", dedupeKey: "k", due: { in: "P1D" } }, agentA)
    const b = ledger.open({ kind: "commitment", title: "x again", dedupeKey: "k", due: { in: "P1D" } }, agentA)
    expect(b.id).toBe(a.id)
  })

  it("bounds open follow-ups per owner", () => {
    const ledger = createFollowupLedger({ homeDir: home, now: () => clock, limits: { maxOpenPerOwner: 2 } })
    ledger.open({ kind: "commitment", title: "1", due: { in: "P1D" } }, agentA)
    ledger.open({ kind: "commitment", title: "2", due: { in: "P1D" } }, agentA)
    expectCode(() => ledger.open({ kind: "commitment", title: "3", due: { in: "P1D" } }, agentA), "open_limit")
  })

  it("refuses a past due and an event it cannot subscribe to", () => {
    const ledger = make()
    expectCode(() => ledger.open({ kind: "commitment", title: "t", due: { at: "2026-12-11T09:00:00Z" } }, agentA), "invalid")
    expectCode(() => ledger.open({ kind: "commitment", title: "t", due: { onFollowupClosed: "fu_nope", noLaterThan: { in: "P1D" } } }, agentA), "unsupported_event")
  })

  it("parses ISO durations", () => {
    expect(parseIsoDurationMs("PT4H")).toBe(4 * 3_600_000)
    expect(parseIsoDurationMs("P1W")).toBe(7 * 86_400_000)
    expect(parseIsoDurationMs("nonsense")).toBeUndefined()
    expect(parseIsoDurationMs("P")).toBeUndefined()
  })
})

describe("follow-up ledger: closing", () => {
  it("kept needs evidence; evidence is stored unverified when the host cannot check it", () => {
    const ledger = make()
    const f = ledger.open({ kind: "commitment", title: "t", due: { in: "P1D" } }, agentA)
    expectCode(() => ledger.close(f.id, { outcome: "kept" }, agentA), "evidence_required")
    const closed = ledger.close(f.id, { outcome: "kept", evidence: [{ kind: "commit", ref: "abc123" }] }, agentA)
    expect(closed.state).toBe("closed")
    expect(closed.outcome).toBe("kept")
    expect(closed.evidence).toEqual([{ kind: "commit", ref: "abc123", verified: false }])
  })

  it("released and broken need a reason", () => {
    const ledger = make()
    const f = ledger.open({ kind: "commitment", title: "t", due: { in: "P1D" } }, agentA)
    expectCode(() => ledger.close(f.id, { outcome: "released" }, agentA), "reason_required")
    expect(ledger.close(f.id, { outcome: "broken", reason: "gave up" }, agentA).outcome).toBe("broken")
  })

  it("no outcome that belongs to the human's own answer can be written through close", () => {
    const ledger = make()
    const w = ledger.open({ kind: "wait", title: "q", ask: { options: [{ id: "a", label: "A" }], ifUnanswered: "the draft stays a draft" } }, agentA)
    for (const outcome of ["answered", "declined", "dropped"] as const) {
      expectCode(() => ledger.close(w.id, { outcome: outcome as never, reason: "x" }, agentA), "forbidden")
      expectCode(() => ledger.close(w.id, { outcome: outcome as never, reason: "x" }, operator), "forbidden")
    }
    expect(ledger.get(w.id)?.outcome).toBeUndefined()
    expect(ledger.close(w.id, { outcome: "withdrawn", reason: "no longer needed" }, agentA).outcome).toBe("withdrawn")
  })

  it("an unanswered question wait carries no outcome and requires ifUnanswered", () => {
    const ledger = make()
    expectCode(() => ledger.open({ kind: "wait", title: "q", ask: { options: [{ id: "a", label: "A" }], ifUnanswered: "" } }, agentA), "invalid")
    const w = ledger.open({ kind: "wait", title: "q", ask: { options: [{ id: "a", label: "A" }], ifUnanswered: "the draft stays a draft" } }, agentA)
    expect(w.state).toBe("open")
    expect(w.outcome).toBeUndefined()
    expect(w.principal).toBe("owner")
    // reserved ids belong to the presentation layer, not to the subject
    expectCode(() => ledger.open({ kind: "wait", title: "q", ask: { options: [{ id: "drop", label: "x" }], ifUnanswered: "u" } }, agentA), "invalid")
  })
})

describe("follow-up ledger: bounded postponement over the lineage", () => {
  it("allows 2 redates then refuses the third, also after a restart", () => {
    let ledger = make()
    const f = ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentA)
    expect(ledger.redate(f.id, { to: { in: "P2D" }, reason: "blocked" }, agentA).redates).toBe(1)
    expect(ledger.redate(f.id, { to: { in: "P3D" }, reason: "still blocked" }, agentA).redates).toBe(2)
    ledger = make() // restart
    expectCode(() => ledger.redate(f.id, { to: { in: "P4D" }, reason: "again" }, agentA), "redate_limit")
  })

  it("closing released and reopening the same commitment does not reset the count", () => {
    let ledger = make()
    const first = ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentA)
    ledger.redate(first.id, { to: { in: "P2D" }, reason: "r1" }, agentA)
    ledger.redate(first.id, { to: { in: "P3D" }, reason: "r2" }, agentA)
    ledger.close(first.id, { outcome: "released", reason: "reopening" }, agentA)
    ledger = make()
    clock += 3_600_000
    const again = ledger.open({ kind: "commitment", title: "  ship the FIX ", due: { in: "P1D" } }, agentA)
    expect(again.lineage).toBe(first.lineage)
    expect(again.redates).toBe(2)
    expectCode(() => ledger.redate(again.id, { to: { in: "P2D" }, reason: "r3" }, agentA), "redate_limit")
  })

  it("with two closed predecessors inserted out of chronological order, the most recently closed one wins", () => {
    const ledger = make()
    // Both open at once, so they start two distinct lineages; A is stored first.
    const a = ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentA)
    const b = ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentA)
    expect(a.lineage).not.toBe(b.lineage)
    ledger.redate(b.id, { to: { in: "P2D" }, reason: "r1" }, agentA)
    clock += 60_000
    ledger.close(a.id, { outcome: "released", reason: "older close" }, agentA) // stored first, closed first
    clock += 60_000
    ledger.close(b.id, { outcome: "released", reason: "newer close" }, agentA) // stored second, closed last
    clock += 60_000
    const again = ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentA)
    expect(again.lineage).toBe(b.lineage)
    expect(again.redates).toBe(1)
  })

  it("outside the window the same title starts a fresh lineage", () => {
    const ledger = make()
    const first = ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentA)
    ledger.close(first.id, { outcome: "released", reason: "x" }, agentA)
    clock += 25 * 3_600_000
    const again = ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentA)
    expect(again.lineage).toBe(again.id)
    expect(again.redates).toBe(0)
  })

  it("another agent's identical title never joins the lineage", () => {
    const ledger = make()
    const first = ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentA)
    ledger.close(first.id, { outcome: "released", reason: "x" }, agentA)
    expect(ledger.open({ kind: "commitment", title: "Ship the fix", due: { in: "P1D" } }, agentB).lineage).not.toBe(first.lineage)
  })
})

describe("follow-up ledger: waits per principal", () => {
  it("orders by expiry, then what it blocks, then age", () => {
    const ledger = make()
    const w = (ref: string, expiresAt: string | undefined, at: number) => {
      clock = at
      return ledger.openApprovalWait({
        approvalId: ref,
        title: ref,
        approvalKind: "send",
        requestedAt: new Date(at).toISOString(),
        ...(expiresAt ? { expiresAt } : {}),
        owner: "ops",
      })
    }
    const old = w("apr_old", undefined, T0)
    const soon = w("apr_soon", new Date(T0 + 3_600_000).toISOString(), T0 + 1000)
    const blocker = w("apr_blocker", undefined, T0 + 2000)
    const sameExpiryB = w("apr_b", new Date(T0 + 7_200_000).toISOString(), T0 + 3000)
    const sameExpiryA = w("apr_a", new Date(T0 + 7_200_000).toISOString(), T0 + 4000)
    // two commitments that wait on `blocker` and on `sameExpiryA`
    ledger.open({ kind: "commitment", title: "c1", due: { onFollowupClosed: blocker.id, noLaterThan: { in: "P5D" } } }, agentA)
    ledger.open({ kind: "commitment", title: "c2", due: { onFollowupClosed: blocker.id, noLaterThan: { in: "P5D" } } }, agentA)
    ledger.open({ kind: "commitment", title: "c3", due: { onFollowupClosed: sameExpiryA.id, noLaterThan: { in: "P5D" } } }, agentA)
    const order = ledger.listWaitsForPrincipal("owner").map(r => r.followup.id)
    // soonest expiry first; same expiry: the one blocking more (A blocks 1, B 0); no expiry last: blocker (2) before old (0)
    expect(order).toEqual([soon.id, sameExpiryA.id, sameExpiryB.id, blocker.id, old.id])
  })
})

describe("follow-up store: versioned with migrations", () => {
  it("writes the current schema version", () => {
    make().open({ kind: "commitment", title: "t", due: { in: "P1D" } }, agentA)
    expect(JSON.parse(readFileSync(join(home, "ledger.json"), "utf8")).schemaVersion).toBe(FOLLOWUP_SCHEMA_VERSION)
  })

  it("migrates an unversioned ledger (bare array) and derives the lineage counters", () => {
    const doc = migrateFollowupDocument([
      { id: "fu_a", kind: "commitment", lineage: "fu_a", redates: 2, state: "open", history: [] },
    ])
    expect(doc.schemaVersion).toBe(FOLLOWUP_SCHEMA_VERSION)
    expect(doc.lineages.fu_a).toEqual({ redates: 2, rerequests: 0 })
  })

  it("a legacy file on disk is upgraded on read and the bound still holds", () => {
    mkdirSync(home, { recursive: true })
    const legacy = {
      id: "fu_legacy",
      kind: "commitment",
      owner: "ops",
      title: "legacy",
      state: "open",
      lineage: "fu_legacy",
      openedAt: new Date(T0).toISOString(),
      openedBy: "agent",
      due: { at: new Date(T0 + 86_400_000).toISOString() },
      closes: { by: "owner" },
      redates: 2,
      history: [],
    }
    writeFileSync(join(home, "ledger.json"), JSON.stringify({ followups: [legacy] }))
    const ledger = make()
    expectCode(() => ledger.redate("fu_legacy", { to: { in: "P9D" }, reason: "r" }, agentA), "redate_limit")
  })

  it("refuses to read or overwrite a ledger written by a newer schema", () => {
    mkdirSync(home, { recursive: true })
    const path = join(home, "ledger.json")
    const raw = JSON.stringify({ schemaVersion: FOLLOWUP_SCHEMA_VERSION + 1, followups: [] })
    writeFileSync(path, raw)
    expect(() => make()).toThrow(FollowupStoreError)
    expect(readFileSync(path, "utf8")).toBe(raw)
  })

  it("refuses an unreadable file instead of starting empty over it", () => {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, "ledger.json"), "{not json")
    expect(() => make()).toThrow(FollowupStoreError)
  })
})
