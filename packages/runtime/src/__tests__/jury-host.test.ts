/**
 * The jury host end to end against a REAL sessions registry + event bus +
 * event ring: every juror is a child session spawned through
 * `spawnAgentSession` and waited on through `monitorSessionWait`. Only the
 * adapter is fake: its session plays the juror by answering the ballot or the
 * debate prompt it is sent.
 *
 * HOME is pointed at a temp dir so the spawn core's real config reads see
 * nothing.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { JuryReport, JuryRequest, JurorSpec } from "@agentproto/jury"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions.js"
import { createSessionEventBus } from "../session-event-bus.js"
import { createEventRing } from "../event-ring.js"
import type { AgentAdapterResolver } from "../http-server.js"
import { createJurorHost, KeyedSemaphore } from "../jury-juror-host.js"
import { createJuryRunner, type JuryRun, type JuryRunner } from "../jury-runner.js"
import { JuryConfigError, loadJuriesFile, parseJuriesFile, resolveJuryRequest, type JuriesFile } from "../jury-config.js"

vi.setConfig({ testTimeout: 30_000 })

/** How a fake juror answers. Keyed by the juror's `model`. */
interface Plan {
  /** Blind score. */
  blind: number
  /** Score the juror moves to in debate (default: keeps `blind`). */
  debate?: number
  /** Delay before every answer, ms. */
  delayMs?: number
  /** Never answers the debate prompt (until its session is closed). */
  hangOnDebate?: boolean
  /** The juror's session dies instead of answering. */
  hangAlways?: boolean
}

const ballot = (score: number) =>
  JSON.stringify({ scores: [{ criterion: "quality", score, reason: `I read the subject and it is a ${score}` }] })
const debate = (action: "keep" | "revise", score: number) =>
  JSON.stringify({ responses: [{ criterion: "quality", action, score, argument: `holding ${score} after reading the others`, replyTo: "A" }] })

let home: string
let prevHome: string | undefined
beforeEach(async () => {
  prevHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-jury-host-"))
  process.env.HOME = home
})
afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  await rm(home, { recursive: true, force: true })
})

const REQUEST = (jurors: JurorSpec[], extra: Record<string, unknown> = {}, protocol: Record<string, unknown> = {}): JuryRequest => ({
  subject: { title: "Invented subject", sensitivity: "public", parts: [{ id: "p1", kind: "text", text: "A short invented paragraph." }] },
  criteria: [{ id: "quality", label: "Quality", scale: { min: 1, max: 5 } }],
  jurors,
  protocol: { minJurors: 2, ...protocol },
  ...extra,
})
const juror = (id: string, extra: Partial<JurorSpec> = {}): JurorSpec =>
  ({ id, harness: "fake", model: `m-${id}`, exposure: "third-party", role: "juror", ...extra }) as JurorSpec

