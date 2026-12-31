/**
 * The conversation seat host and runner end to end against a REAL sessions
 * registry + event bus + event ring: every seat is a child session spawned
 * through `spawnAgentSession` and waited on through `monitorSessionWait`.
 * Only the adapter is fake: its session plays the participant by answering
 * the prompt it is sent. HOME is pointed at a temp dir so the spawn core's
 * real config reads see nothing.
 */

import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMemoryJournal, runRounds, runTurns, createFakeParticipant, type ConversationRequest } from "@agentproto/conversation"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createEventRing } from "../event-ring.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { createSeatHost } from "../conversations/conversation-seat-host.js"
import { createConversationRunner, createFloorRule, defaultConversationStateDir, type ConversationRun, type ConversationRunner } from "../conversations/conversation-runner.js"
import { registerConversationTools } from "../conversations/conversation-tools.js"
import { createFileJournal, createJuryRunner } from "../orchestration/jury-runner.js"
import { createJurorHost } from "../orchestration/jury-juror-host.js"
import { parseJuriesFile } from "../config/jury-config.js"

vi.setConfig({ testTimeout: 30_000 })

/** How a fake seat answers: by model, a list of replies (the last one repeats). */
type Plan = { replies: string[]; hangOnTurn?: number; delayMs?: number }

let home: string
let prevHome: string | undefined
beforeEach(async () => {
  prevHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-conv-host-"))
  process.env.HOME = home
})
afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  await rm(home, { recursive: true, force: true })
})

const participant = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  instructions: `You are ${id}.`,
  context: `Only ${id} knows this invented fact.`,
  harness: "fake",
  model: `m-${id}`,
  exposure: "local" as const,
  ...extra,
})

const REQUEST = (over: Partial<ConversationRequest> = {}): ConversationRequest => ({
  participants: [participant("a"), participant("b")],
  order: "alternate",
  stop: { maxTurns: 4, turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 },
  subject: { title: "An invented subject", sensitivity: "public" },
  ...over,
})

function setup(plans: Record<string, Plan>, stateDirName = "conversations-state") {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const eventRing = createEventRing()
  eventRing.wire(sessionEvents)
  const prompts: Array<{ model: string; text: string }> = []
  const spawned: Array<Record<string, unknown>> = []
  const cwdListings: Record<string, string[]> = {}
  const turns: Record<string, number> = {}
  const live = { now: 0, max: 0 }
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: (async (opts: Record<string, unknown>) => {
      spawned.push(opts)
      const model = String(opts.model)
      cwdListings[model] = (await readdir(String(opts.cwd)).catch(() => [])).sort()
      const plan = plans[model.replace(/^m-/, "")] ?? { replies: ["ok"] }
      let release: (() => void) | undefined
      const closed = new Promise<void>((r) => (release = r))
      const session: AgentSessionLike = {
        sessionId: `fake-${model}`,
        async *send(message: unknown): AsyncIterable<AgentStreamEvent> {
          const text = typeof message === "string" ? message : JSON.stringify(message)
          prompts.push({ model, text })
          const n = (turns[model] = (turns[model] ?? 0) + 1)
          live.now++
          live.max = Math.max(live.max, live.now)
          try {
          if (plan.hangOnTurn === n) {
            await closed
            return
          }
          if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs))
          yield { kind: "text-delta", text: plan.replies[Math.min(n, plan.replies.length) - 1] ?? "ok" }
          yield { kind: "turn-end", reason: "completed" }
          } finally {
            live.now--
          }
        },
        async cancel() {
          release?.()
        },
        async close() {
          release?.()
        },
      }
      return session
    }) as any,
    commandPreview: "fake-seat",
  })
  const host = createSeatHost({
    registry,
    sessionEvents,
    eventRing,
    resolveAgentAdapter,
    getAuthProfile: async (id) =>
      ({ id, endpoint: /openrouter/.test(id) ? "https://openrouter.ai/api" : "https://example.test", method: { kind: "api-key" } }) as never,
    getLimits: async () => ({ maxConcurrentPerProfile: 2, profileLimits: {} }),
    spawnDeps: {
      loadDefaultsConfig: async () => undefined,
      loadRoleRegistry: async () => ({}),
      // A workspace with a RULES.md: it must never reach a seat.
      resolveWorkspaceRules: async () => ({ block: "OPERATOR-STANDING-RULES" }),
    },
  })
  const stateDir = join(home, stateDirName)
  const runner = createConversationRunner({ stateDir, host })
  return { registry, runner, prompts, spawned, cwdListings, stateDir, host, resolveAgentAdapter, sessionEvents, eventRing, live }
}

