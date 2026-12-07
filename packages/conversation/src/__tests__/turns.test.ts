import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  ConversationError,
  createConversation,
  createFakeParticipant,
  createMemoryJournal,
  runRounds,
  runTurns,
  type ConversationRequest,
  type JournalPort,
  type JournalTurn,
  type JournalTurnInput,
} from "../index.js"

const participant = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  instructions: `You are ${id}.`,
  context: "Invented case.",
  exposure: "local" as const,
  ...extra,
})

const base = (over: Partial<ConversationRequest> = {}): ConversationRequest => ({
  participants: [participant("a"), participant("b")],
  stop: { maxTurns: 6, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 },
  subject: { title: "Invented subject", sensitivity: "public" },
  ...over,
})

const speakers = (report: { thread: readonly { participantId: string }[] }) => report.thread.map((r) => r.participantId)
const say = (id: string, n = 10) => Array.from({ length: n }, (_, i) => `${id}-${i + 1}`)

describe("turns: order", () => {
  it("alternates among three participants and never sends a speaker its own replies", async () => {
    const port = createFakeParticipant({ a: say("a"), b: say("b"), c: say("c") })
    const report = await runTurns(
      base({ participants: [participant("a"), participant("b"), participant("c")], stop: { maxTurns: 7, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } }),
      { port, journal: createMemoryJournal() }
    )
    expect(speakers(report)).toEqual(["a", "b", "c", "a", "b", "c", "a"])
    expect(report.stopReason).toBe("max-turns")
    for (const call of port.calls) expect(call.incoming.every((m) => m.from !== call.participantId)).toBe(true)
    // the second call of `a` sees what b and c said since its last call
    const second = port.calls.filter((c) => c.participantId === "a")[1]!
    expect(second.incoming.map((m) => m.content)).toEqual(["b-1", "c-1"])
    expect(second.freshSession).toBe(false)
    expect(port.calls[0]!.freshSession).toBe(true)
  })

  it("follows an explicit list of speakers, repeated", async () => {
    const port = createFakeParticipant({ a: say("a"), b: say("b") })
    const report = await runTurns(base({ order: ["a", "a", "b"], stop: { maxTurns: 5, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } }), {
      port,
      journal: createMemoryJournal(),
    })
    expect(speakers(report)).toEqual(["a", "a", "b", "a", "a"])
  })

  it("lets an injected rule decide the floor, and ends when it returns null", async () => {
    const port = createFakeParticipant({ a: say("a"), b: say("b") })
    const seen: number[] = []
    const report = await runTurns(base({ order: "floor" }), {
      port,
      journal: createMemoryJournal(),
      floor: ({ thread, spoken }) => {
        seen.push(thread.length)
        if (thread.length === 3) return null
        expect(spoken.a! + spoken.b!).toBe(thread.length)
        return (["b", "a", "b"] as const)[thread.length]!
      },
    })
    expect(speakers(report)).toEqual(["b", "a", "b"])
    expect(report.stopReason).toBe("floor-closed")
    expect(seen).toEqual([0, 1, 2, 3])
  })
})

