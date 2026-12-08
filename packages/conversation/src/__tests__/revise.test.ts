import { describe, expect, it } from "vitest"
import { createConversation, createFakeParticipant, createMemoryJournal, type ConversationRequest, type Proposal } from "../index.js"

const participant = (id: string) => ({ id, instructions: `You are ${id}.`, context: "Invented case.", exposure: "local" as const })
const base = (): ConversationRequest => ({
  participants: [participant("a"), participant("b")],
  order: "floor",
  stop: { maxTurns: 10, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 },
  subject: { title: "Invented subject", sensitivity: "public" },
})
const prop = (o: unknown) => o as Proposal

describe("step by step: revise", () => {
  it("asks the same participant to rewrite; the original is journalled revised, the new one is accepted", async () => {
    const journal = createMemoryJournal()
    const port = createFakeParticipant({ a: ["a-draft", "a-better"], b: ["b-1"] })
    const conv = await createConversation(base(), { port, journal })
    const p1 = prop(await conv.propose("a"))
    const before = journal.turns.length
    const p2 = await conv.revise(p1.proposalId, "shorter, and name the risk")
    expect(p2).toMatchObject({ kind: "proposal", speaker: "a", seq: 1, content: "a-better" })
    expect(p2.proposalId).not.toBe(p1.proposalId)
    expect(port.calls.at(-1)).toMatchObject({
      participantId: "a",
      seq: 1,
      freshSession: false,
      amendment: { kind: "revision", instruction: "shorter, and name the risk", previous: "a-draft" },
    })
    expect(port.calls.at(-1)!.prompt).toContain("shorter, and name the risk")
    // the original is journalled as retracted/revised, the new one is not entered yet
    expect(journal.turns.slice(before)).toHaveLength(1)
    expect(journal.turns.at(-1)).toMatchObject({ participantId: "a", content: "a-draft", meta: { kind: "retracted", reason: "revised", instruction: "shorter, and name the risk" } })
    expect(conv.state().thread).toEqual([])
    await expect(conv.accept(p1.proposalId)).rejects.toMatchObject({ code: "no-pending-proposal" })
    await conv.accept(p2.proposalId)
    expect(conv.state().thread.map((r) => r.content)).toEqual(["a-better"])
    // the other participant only ever sees the accepted rewrite
    await conv.propose("b")
    expect(port.calls.at(-1)!.context).toContain("a-better")
    expect(port.calls.at(-1)!.context).not.toContain("a-draft")
    expect(port.calls.at(-1)!.incoming.map((m) => m.content)).toEqual(["a-better"])
  })

  it("keeps the original pending when the rewrite fails, then replace works", async () => {
    const journal = createMemoryJournal()
    const port = createFakeParticipant({ a: ["a-draft", { fail: "spawn", message: "boom" }, { fail: "spawn" }] })
    const conv = await createConversation(base(), { port, journal })
    const p1 = prop(await conv.propose("a"))
    await expect(conv.revise(p1.proposalId, "again")).rejects.toMatchObject({ code: "revision-failed" })
    await expect(conv.revise(p1.proposalId, "once more")).rejects.toMatchObject({ code: "revision-failed" })
    expect(conv.state().pending).toEqual({ proposalId: p1.proposalId, speaker: "a" })
    expect(journal.turns.map((t) => t.meta?.kind)).toEqual(["open", "revision-failed", "revision-failed"])
    const r = await conv.replace(p1.proposalId, "by hand")
    expect(r.content).toBe("by hand")
    expect(journal.turns.at(-2)).toMatchObject({ content: "a-draft", meta: { kind: "retracted", reason: "replaced" } })
    expect(conv.state().thread.map((t) => t.content)).toEqual(["by hand"])
  })

  it("stops at the bound and refuses an empty instruction", async () => {
    const port = createFakeParticipant({ a: ["a-0", "a-1", "a-2", "a-3", "a-4"] })
    const conv = await createConversation(base(), { port, journal: createMemoryJournal(), maxRevisionsPerTurn: 2 })
    let p = prop(await conv.propose("a"))
    await expect(conv.revise(p.proposalId, "   ")).rejects.toMatchObject({ code: "invalid-request" })
    p = await conv.revise(p.proposalId, "one")
    p = await conv.revise(p.proposalId, "two")
    expect(p.content).toBe("a-2")
    await expect(conv.revise(p.proposalId, "three")).rejects.toMatchObject({ code: "revision-limit" })
    expect(port.calls).toHaveLength(3)
    await conv.accept(p.proposalId)
    // the bound is per turn: the next turn of a gets a fresh allowance
    const next = prop(await conv.propose("a"))
    expect(next.content).toBe("a-3")
    expect((await conv.revise(next.proposalId, "ok")).content).toBe("a-4")
  })

  it("counts failed attempts and zero turns revision off", async () => {
    const off = await createConversation(base(), { port: createFakeParticipant({ a: ["a-0", "a-1"] }), journal: createMemoryJournal(), maxRevisionsPerTurn: 0 })
    const p0 = prop(await off.propose("a"))
    await expect(off.revise(p0.proposalId, "x")).rejects.toMatchObject({ code: "revision-limit" })
    const one = await createConversation(base(), { port: createFakeParticipant({ a: ["a-0", { fail: "spawn" }, "a-2"] }), journal: createMemoryJournal(), maxRevisionsPerTurn: 1 })
    const p1 = prop(await one.propose("a"))
    await expect(one.revise(p1.proposalId, "x")).rejects.toMatchObject({ code: "revision-failed" })
    await expect(one.revise(p1.proposalId, "y")).rejects.toMatchObject({ code: "revision-limit" })
  })

  it("an interruption in the middle of a revision leaves the journal clean and the resume starts the turn again", async () => {
    const journal = createMemoryJournal()
    const ctrl = new AbortController()
    const port = createFakeParticipant({ a: (call) => (call.amendment?.kind === "revision" ? (ctrl.abort(), "a-late") : "a-draft") })
    const conv = await createConversation(base(), { port, journal, signal: ctrl.signal })
    const p = prop(await conv.propose("a"))
    await expect(conv.revise(p.proposalId, "rewrite")).rejects.toMatchObject({ code: "interrupted" })
    expect(conv.state().status).toBe("interrupted")
    const report = await conv.close()
    expect(report.status).toBe("interrupted")
    expect(report.thread).toEqual([])
    expect(journal.turns.some((t) => t.meta?.reason === "revised")).toBe(false)

    const port2 = createFakeParticipant({ a: ["a-again"] })
    const again = await createConversation(base(), { port: port2, journal })
    expect(again.state().thread).toEqual([])
    const q = prop(await again.propose("a"))
    expect(port2.calls[0]).toMatchObject({ seq: 1, freshSession: true })
    expect((await again.accept(q.proposalId)).content).toBe("a-again")
  })

  it("a resume keeps the revisions already journalled for the turn in progress", async () => {
    const journal = createMemoryJournal()
    const first = await createConversation(base(), { port: createFakeParticipant({ a: ["a-0", "a-1"] }), journal, maxRevisionsPerTurn: 1 })
    const p = prop(await first.propose("a"))
    await first.revise(p.proposalId, "once")
    // the daemon goes away here: the rewrite was journalled, nothing entered the thread
    const port2 = createFakeParticipant({ a: ["a-2", "a-3"] })
    const resumed = await createConversation(base(), { port: port2, journal, maxRevisionsPerTurn: 1 })
    expect(resumed.state().thread).toEqual([])
    const q = prop(await resumed.propose("a"))
    expect(q.seq).toBe(1)
    await expect(resumed.revise(q.proposalId, "twice")).rejects.toMatchObject({ code: "revision-limit" })
    expect((await resumed.accept(q.proposalId)).content).toBe("a-2")
  })
})

describe("step by step: failed revisions survive a resume", () => {
  it("journals a failed attempt, which counts against the bound after a restart", async () => {
    const journal = createMemoryJournal()
    const first = await createConversation(base(), { port: createFakeParticipant({ a: ["a-0", { fail: "spawn", message: "boom" }] }), journal, maxRevisionsPerTurn: 1 })
    const p = prop(await first.propose("a"))
    await expect(first.revise(p.proposalId, "once")).rejects.toMatchObject({ code: "revision-failed" })
    expect(journal.turns.at(-1)).toMatchObject({ participantId: "a", meta: { kind: "revision-failed", seq: 1, class: "spawn", message: "boom" } })
    // the daemon restarts: the pending proposal is gone, the failed attempt is not
    const port2 = createFakeParticipant({ a: ["a-1", "a-2"] })
    const resumed = await createConversation(base(), { port: port2, journal, maxRevisionsPerTurn: 1 })
    const q = prop(await resumed.propose("a"))
    await expect(resumed.revise(q.proposalId, "twice")).rejects.toMatchObject({ code: "revision-limit" })
    expect(port2.calls).toHaveLength(1)
    expect((await resumed.accept(q.proposalId)).content).toBe("a-1")
  })
})