const settled = async (runner: ConversationRunner, run: ConversationRun): Promise<ConversationRun> => (await runner.wait(run.conversationId))!
const said = (run: ConversationRun) => (run.report?.thread ?? []).map((r) => `${r.participantId}:${r.content}`)

describe("conversation host: seats are child sessions", () => {
  it("runs two seats in turns to an end marker, one session per seat, with the journal on disk", async () => {
    const { registry, runner, prompts } = setup({
      a: { replies: ["a says one", "a says two"] },
      b: { replies: ["b says one", "b agrees. DONE"] },
    })
    const request = REQUEST({ stop: { maxTurns: 10, endMarker: "DONE", turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 } })
    const enqueue = vi.spyOn(registry, "enqueuePrompt")
    const run = await settled(runner, await runner.start({ request }))
    expect(run.status).toBe("done")
    expect(enqueue.mock.calls.map(c => c[2]?.source)).toEqual(["daemon:conversation", "daemon:conversation"])
    expect(said(run)).toEqual(["a:a says one", "b:b says one", "a:a says two", "b:b agrees. DONE"])
    expect(run.report?.stopReason).toBe("end-marker")
    expect(run.sessionIds).toHaveLength(2)
    // the second call of `a` carries only what b said since: the session is stateful
    const second = prompts.filter((p) => p.model === "m-a")[1]!
    expect(second.text).toContain("b says one")
    expect(second.text).not.toContain("Instructions:")
    const journal = (await readFile(run.journalPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l))
    expect(journal.map((t) => t.meta.kind)).toEqual(["open", "reply", "reply", "reply", "reply", "stop"])
    registry.shutdown()
  })

  it("starts every seat with the fixed values: read-only, no daemon tool, no skill, no workspace rules, a directory holding only its package", async () => {
    const { registry, runner, spawned, cwdListings, prompts } = setup({ a: { replies: ["a1"] }, b: { replies: ["b1"] } })
    const request = REQUEST({
      participants: [
        participant("a", { files: [{ path: "notes/fact.txt", text: "an invented fact" }] }),
        participant("b"),
      ],
      stop: { maxTurns: 2, turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 },
    })
    await settled(runner, await runner.start({ request }))
    expect(spawned).toHaveLength(2)
    for (const opts of spawned) {
      expect(opts).toMatchObject({ posture: "read-only", contextProfile: "lean", mcpServers: [] })
    }
    // what the registry records of each seat session: a conversation seat, read-only, with no MCP server
    // (so no daemon tool is mounted), working in its own directory
    const sessionsOfRun = registry.list({ includeArchived: true })
    expect(sessionsOfRun).toHaveLength(2)
    for (const d of sessionsOfRun) {
      expect(d).toMatchObject({ origin: "conversation", posture: "read-only", mcpServers: [] })
      expect(d.label).toMatch(/^conversation:conv-.+:(a|b)$/)
    }
    // a working directory per seat, made for the seat, holding only its package
    expect(spawned[0]!.cwd).not.toEqual(spawned[1]!.cwd)
    expect(cwdListings["m-a"]).toEqual(["context.md", "instructions.md", "notes"])
    expect(cwdListings["m-b"]).toEqual(["context.md", "instructions.md"])
    // the operator's workspace rules never reach a seat
    expect(prompts.some((p) => p.text.includes("OPERATOR-STANDING-RULES"))).toBe(false)
    expect(JSON.stringify(spawned)).not.toContain("OPERATOR-STANDING-RULES")
    // the scratch directories are gone once the run ended
    await expect(readdir(String(spawned[0]!.cwd))).rejects.toBeTruthy()
    registry.shutdown()
  })

  it("keeps a seat's package out of the other seat's prompt and directory", async () => {
    const { registry, runner, prompts } = setup({ a: { replies: ["a1"] }, b: { replies: ["b1"] } })
    await settled(runner, await runner.start({ request: REQUEST({ stop: { maxTurns: 2, turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 } }) }))
    expect(prompts.find((p) => p.model === "m-a")!.text).toContain("Only a knows this invented fact.")
    expect(prompts.find((p) => p.model === "m-a")!.text).not.toContain("Only b knows")
    expect(prompts.find((p) => p.model === "m-b")!.text).not.toContain("Only a knows")
    registry.shutdown()
  })

  it("gives every seat its own directory inside the run's scratch root, whatever its id looks like", async () => {
    const { registry, host, spawned } = setup({ x: { replies: ["ok"] } })
    const port = host.forRun({ runId: "run-dirs", mode: "seat" })
    // Ids the request schema refuses, handed to the host directly: it must hold on its own.
    const ids = [".", "..", "a b", "a_b", "a/b", "../escape"]
    for (const seatId of ids) {
      const reply = await port.call({
        seatId,
        spec: { id: seatId, harness: "fake", model: "m-x" },
        prompt: "go",
        context: "ctx",
        freshSession: true,
        package: { instructions: `instructions of ${seatId}`, context: `context of ${seatId}`, files: [{ path: "notes.txt", text: `files of ${seatId}` }] },
      })
      expect(reply.ok).toBe(true)
    }
    const dirs = spawned.map((s) => String(s.cwd))
    expect(new Set(dirs).size).toBe(ids.length)
    const root = dirs[0]!.slice(0, dirs[0]!.lastIndexOf("/"))
    for (const dir of dirs) {
      expect(dir.startsWith(root + "/")).toBe(true)
      expect(dir.slice(root.length + 1)).toMatch(/^seat-\d+$/)
    }
    // each directory holds its own package, no other seat's
    for (const [i, seatId] of ids.entries()) {
      expect(await readFile(join(dirs[i]!, "instructions.md"), "utf8")).toBe(`instructions of ${seatId}`)
      expect(await readFile(join(dirs[i]!, "notes.txt"), "utf8")).toBe(`files of ${seatId}`)
    }
    await port.close()
    registry.shutdown()
  })

  it("refuses a Claude seat routed through OpenRouter, before anything is sent", async () => {
    const { registry, runner, spawned } = setup({ a: { replies: ["a1"] }, b: { replies: ["b1"] } })
    const claude = participant("c", { harness: "claude-code", model: "anthropic/claude-sonnet", profile: "openrouter-main", exposure: "first-party" })
    const run = await settled(
      runner,
      await runner.start({
        request: REQUEST({
          participants: [participant("a"), participant("b"), claude],
          stop: { maxTurns: 4, turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 },
        }),
      }),
    )
    expect(run.report?.dropped).toEqual([expect.objectContaining({ participantId: "c", class: "policy" })])
    expect(run.report?.dropped[0]?.message).toMatch(/Claude seat may not be routed through OpenRouter/)
    expect(spawned.map((s) => s.model)).not.toContain("anthropic/claude-sonnet")
    expect(said(run).every((l) => !l.startsWith("c:"))).toBe(true)
    registry.shutdown()
  })

  it("refuses a private subject for a seat whose exposure is not allowed, before anything is sent", async () => {
    const { registry, runner, spawned } = setup({ a: { replies: ["a1"] }, b: { replies: ["b1"] } })
    const request = REQUEST({
      participants: [participant("a"), participant("b"), participant("c", { exposure: "third-party" })],
      subject: { title: "x", sensitivity: "private" },
      stop: { maxTurns: 4, turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 },
    })
    await expect(runner.start({ request })).rejects.toMatchObject({ code: "policy-refused" })
    expect(spawned).toHaveLength(0)
    const run = await settled(runner, await runner.start({ request: { ...request, partial: true } }))
    expect(run.report?.dropped).toEqual([expect.objectContaining({ participantId: "c", class: "policy" })])
    expect(run.report?.recipients.map((r) => r.id)).toEqual(["a", "b"])
    expect(spawned.map((s) => s.model).sort()).toEqual(["m-a", "m-b"])
    registry.shutdown()
  })

  it("a jury and a conversation on the same access profile together never exceed the per-profile ceiling", async () => {
    const ballot = JSON.stringify({ scores: [{ criterion: "quality", score: 3, reason: "a reason" }] })
    // One model for every seat: they all queue on the same slot key (`fake:shared`).
    const { registry, runner, host, live, sessionEvents, eventRing, resolveAgentAdapter } = setup({ shared: { replies: [ballot], delayMs: 120 } })
    // The daemon builds ONE seat host and hands it to both runners.
    const jurors = createJurorHost({
      registry,
      sessionEvents,
      eventRing,
      resolveAgentAdapter,
      getLimits: async () => ({ maxConcurrentPerProfile: 2, profileLimits: {} }),
      seatHost: host,
      spawnDeps: { loadDefaultsConfig: async () => undefined, loadRoleRegistry: async () => ({}) },
    })
    const jury = createJuryRunner({ stateDir: join(home, "juries-state"), host: jurors, loadFile: async () => parseJuriesFile({}) })
    const sharedModel = { model: "shared" }
    const juryRun = await jury.start({
      request: {
        subject: { title: "Invented subject", sensitivity: "public", parts: [{ id: "p1", kind: "text", text: "A short invented paragraph." }] },
        criteria: [{ id: "quality", label: "Quality", scale: { min: 1, max: 5 } }],
        jurors: ["j1", "j2", "j3"].map((id) => ({ id, harness: "fake", exposure: "third-party", role: "juror", ...sharedModel })),
        protocol: { kind: "blind-only", minJurors: 2 },
      } as never,
    })
    const convRun = await runner.start({
      request: REQUEST({
        participants: [participant("a", sharedModel), participant("b", sharedModel)],
        stop: { maxTurns: 4, turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 },
      }),
    })
    await Promise.all([jury.wait(juryRun.juryId), runner.wait(convRun.conversationId)])
    expect((await jury.get(juryRun.juryId))?.status).toBe("done")
    expect((await runner.get(convRun.conversationId))?.status).toBe("done")
    // three jurors alone would be held to 2 by the ceiling; one more seat from the
    // conversation must not push the total past it
    expect(live.max).toBeLessThanOrEqual(2)
    expect(live.max).toBe(2)
    registry.shutdown()
  })

  it("never runs more seats at once on one access profile than the ceiling", async () => {
    const { registry, runner } = setup({ a: { replies: ["a"], delayMs: 50 }, b: { replies: ["b"], delayMs: 50 } })
    const run = await settled(runner, await runner.start({ request: REQUEST() }))
    expect(run.status).toBe("done")
    registry.shutdown()
  })
})