describe("turns: stop", () => {
  it("stops on the end marker, which stays in the thread, and nobody speaks after it", async () => {
    const port = createFakeParticipant({ a: say("a"), b: ["b-1", "I am convinced. DONE", "never"] })
    const report = await runTurns(base({ stop: { maxTurns: 10, endMarker: "DONE", turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } }), {
      port,
      journal: createMemoryJournal(),
    })
    expect(report.stopReason).toBe("end-marker")
    expect(speakers(report)).toEqual(["a", "b", "a", "b"])
    expect(report.thread.at(-1)?.content).toContain("DONE")
    expect(port.calls).toHaveLength(4)
  })

  it("stops at exactly maxTurns replies", async () => {
    const port = createFakeParticipant({ a: say("a"), b: say("b") })
    const report = await runTurns(base({ stop: { maxTurns: 3, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } }), { port, journal: createMemoryJournal() })
    expect(report.thread).toHaveLength(3)
    expect(report.stopReason).toBe("max-turns")
    expect(report.status).toBe("done")
  })

  it("stops at the spend ceiling; a subscription participant adds nothing", async () => {
    const metered = (usd: number) => ({ text: "x", cost: { billing: "metered" as const, usd, inputTokens: 10 } })
    const sub = { text: "y", cost: { billing: "subscription" as const, inputTokens: 5 } }
    const port = createFakeParticipant({ a: [metered(0.2), metered(0.2), metered(0.2)], b: [sub, sub, sub] })
    const report = await runTurns(base({ stop: { maxTurns: 20, maxSpendUsd: 0.4, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } }), {
      port,
      journal: createMemoryJournal(),
    })
    expect(report.stopReason).toBe("max-spend")
    expect(speakers(report)).toEqual(["a", "b", "a"])
    expect(report.cost.byParticipant.a?.usd).toBeCloseTo(0.4)
    expect(report.cost.byParticipant.b?.usd).toBeUndefined()
    expect(report.cost.total.usd).toBeCloseTo(0.4)
  })

  it("abandons the reply in flight at the total timeout", async () => {
    const port = createFakeParticipant({ a: ["a-1", { hang: true }], b: ["b-1"] })
    const report = await runTurns(base({ stop: { maxTurns: 10, turnTimeoutMs: 5_000, totalTimeoutMs: 60 } }), {
      port,
      journal: createMemoryJournal(),
    })
    expect(report.stopReason).toBe("total-timeout")
    expect(speakers(report)).toEqual(["a", "b"])
    expect(report.dropped).toEqual([])
  })
})

describe("turns: a participant drops on the way", () => {
  it("retries once, then drops it with its class and keeps alternating among the rest", async () => {
    const port = createFakeParticipant({
      a: say("a"),
      b: ["b-1", { fail: "empty" }, { fail: "empty" }],
      c: say("c"),
    })
    const report = await runTurns(
      base({ participants: [participant("a"), participant("b"), participant("c")], stop: { maxTurns: 6, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } }),
      { port, journal: createMemoryJournal() }
    )
    expect(speakers(report)).toEqual(["a", "b", "c", "a", "c", "a"])
    expect(report.dropped).toEqual([expect.objectContaining({ participantId: "b", class: "empty", seq: 5 })])
    expect(port.calls.filter((c) => c.participantId === "b")).toHaveLength(3)
    expect(port.calls.filter((c) => c.retry)).toHaveLength(1)
  })

  it("does not retry a spawn failure, and ends with no-participants when too few remain", async () => {
    const port = createFakeParticipant({ a: say("a"), b: [{ fail: "spawn", message: "no session" }] })
    const report = await runTurns(base({ order: ["b", "a"] }), { port, journal: createMemoryJournal() })
    expect(report.stopReason).toBe("no-participants")
    expect(report.dropped).toEqual([expect.objectContaining({ participantId: "b", class: "spawn", message: "no session" })])
    expect(port.calls).toHaveLength(1)
  })

  it("times a slow participant out with the class timeout", async () => {
    const port = createFakeParticipant({ a: [{ hang: true }, { hang: true }], b: say("b") })
    const report = await runTurns(base({ stop: { maxTurns: 3, turnTimeoutMs: 20, totalTimeoutMs: 10_000 } }), {
      port,
      journal: createMemoryJournal(),
    })
    expect(report.dropped).toEqual([expect.objectContaining({ participantId: "a", class: "timeout" })])
    expect(report.stopReason).toBe("no-participants")
  })
})