function setup(plans: Record<string, Plan>, limits: Partial<JuriesFile> = {}) {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const eventRing = createEventRing()
  eventRing.wire(sessionEvents)
  const prompts: Array<{ model: string; text: string }> = []
  const spawned: Array<Record<string, unknown>> = []
  const live = { now: 0, max: 0 }
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    startSession: (async (opts: Record<string, unknown>) => {
      spawned.push(opts)
      const model = String(opts.model)
      const plan = plans[model.replace(/^m-/, "")] ?? plans[model] ?? { blind: 3 }
      let release: (() => void) | undefined
      const closed = new Promise<void>((r) => (release = r))
      const session: AgentSessionLike = {
        sessionId: `fake-${model}`,
        async *send(message: unknown): AsyncIterable<AgentStreamEvent> {
          const text = typeof message === "string" ? message : JSON.stringify(message)
          prompts.push({ model, text })
          live.now++
          live.max = Math.max(live.max, live.now)
          try {
            if (plan.hangAlways || (plan.hangOnDebate && /Debate round/.test(text))) {
              await closed
              return
            }
            if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs))
            const inDebate = /Debate round/.test(text)
            const score = inDebate ? (plan.debate ?? plan.blind) : plan.blind
            yield { kind: "text-delta", text: inDebate ? debate(score === plan.blind ? "keep" : "revise", score) : ballot(score) }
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
    commandPreview: "fake-juror",
  })
  const host = createJurorHost({
    registry,
    sessionEvents,
    eventRing,
    resolveAgentAdapter,
    getAuthProfile: async (id) =>
      ({ id, endpoint: /openrouter/.test(id) ? "https://openrouter.ai/api" : "https://example.test", method: { kind: "api-key" } }) as never,
    getLimits: async () => ({ maxConcurrentPerProfile: 2, profileLimits: {}, ...limits }),
    spawnDeps: {
      loadDefaultsConfig: async () => undefined,
      loadRoleRegistry: async () => ({}),
      // A workspace with a RULES.md: it must never reach a juror.
      resolveWorkspaceRules: async () => ({ block: "OPERATOR-STANDING-RULES" }),
    },
  })
  const file: JuriesFile = parseJuriesFile({ juries: { demo: { jurors: [juror("a"), juror("b"), juror("c")] } }, ...limits })
  const stateDir = join(home, "juries-state")
  const runner = createJuryRunner({ stateDir, host, loadFile: async () => file })
  return { registry, runner, prompts, spawned, live, stateDir, host }
}

const settled = async (runner: JuryRunner, run: JuryRun): Promise<JuryRun> => (await runner.wait(run.juryId))!

describe("jury host — child juror sessions", () => {
  it("runs a three-juror jury to a full report, one session per juror for the whole run", async () => {
    const { registry, runner, prompts, spawned } = setup({ a: { blind: 3 }, b: { blind: 3 }, c: { blind: 4, debate: 3 } })
    const run = await settled(runner, await runner.start({ request: REQUEST([juror("a"), juror("b"), juror("c")]) }))
    expect(run.status).toBe("done")
    const report = run.report as JuryReport
    expect(report.status).toBe("consensus")
    expect(report.final[0]).toMatchObject({ criterion: "quality", score: 3, agreed: true })
    expect(report.blind.c?.[0]?.score).toBe(4)
    expect(report.changes).toHaveLength(1)
    expect(report.recipients.map((r) => r.jurorId).sort()).toEqual(["a", "b", "c"])
    expect(report.journal).toBe(run.journalPath)
    // Three sessions, not six: the debate was a follow-up in the same session.
    expect(spawned).toHaveLength(3)
    expect(spawned.every((o) => JSON.stringify(o.mcpServers ?? []) === "[]")).toBe(true)
    expect(prompts.filter((p) => p.model === "m-c")).toHaveLength(2)
    expect(prompts.some((p) => p.text.includes("OPERATOR-STANDING-RULES"))).toBe(false)
    expect(prompts.filter((p) => /Debate round/.test(p.text))).toHaveLength(3)
    // Posture and role of a juror session.
    const sessions = registry.list({ includeArchived: true })
    expect(sessions).toHaveLength(3)
    for (const s of sessions) {
      expect(s.label).toMatch(/^jury:/)
      expect(s.status).toBe("killed")
    }
    expect(report.traces.sessions.a?.sessionIds).toHaveLength(1)
    expect(run.sessionIds).toHaveLength(3)
    registry.shutdown()
  })

  it("refuses a Claude juror routed through OpenRouter, before anything is sent", async () => {
    const { registry, runner, spawned } = setup({ a: { blind: 3 }, b: { blind: 3 } })
    const claude = juror("c", { harness: "claude-code", model: "anthropic/claude-sonnet", profile: "openrouter-main", exposure: "first-party" })
    const run = await settled(runner, await runner.start({ request: REQUEST([juror("a"), juror("b"), claude]) }))
    const report = run.report as JuryReport
    expect(report.dropped).toEqual([expect.objectContaining({ jurorId: "c", class: "policy", round: 0 })])
    expect(report.dropped[0]?.message).toMatch(/Claude juror may not be routed through OpenRouter/)
    expect(spawned.map((s) => s.model)).not.toContain("anthropic/claude-sonnet")
    expect(report.status).toBe("consensus")
    registry.shutdown()
  })

  it("does not refuse a non-Claude juror on an unrelated profile", async () => {
    const { registry, runner } = setup({ a: { blind: 3 }, b: { blind: 3 } })
    const run = await settled(runner, await runner.start({ request: REQUEST([juror("a"), juror("b")]) }))
    expect((run.report as JuryReport).dropped).toEqual([])
    registry.shutdown()
  })

  it("a juror whose session dies on the way is dropped, and the jury goes on without it", async () => {
    const { registry, runner } = setup({ a: { blind: 3 }, b: { blind: 3 }, c: { blind: 3, hangAlways: true } })
    const started = await runner.start({ request: REQUEST([juror("a"), juror("b"), juror("c")]) })
    // Kill the third juror's session once it exists.
    for (let i = 0; i < 100; i++) {
      const s = registry.list({ includeArchived: true }).find((x) => x.label?.endsWith(":c"))
      if (s) {
        registry.kill(s.id)
        break
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    const run = await settled(runner, started)
    const report = run.report as JuryReport
    expect(report.dropped).toEqual([expect.objectContaining({ jurorId: "c", class: "empty", round: 0 })])
    expect(report.status).toBe("consensus")
    expect(report.blind.c).toBeUndefined()
    registry.shutdown()
  })

  it("a private subject is never sent to a juror whose exposure is not allowed", async () => {
    const { registry, runner, spawned } = setup({ a: { blind: 3 }, b: { blind: 3 }, c: { blind: 3 } })
    const request = REQUEST(
      [juror("a", { exposure: "local" }), juror("b", { exposure: "local" }), juror("c", { exposure: "third-party" })],
      {},
      { allowExposure: ["local"] },
    )
    request.subject.sensitivity = "private"
    const run = await settled(runner, await runner.start({ request }))
    const report = run.report as JuryReport
    expect(report.dropped).toEqual([expect.objectContaining({ jurorId: "c", class: "policy", round: 0 })])
    expect(report.recipients.map((r) => r.jurorId).sort()).toEqual(["a", "b"])
    expect(spawned.map((s) => s.model).sort()).toEqual(["m-a", "m-b"])
    registry.shutdown()
  })

  it("never runs more jurors at once on one access profile than the ceiling", async () => {
    // Four jurors, one launch (same adapter and model, no profile): the
    // ceiling of 2 queues the other two.
    const model = "shared"
    const { registry, runner, live } = setup({ shared: { blind: 3, delayMs: 150 } }, { maxConcurrentPerProfile: 2 })
    const jurors = ["a", "b", "c", "d"].map((id) => juror(id, { model }))
    const run = await settled(runner, await runner.start({ request: REQUEST(jurors, {}, { maxRounds: 0 }) }))
    expect((run.report as JuryReport).status).toBe("consensus")
    expect(live.max).toBe(2)
    registry.shutdown()
  })

  it("five juries started together respect the same ceiling", async () => {
    const { registry, runner, live } = setup({ shared: { blind: 3, delayMs: 80 } }, { maxConcurrentPerProfile: 2 })
    const jurors = ["a", "b"].map((id) => juror(id, { model: "shared" }))
    const runs = await Promise.all(
      Array.from({ length: 5 }, () => runner.start({ request: REQUEST(jurors, {}, { maxRounds: 0 }) })),
    )
    const done = await Promise.all(runs.map((r) => settled(runner, r)))
    expect(done.map((r) => (r.report as JuryReport).status)).toEqual(Array(5).fill("consensus"))
    expect(live.max).toBe(2)
    registry.shutdown()
  })

  it("cancelling kills the juror sessions and keeps the journal; resume goes on from the last complete round", async () => {
    const hang = setup({ a: { blind: 3 }, b: { blind: 3 }, c: { blind: 4, debate: 3, hangOnDebate: true } })
    const started = await hang.runner.start({ request: REQUEST([juror("a"), juror("b"), juror("c")]) })
    // Wait until the blind round is journaled and the debate has begun.
    for (let i = 0; i < 200 && !hang.prompts.some((p) => /Debate round/.test(p.text)); i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    const cancelled = await hang.runner.cancel(started.juryId)
    expect(cancelled?.status).toBe("cancelled")
    expect(hang.registry.list({ includeArchived: true }).every((s) => s.status === "killed")).toBe(true)
    const journal = (await readFile(cancelled!.journalPath, "utf8")).trim().split("\n")
    expect(journal.some((l) => JSON.parse(l).meta?.kind === "round-end")).toBe(true)
    hang.registry.shutdown()

    // A new daemon: same state dir, jurors that answer now.
    const fresh = setup({ a: { blind: 3 }, b: { blind: 3 }, c: { blind: 4, debate: 3 } })
    const runner2 = createJuryRunner({ stateDir: hang.stateDir, host: fresh.host, loadFile: async () => parseJuriesFile({}) })
    const priorSpent = journal.reduce((n, l) => n + (JSON.parse(l).meta?.cost?.usd ?? 0), 0)
    const resumedStart = await runner2.start({ resume: started.juryId })
    expect(resumedStart.spentUsd).toBe(priorSpent)
    const resumed = await settled(runner2, resumedStart)
    expect(resumed.status).toBe("done")
    expect(resumed.resumed).toBe(true)
    expect((resumed.report as JuryReport).status).toBe("consensus")
    // The blind round was NOT replayed: the first prompt of each fresh session
    // is the debate round, carrying the full context.
    const blindPrompts = fresh.prompts.filter((p) => /Answer with one JSON object and nothing else:\n\{"scores"/.test(p.text) && !/Debate round/.test(p.text))
    expect(blindPrompts).toHaveLength(0)
    expect(fresh.prompts.filter((p) => /Debate round/.test(p.text))).toHaveLength(3)
    fresh.registry.shutdown()
  })

  it("marks a run a previous daemon left running as interrupted, and resumes it", async () => {
    const { registry, runner, stateDir } = setup({ a: { blind: 3 }, b: { blind: 3 } })
    const id = "jury-left-running"
    await mkdir(join(stateDir, id), { recursive: true })
    const request = REQUEST([juror("a"), juror("b")])
    await writeFile(
      join(stateDir, id, "run.json"),
      JSON.stringify({ juryId: id, status: "running", startedAt: new Date().toISOString(), request, sessionIds: [], roundsCompleted: 0, journalPath: join(stateDir, id, "journal.jsonl") }),
    )
    expect(await runner.recoverInterrupted()).toEqual([id])
    expect((await runner.get(id))?.status).toBe("interrupted")
    const resumed = await settled(runner, await runner.start({ resume: id }))
    expect(resumed.status).toBe("done")
    await expect(runner.start({ resume: id })).rejects.toThrow(/already complete/)
    registry.shutdown()
  })

  it("a resumed run can be given a higher per-jury ceiling, and keeps its first one otherwise", async () => {
    const { registry, host, stateDir } = setup({})
    const seen: Array<number | undefined> = []
    const runner = createJuryRunner({
      stateDir: join(stateDir, "cap"),
      host,
      loadFile: async () => parseJuriesFile({}),
      run: async (req) => {
        seen.push(req.protocol?.maxCostUsd)
        return { status: "interrupted", cost: { totalUsd: 0.1 } } as unknown as JuryReport
      },
    })
    const first = await settled(runner, await runner.start({ request: REQUEST([juror("a"), juror("b")], {}, { maxCostUsd: 0.2 }) }))
    expect(first.status).toBe("interrupted")
    await settled(runner, await runner.start({ resume: first.juryId }))
    await settled(runner, await runner.start({ resume: first.juryId, maxCostUsd: 1 }))
    expect(seen).toEqual([0.2, 0.2, 1])
    registry.shutdown()
  })

  it("an unknown jury name is a clear error that lists the known names", async () => {
    const { registry, runner } = setup({})
    const request = REQUEST([juror("a")])
    delete (request as { jurors?: unknown }).jurors
    await expect(runner.start({ request: { ...request, jury: "nope" } })).rejects.toThrow(/jury "nope" is not defined in juries.json \(known: demo\)/)
    await expect(runner.start({ request: { ...request, jury: "nope" } })).rejects.toBeInstanceOf(JuryConfigError)
    registry.shutdown()
  })

  it("resolves a named jury into jurors, its protocol under the request's own", async () => {
    const file = parseJuriesFile({ juries: { demo: { protocol: { maxRounds: 1, tolerance: 1 }, jurors: [juror("a"), juror("b")] } } })
    const resolved = resolveJuryRequest({ ...REQUEST([]), jurors: undefined, jury: "demo", protocol: { tolerance: 0 } } as JuryRequest, file)
    expect(resolved.jurors?.map((j) => j.id)).toEqual(["a", "b"])
    expect(resolved.protocol).toMatchObject({ maxRounds: 1, tolerance: 0 })
  })

  it("stops starting juries in a batch once its spending ceiling is reached", async () => {
    const report = { status: "consensus", cost: { totalUsd: 0.6 } } as unknown as JuryReport
    const { registry, host, stateDir } = setup({})
    const runner = createJuryRunner({
      stateDir: join(stateDir, "batch"),
      host,
      loadFile: async () => parseJuriesFile({}),
      run: async () => report,
    })
    const request = REQUEST([juror("a"), juror("b")], { batchId: "b1" })
    const first = await settled(runner, await runner.start({ request, batchMaxCostUsd: 0.5 }))
    expect(first.maxCostUsd).toBe(0.5)
    await expect(runner.start({ request, batchMaxCostUsd: 0.5 })).rejects.toThrow(/batch "b1" has reached its spending ceiling/)
    registry.shutdown()
  })
})

describe("juries.json", () => {
  it("is an empty configuration when absent and an error when invalid", async () => {
    expect(await loadJuriesFile(join(home, "missing.json"))).toMatchObject({ maxConcurrentPerProfile: 2, juries: {} })
    const bad = join(home, "bad.json")
    await writeFile(bad, JSON.stringify({ juries: { x: { jurors: [] } } }))
    await expect(loadJuriesFile(bad)).rejects.toThrow(/juries.json is invalid/)
    await writeFile(bad, "{not json")
    await expect(loadJuriesFile(bad)).rejects.toThrow(/not valid JSON/)
  })

  it("accepts the neutral example shipped with the package", async () => {
    const example = JSON.parse(await readFile(join(__dirname, "../../../jury/examples/juries.example.json"), "utf8"))
    expect(Object.keys(parseJuriesFile(example).juries)).toContain("default")
  })
})

describe("KeyedSemaphore", () => {
  it("queues past the limit in order and frees a slot on release", async () => {
    const sem = new KeyedSemaphore()
    const r1 = await sem.acquire("k", 1)
    const order: number[] = []
    const p2 = sem.acquire("k", 1).then((r) => (order.push(2), r))
    const p3 = sem.acquire("k", 1).then((r) => (order.push(3), r))
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual([])
    r1()
    ;(await p2)()
    ;(await p3)()
    expect(order).toEqual([2, 3])
    expect(sem.inUse("k")).toBe(0)
  })

  it("a waiter that aborts leaves the queue", async () => {
    const sem = new KeyedSemaphore()
    const r1 = await sem.acquire("k", 1)
    const ac = new AbortController()
    const waiting = sem.acquire("k", 1, ac.signal)
    ac.abort()
    await expect(waiting).rejects.toThrow(/aborted/)
    r1()
    expect(sem.inUse("k")).toBe(0)
  })
})