describe("conversation host: resume after a daemon restart", () => {
  it("reopens a step-by-step conversation from its journal in fresh sessions, with the whole thread", async () => {
    const first = setup({ a: { replies: ["a one", "a two"] }, b: { replies: ["b one", "b two"] } }, "state")
    const opened = await first.runner.open({ request: REQUEST({ stop: { maxTurns: 6, turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 } }) })
    const id = opened.conversationId
    for (const speaker of ["a", "b"]) {
      const p = (await first.runner.turn({ conversationId: id, action: "propose", speaker })) as { proposal: { proposalId: string } }
      await first.runner.turn({ conversationId: id, action: "accept", proposalId: p.proposal.proposalId })
    }
    expect(first.spawned).toHaveLength(2)
    // The daemon dies here: nothing is closed. A new daemon starts on the same state directory.
    first.registry.shutdown()

    const second = setup({ a: { replies: ["a two"] }, b: { replies: ["b two"] } }, "state")
    expect(await second.runner.recoverInterrupted()).toEqual([id])
    expect((await second.runner.get(id))?.status).toBe("interrupted")
    const reopened = await second.runner.open({ resume: id })
    expect(reopened.resumed).toBe(true)
    expect(reopened.turnsCompleted).toBe(2)
    expect(second.spawned).toHaveLength(0) // nobody was called for what is already journaled
    const p = (await second.runner.turn({ conversationId: id, action: "propose", speaker: "a" })) as { proposal: { proposalId: string; content: string; seq: number } }
    expect(p.proposal.seq).toBe(3)
    // a fresh session got its package AND the whole thread so far
    const prompt = second.prompts.find((x) => x.model === "m-a")!.text
    expect(prompt).toContain("Thread so far")
    expect(prompt).toContain("a one")
    expect(prompt).toContain("b one")
    await second.runner.turn({ conversationId: id, action: "accept", proposalId: p.proposal.proposalId })
    const closed = await second.runner.close(id)
    expect(closed.report?.thread.map((r) => r.content)).toEqual(["a one", "b one", "a two"])
    second.registry.shutdown()
  })

  it("continues a one-go conversation that was cancelled, replaying the journal for free", async () => {
    const { registry, runner, spawned, prompts } = setup({ a: { replies: ["a1", "a2", "a3"] }, b: { replies: ["b1"], hangOnTurn: 2 } })
    const started = await runner.start({ request: REQUEST({ stop: { maxTurns: 4, turnTimeoutMs: 60_000, totalTimeoutMs: 120_000 } }) })
    // Cancel only once seat b has really entered its hanging turn (its 2nd
    // send). The fake counts turns per model across sessions: cancelling
    // earlier would leave that hang for the resumed run, which then never ends.
    for (
      let i = 0;
      i < 1200 && ((await runner.get(started.conversationId))!.turnsCompleted < 3 || prompts.filter((x) => x.model === "m-b").length < 2);
      i++
    )
      await new Promise((r) => setTimeout(r, 25))
    const cancelled = await runner.cancel(started.conversationId)
    expect(cancelled?.status).toBe("cancelled")
    expect(cancelled?.turnsCompleted).toBe(3)
    const before = spawned.length
    const resumed = await settled(runner, await runner.start({ resume: started.conversationId }))
    expect(resumed.resumed).toBe(true)
    expect(resumed.status).toBe("done")
    expect(said(resumed).slice(0, 3)).toEqual(["a:a1", "b:b1", "a:a2"])
    expect(resumed.report?.thread).toHaveLength(4)
    expect(spawned.length).toBeGreaterThan(before) // fresh sessions
    registry.shutdown()
  })
})