describe("turns: resume", () => {
  it("replays the journal without calling anyone, in fresh sessions with the whole thread", async () => {
    const journal = createMemoryJournal()
    const first = new AbortController()
    const port1 = createFakeParticipant({
      a: say("a"),
      b: (call) => {
        if (call.seq === 4) first.abort()
        return `b-${call.seq}`
      },
    })
    const interrupted = await runTurns(base(), { port: port1, journal, signal: first.signal })
    expect(interrupted.status).toBe("interrupted")
    expect(interrupted.stopReason).toBe("interrupted")
    expect(interrupted.thread).toHaveLength(3)

    const port2 = createFakeParticipant({ a: say("A", 5), b: say("B", 5) })
    const resumed = await runTurns(base(), { port: port2, journal })
    expect(resumed.resumed).toBe(true)
    expect(resumed.status).toBe("done")
    expect(resumed.thread).toHaveLength(6)
    expect(resumed.thread.slice(0, 3)).toEqual(interrupted.thread)
    // only the missing slots were asked, each speaker in a fresh session that carries the thread
    expect(port2.calls).toHaveLength(3)
    expect(port2.calls.map((c) => c.freshSession)).toEqual([true, true, false])
    expect(port2.calls[0]).toMatchObject({ participantId: "b", seq: 4, freshSession: true })
    expect(port2.calls[0]!.context).toContain("a-1")
    // same thread as an uninterrupted run would have produced
    expect(speakers(resumed)).toEqual(["a", "b", "a", "b", "a", "b"])
  })

  it("keeps the spend already journalled, and a higher ceiling continues a max-spend run", async () => {
    const journal = createMemoryJournal()
    const step = { text: "x", cost: { billing: "metered" as const, usd: 0.3 } }
    const stop = (maxSpendUsd: number) => ({ maxTurns: 20, maxSpendUsd, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 })
    const first = await runTurns(base({ stop: stop(0.5) }), { port: createFakeParticipant({ a: [step, step, step], b: [step, step, step] }), journal })
    expect(first.stopReason).toBe("max-spend")
    expect(first.thread).toHaveLength(2)
    const same = createFakeParticipant({ a: [step], b: [step] })
    expect((await runTurns(base({ stop: stop(0.5) }), { port: same, journal })).thread).toHaveLength(2)
    expect(same.calls).toHaveLength(0)
    const more = await runTurns(base({ stop: stop(1.0) }), { port: createFakeParticipant({ a: [step, step], b: [step, step] }), journal })
    // 0.6 already spent: two more replies reach 1.2 >= 1.0
    expect(more.thread).toHaveLength(4)
    expect(more.stopReason).toBe("max-spend")
  })

  it("refuses a journal made for other participants", async () => {
    const journal = createMemoryJournal()
    await runTurns(base(), { port: createFakeParticipant({ a: say("a"), b: say("b") }), journal })
    await expect(
      runTurns(base({ participants: [participant("a"), participant("z")] }), { port: createFakeParticipant({}), journal })
    ).rejects.toMatchObject({ code: "journal-mismatch" })
  })
})

describe("one file journal for both schedulers", () => {
  // Test-only file journal with the daemon's behaviour: one JSON line per turn, a torn last line dropped on read.
  async function fileJournal(path: string): Promise<JournalPort> {
    const read = async (): Promise<JournalTurn[]> => {
      let text = ""
      try {
        text = await readFile(path, "utf8")
      } catch {
        return []
      }
      const out: JournalTurn[] = []
      for (const line of text.split("\n")) {
        if (!line.trim()) continue
        try {
          out.push(JSON.parse(line) as JournalTurn)
        } catch {
          // torn last line
        }
      }
      return out
    }
    return {
      kind: "file",
      location: path,
      async append(input: JournalTurnInput) {
        const turn: JournalTurn = { ...input, id: `turn-${(await read()).length + 1}`, timestamp: new Date().toISOString() }
        await appendFile(path, `${JSON.stringify(turn)}\n`, "utf8")
        return turn
      },
      async read(since) {
        const all = await read()
        if (since === undefined) return all
        const at = all.findIndex((t) => t.id === since)
        return at < 0 ? all : all.slice(at + 1)
      },
    }
  }

  let dir: string | undefined
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  it("serves a rounds run and a turns run, each read back and resumed; the other scheduler's journal is refused", async () => {
    dir = await mkdtemp(join(tmpdir(), "conv-journal-"))
    const roundsPath = join(dir, "rounds.jsonl")
    const turnsPath = join(dir, "turns.jsonl")

    const roundsInput = (journal: JournalPort, respond = async ({ participantId, round }: { participantId: string; round: number }) => ({ content: `${participantId}-${round}` })) => ({
      participants: ["x", "y"],
      firstRound: 1,
      maxRounds: 2,
      journal,
      respond,
    })
    const r1 = await runRounds(roundsInput(await fileJournal(roundsPath)))
    expect(r1.rounds).toHaveLength(2)
    let calls = 0
    const r2 = await runRounds(roundsInput(await fileJournal(roundsPath), async () => (calls++, { content: "never" })))
    expect(r2.rounds.every((r) => r.replayed)).toBe(true)
    expect(calls).toBe(0)

    const t1 = await runTurns(base(), { port: createFakeParticipant({ a: say("a"), b: say("b") }), journal: await fileJournal(turnsPath) })
    const port = createFakeParticipant({ a: say("a"), b: say("b") })
    const t2 = await runTurns(base(), { port, journal: await fileJournal(turnsPath) })
    expect(t2.thread).toEqual(t1.thread)
    expect(port.calls).toHaveLength(0)
    expect(t2.journal).toBe(turnsPath)

    await expect(runRounds(roundsInput(await fileJournal(turnsPath)))).rejects.toMatchObject({ code: "journal-mismatch" })
    await expect(runTurns(base(), { port, journal: await fileJournal(roundsPath) })).rejects.toMatchObject({ code: "journal-mismatch" })
  })
})

describe("privacy", () => {
  it("never sends a private subject to a participant outside allowExposure, and refuses the open without `partial`", async () => {
    const participants = [participant("a"), participant("b", { exposure: "third-party" }), participant("c")]
    const priv = { title: "x", sensitivity: "private" as const }
    await expect(
      createConversation(base({ participants, subject: priv }), { port: createFakeParticipant({}), journal: createMemoryJournal() })
    ).rejects.toMatchObject({ code: "policy-refused" })

    const port = createFakeParticipant({ a: say("a"), b: say("b"), c: say("c") })
    const report = await runTurns(base({ participants, subject: priv, partial: true }), { port, journal: createMemoryJournal() })
    expect(port.calls.some((c) => c.participantId === "b")).toBe(false)
    expect(report.dropped).toEqual([expect.objectContaining({ participantId: "b", class: "policy", seq: 0 })])
    expect(report.recipients.map((r) => r.id)).toEqual(["a", "c"])
    expect(speakers(report)).toEqual(["a", "c", "a", "c", "a", "c"])
  })

  it("lets a public subject ignore allowExposure, and stops with no-participants when too few are allowed", async () => {
    const participants = [participant("a", { exposure: "third-party" }), participant("b", { exposure: "third-party" })]
    const open = await runTurns(base({ participants }), { port: createFakeParticipant({ a: say("a"), b: say("b") }), journal: createMemoryJournal() })
    expect(open.stopReason).toBe("max-turns")
    const port = createFakeParticipant({})
    const none = await runTurns(base({ participants, subject: { sensitivity: "private" }, partial: true }), { port, journal: createMemoryJournal() })
    expect(none.stopReason).toBe("no-participants")
    expect(port.calls).toHaveLength(0)
  })
})