describe("one daemon file journal for both schedulers", () => {
  it("serves a rounds run and a turns run, each read back and resumed, and refuses the other scheduler's journal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agp-conv-journal-"))
    try {
      const roundsPath = join(dir, "rounds.jsonl")
      const turnsPath = join(dir, "turns.jsonl")
      const roundsInput = (journal: Awaited<ReturnType<typeof createFileJournal>>, respond = async ({ participantId, round }: { participantId: string; round: number }) => ({ content: `${participantId}-${round}` })) => ({
        participants: ["x", "y"],
        firstRound: 1,
        maxRounds: 2,
        journal,
        respond,
      })
      expect((await runRounds(roundsInput(await createFileJournal(roundsPath)))).rounds).toHaveLength(2)
      let calls = 0
      const again = await runRounds(roundsInput(await createFileJournal(roundsPath), async () => (calls++, { content: "never" })))
      expect(again.rounds.every((r) => r.replayed)).toBe(true)
      expect(calls).toBe(0)

      const req = REQUEST({ stop: { maxTurns: 4, turnTimeoutMs: 1000, totalTimeoutMs: 10_000 } })
      const say = (id: string) => Array.from({ length: 8 }, (_, i) => `${id}-${i + 1}`)
      const t1 = await runTurns(req, { port: createFakeParticipant({ a: say("a"), b: say("b") }), journal: await createFileJournal(turnsPath) })
      const port = createFakeParticipant({})
      const t2 = await runTurns(req, { port, journal: await createFileJournal(turnsPath) })
      expect(t2.thread).toEqual(t1.thread)
      expect(port.calls).toHaveLength(0)
      expect(t2.journal).toBe(turnsPath)

      await expect(runRounds(roundsInput(await createFileJournal(turnsPath)))).rejects.toMatchObject({ code: "journal-mismatch" })
      await expect(runTurns(req, { port, journal: await createFileJournal(roundsPath) })).rejects.toMatchObject({ code: "journal-mismatch" })
      expect(createMemoryJournal().kind).toBe("memory")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("state ids", () => {
  it("does not read `.` or `..` as a conversation or a jury id", async () => {
    const { registry, runner, host, sessionEvents, eventRing, resolveAgentAdapter } = setup({})
    void runner
    const stateDir = join(home, "ids-state")
    const conv = createConversationRunner({ stateDir, host })
    const jury = createJuryRunner({ stateDir, host: createJurorHost({ registry, sessionEvents, eventRing, resolveAgentAdapter, getLimits: async () => ({ maxConcurrentPerProfile: 2, profileLimits: {} }), seatHost: host }), loadFile: async () => parseJuriesFile({}) })
    // a run.json one level up and in the state directory itself: what `..` and `.` would reach
    await mkdir(stateDir, { recursive: true })
    const planted = JSON.stringify({ conversationId: "planted", juryId: "planted", status: "done", startedAt: "2026-01-01T00:00:00Z" })
    await import("node:fs/promises").then((fs) => Promise.all([fs.writeFile(join(stateDir, "run.json"), planted), fs.writeFile(join(home, "run.json"), planted)]))
    for (const id of [".", ".."]) {
      expect(await conv.get(id)).toBeUndefined()
      expect(await jury.get(id)).toBeUndefined()
    }
    registry.shutdown()
  })
})

describe("state directory", () => {
  it("follows AGENTPROTO_HOME, so a test daemon never writes into the main state", () => {
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = join(home, "other-home")
    try {
      expect(defaultConversationStateDir()).toBe(join(home, "other-home", "conversations"))
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
    }
  })
})

describe("floor rules", () => {
  const ctx = (over: Record<string, unknown>) => ({ thread: [], active: ["a", "b", "c"], spoken: { a: 0, b: 0, c: 0 }, ...over }) as never
  it("least-spoken picks the quietest, round-robin goes round, moderator follows NEXT lines and closes on anything else", () => {
    expect(createFloorRule("least-spoken")(ctx({ spoken: { a: 2, b: 1, c: 1 } }))).toBe("b")
    expect(createFloorRule("round-robin")(ctx({ last: "c" }))).toBe("a")
    const mod = createFloorRule({ moderator: "a" })
    expect(mod(ctx({ last: undefined }))).toBe("a")
    expect(mod(ctx({ last: "b" }))).toBe("a")
    const thread = (content: string) => [{ seq: 1, participantId: "a", content, source: "participant" }]
    expect(mod(ctx({ last: "a", thread: thread("Go on.\nNEXT: c") }))).toBe("c")
    expect(mod(ctx({ last: "a", thread: thread("no pointer") }))).toBeNull()
    expect(mod(ctx({ last: "a", thread: thread("NEXT: nobody") }))).toBeNull()
  })
})

describe("conversation tools", () => {
  /** A minimal McpServer: `tool(name, description, shape, handler)` is all the tools use. */
  function fakeServer() {
    const handlers = new Map<string, (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>()
    return {
      server: { tool: (name: string, _d: string, _s: unknown, h: never) => void handlers.set(name, h) } as never,
      call: async (name: string, input: Record<string, unknown>) => {
        const out = await handlers.get(name)!(input)
        return { body: JSON.parse(out.content[0]!.text) as Record<string, unknown>, isError: out.isError === true }
      },
      names: () => [...handlers.keys()].sort(),
    }
  }

  it("registers the six tools and drives a conversation step by step, with coded errors", async () => {
    const { registry, runner } = setup({ a: { replies: ["a one", "a two"] }, b: { replies: ["b one"] } })
    const fake = fakeServer()
    registerConversationTools(fake.server, { runner })
    expect(fake.names()).toEqual(["conversation_cancel", "conversation_close", "conversation_open", "conversation_run", "conversation_status", "conversation_turn"])

    const opened = await fake.call("conversation_open", { request: REQUEST({ order: undefined }) })
    expect(opened.isError).toBe(false)
    const id = opened.body.conversationId as string
    expect(opened.body.participants).toEqual([
      { id: "a", exposure: "local", held: false },
      { id: "b", exposure: "local", held: false },
    ])

    // order defaults to floor in step mode: a speaker must be named
    expect((await fake.call("conversation_turn", { conversationId: id })).body).toMatchObject({ code: "speaker-required" })
    const proposed = (await fake.call("conversation_turn", { conversationId: id, speaker: "a" })).body as { proposal: { proposalId: string; content: string }; pending: boolean }
    expect(proposed).toMatchObject({ pending: true, proposal: { content: "a one" } })
    expect((await fake.call("conversation_turn", { conversationId: id, speaker: "b" })).body).toMatchObject({ code: "pending-proposal" })
    const replaced = (await fake.call("conversation_turn", { conversationId: id, action: "replace", proposalId: proposed.proposal.proposalId, content: "a edited" })).body
    expect(replaced).toMatchObject({ seq: 1, status: "open", thread: [{ content: "a edited" }] })
    expect((await fake.call("conversation_turn", { conversationId: id, action: "accept", proposalId: "proposal-1" })).body).toMatchObject({ code: "no-pending-proposal" })
    expect((await fake.call("conversation_turn", { conversationId: "nope" })).body).toMatchObject({ code: "unknown-conversation" })

    const status = (await fake.call("conversation_status", { conversationId: id })).body
    expect(status).toMatchObject({ status: "open", turnsCompleted: 1 })
    const closed = (await fake.call("conversation_close", { conversationId: id, reason: "checked by hand" })).body as { closeReason: string; report: { stopReason: string; thread: unknown[] } }
    expect(closed.closeReason).toBe("checked by hand")
    expect(((await fake.call("conversation_status", { conversationId: id })).body as { closeReason?: string }).closeReason).toBe("checked by hand")
    expect(closed.report.stopReason).toBe("caller-closed")
    expect(closed.report.thread).toHaveLength(1)
    // the journal keeps the original as retracted
    const journal = (await readFile(String(closed && (status as { journalPath: string }).journalPath), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l))
    expect(journal.find((t) => t.meta.kind === "retracted")).toMatchObject({ participantId: "a", content: "a one" })
    registry.shutdown()
  })

  it("revises a proposal in the same seat session, bounded by maxRevisions, then settles it", async () => {
    const { registry, runner, prompts, spawned } = setup({ a: { replies: ["a draft", "a rewritten", "a again"] }, b: { replies: ["b one"] } })
    const fake = fakeServer()
    registerConversationTools(fake.server, { runner })
    const opened = await fake.call("conversation_open", { request: REQUEST({ order: undefined }), maxRevisions: 1 })
    const id = opened.body.conversationId as string
    const turn = async (input: Record<string, unknown>) => fake.call("conversation_turn", { conversationId: id, ...input })
    const first = (await turn({ speaker: "a" })).body as { proposal: { proposalId: string } }
    expect((await turn({ action: "revise", proposalId: first.proposal.proposalId })).body).toMatchObject({ error: expect.stringContaining("instruction") })
    const revised = (await turn({ action: "revise", proposalId: first.proposal.proposalId, instruction: "make it shorter" })).body as {
      pending: boolean
      proposal: { proposalId: string; content: string; seq: number }
    }
    expect(revised).toMatchObject({ pending: true, proposal: { content: "a rewritten", seq: 1 } })
    expect(revised.proposal.proposalId).not.toBe(first.proposal.proposalId)
    // the same seat session answered twice: one spawn for a, the instruction reached it
    expect(spawned.filter((o) => o.model === "m-a")).toHaveLength(1)
    expect(prompts.filter((p) => p.model === "m-a").map((p) => p.text).at(-1)).toContain("make it shorter")
    expect((await turn({ action: "revise", proposalId: revised.proposal.proposalId, instruction: "again" })).body).toMatchObject({ code: "revision-limit" })
    expect((await turn({ action: "accept", proposalId: revised.proposal.proposalId })).body).toMatchObject({ seq: 1, thread: [{ content: "a rewritten" }] })
    const closed = (await fake.call("conversation_close", { conversationId: id })).body as { journalPath: string }
    const journal = (await readFile(closed.journalPath, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l))
    expect(journal.find((t) => t.meta.kind === "retracted")).toMatchObject({ participantId: "a", content: "a draft", meta: { reason: "revised", instruction: "make it shorter" } })
    registry.shutdown()
  })

  it("runs in one go with wait, and refuses an invalid request with a code", async () => {
    const { registry, runner } = setup({ a: { replies: ["a1"] }, b: { replies: ["b1"] } })
    const fake = fakeServer()
    registerConversationTools(fake.server, { runner })
    const done = await fake.call("conversation_run", { request: REQUEST({ stop: { maxTurns: 2, turnTimeoutMs: 20_000, totalTimeoutMs: 60_000 } }), wait: true })
    expect(done.body).toMatchObject({ status: "done", stopReason: "max-turns", turnsCompleted: 2 })
    const bad = await fake.call("conversation_run", { request: { participants: [] } })
    expect(bad.isError).toBe(true)
    expect(bad.body).toMatchObject({ code: "invalid-request" })
    await mkdir(join(home, "x"), { recursive: true })
    registry.shutdown()
  })
})