describe("step by step", () => {
  it("leaves the journal untouched on propose; replace and withdraw keep the original out of the thread", async () => {
    const journal = createMemoryJournal()
    const port = createFakeParticipant({ a: ["a-1", "a-2", "a-3"], b: ["b-1", "b-2"] })
    const conv = await createConversation(base({ order: "floor" }), { port, journal })
    const before = journal.turns.length
    await expect(conv.propose()).rejects.toMatchObject({ code: "speaker-required" })

    const p1 = await conv.propose("a")
    expect(p1.kind === "proposal" && p1.content).toBe("a-1")
    expect(journal.turns).toHaveLength(before)
    await expect(conv.propose("b")).rejects.toMatchObject({ code: "pending-proposal" })
    await conv.replace((p1 as { proposalId: string }).proposalId, "a-edited")

    const p2 = await conv.propose("b")
    await conv.withdraw((p2 as { proposalId: string }).proposalId)
    expect(conv.state().thread.map((r) => r.content)).toEqual(["a-edited"])
    const kinds = journal.turns.map((t) => t.meta?.kind)
    expect(kinds).toEqual(["open", "retracted", "reply", "retracted"])
    expect(journal.turns[1]).toMatchObject({ participantId: "a", content: "a-1", meta: { reason: "replaced" } })

    // the speaker is told, the other participants never saw the original
    await conv.propose("a")
    expect(port.calls.at(-1)!.amendment).toEqual({ kind: "replaced", replacement: "a-edited" })
    await conv.withdraw("proposal-3")
    await conv.propose("b")
    expect(port.calls.at(-1)!.amendment).toEqual({ kind: "withdrawn" })
    await conv.withdraw("proposal-4")
    await conv.propose("a")
    expect(port.calls.at(-1)!.incoming).toEqual([])
    expect(port.calls.at(-1)!.context).not.toContain("b-1")
    await conv.close()
  })

  it("lets the caller hold a participant, speak for it, and survive a resume", async () => {
    const journal = createMemoryJournal()
    const port = createFakeParticipant({ a: say("a"), b: say("b") })
    const conv = await createConversation(base({ order: "floor" }), { port, journal })
    await expect(conv.say("b", "hi")).rejects.toMatchObject({ code: "not-held" })
    await conv.hold("b")
    await expect(conv.propose("b")).rejects.toMatchObject({ code: "already-held" })
    const p = await conv.propose("a")
    await conv.accept((p as { proposalId: string }).proposalId)
    const said = await conv.say("b", "caller words")
    expect(said).toMatchObject({ participantId: "b", source: "caller", seq: 2 })

    const again = await createConversation(base({ order: "floor" }), { port: createFakeParticipant({}), journal })
    expect(again.state().held).toEqual(["b"])
    expect(again.state().thread.map((r) => r.content)).toEqual(["a-1", "caller words"])
    await again.release("b")
    const next = await again.propose("b")
    expect(next.kind).toBe("dropped") // the fake has no script for b
    expect(ConversationError).toBeDefined()
  })

  it("applies the stop rules after accept and refuses further proposals", async () => {
    const conv = await createConversation(base({ stop: { maxTurns: 1, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } }), {
      port: createFakeParticipant({ a: ["a-1"], b: ["b-1"] }),
      journal: createMemoryJournal(),
    })
    const p = await conv.propose()
    await conv.accept((p as { proposalId: string }).proposalId)
    expect(conv.state()).toMatchObject({ status: "stopped", stopReason: "max-turns" })
    await expect(conv.propose()).rejects.toMatchObject({ code: "conversation-stopped" })
    expect((await conv.close()).stopReason).toBe("max-turns")
  })
})

describe("review follow-ups", () => {
  it("reports total-timeout after an accepted reply that crossed the budget, in step mode", async () => {
    let clock = 0
    const journal = createMemoryJournal()
    const conv = await createConversation(base({ stop: { maxTurns: 10, turnTimeoutMs: 1000, totalTimeoutMs: 100 } }), {
      port: createFakeParticipant({ a: ["a-1"], b: ["b-1"] }),
      journal,
      now: () => clock,
    })
    const p = await conv.propose()
    clock = 150
    await conv.accept((p as { proposalId: string }).proposalId)
    expect(conv.state()).toMatchObject({ status: "stopped", stopReason: "total-timeout" })
    expect((await conv.close()).stopReason).toBe("total-timeout")
  })

  it("closes once: a second close returns the same report and writes one stop turn", async () => {
    const journal = createMemoryJournal()
    const conv = await createConversation(base(), { port: createFakeParticipant({}), journal })
    const [first] = await Promise.all([conv.close(), conv.close()])
    expect(await conv.close()).toBe(first)
    const [x, y] = await Promise.all([conv.close(), conv.close()])
    expect(x).toBe(y)
    expect(journal.turns.filter((t) => t.meta?.kind === "stop")).toHaveLength(1)
  })

  it("leaves no abort listener behind on a shared signal after normal calls", async () => {
    const ctrl = new AbortController()
    let added = 0
    let removed = 0
    const add = ctrl.signal.addEventListener.bind(ctrl.signal)
    const remove = ctrl.signal.removeEventListener.bind(ctrl.signal)
    ctrl.signal.addEventListener = ((...a: Parameters<typeof add>) => (added++, add(...a))) as typeof add
    ctrl.signal.removeEventListener = ((...a: Parameters<typeof remove>) => (removed++, remove(...a))) as typeof remove
    await runTurns(base({ stop: { maxTurns: 4, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } }), {
      port: createFakeParticipant({ a: say("a"), b: say("b") }),
      journal: createMemoryJournal(),
      signal: ctrl.signal,
    })
    expect(added).toBeGreaterThan(0)
    expect(removed).toBe(added)
  })

  it("interrupts promptly when the signal fires, even if the port ignores it", async () => {
    const ctrl = new AbortController()
    const started = Date.now()
    setTimeout(() => ctrl.abort(), 20)
    const report = await runTurns(base({ stop: { maxTurns: 4, turnTimeoutMs: 5000, totalTimeoutMs: 10_000 } }), {
      port: createFakeParticipant({ a: [{ hang: true }], b: say("b") }),
      journal: createMemoryJournal(),
      signal: ctrl.signal,
    })
    expect(report.status).toBe("interrupted")
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe("request validation", () => {
  it("refuses participant ids that could escape or collide as a path or a label", async () => {
    for (const bad of [".", "..", "a/b", "a\\b", "a b", ".hidden", "-x", "", "x".repeat(65)]) {
      await expect(
        createConversation(base({ participants: [participant(bad), participant("b")] }), { port: createFakeParticipant({}), journal: createMemoryJournal() }),
        `id ${JSON.stringify(bad)}`
      ).rejects.toMatchObject({ code: "invalid-request" })
    }
    await expect(
      createConversation(base({ order: ["a", "../b"] }), { port: createFakeParticipant({}), journal: createMemoryJournal() })
    ).rejects.toMatchObject({ code: "invalid-request" })
    for (const good of ["a", "participant-a", "P_1", "x.y", "9"]) {
      await expect(
        createConversation(base({ participants: [participant(good), participant("zz")] }), { port: createFakeParticipant({}), journal: createMemoryJournal() })
      ).resolves.toBeDefined()
    }
  })

  it("refuses an invalid request with a code", async () => {
    await expect(
      createConversation(base({ participants: [participant("a")] }), { port: createFakeParticipant({}), journal: createMemoryJournal() })
    ).rejects.toMatchObject({ code: "invalid-request" })
    await expect(
      createConversation(base({ order: ["a", "zz"] }), { port: createFakeParticipant({}), journal: createMemoryJournal() })
    ).rejects.toMatchObject({ code: "invalid-request" })
    await expect(
      createConversation(base({ participants: [participant("a", { files: [{ path: "../x", text: "" }] }), participant("b")] }), {
        port: createFakeParticipant({}),
        journal: createMemoryJournal(),
      })
    ).rejects.toMatchObject({ code: "invalid-request" })
  })
})
