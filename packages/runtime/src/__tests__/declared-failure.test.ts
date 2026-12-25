/**
 * A session launched by a scheduled job has no parent. It can still declare
 * that its run failed with `message_parent` kind "blocker": the run is then
 * recorded as `errored` (`reason: "declared-failure"`), counted against the
 * job's pause threshold, and the job's live owner (else its creator session,
 * else the operator's webhook) is told once.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerAgentTools } from "../agent-tools.js"
import { createCronScheduler, type CronTurnObservation, type CronTurnObserver } from "../automation/cron-scheduler.js"
import { DECLARED_FAILURE_MAX_CHARS, sanitizeDeclaration, setOperatorChannelProbe } from "../automation/declared-failure.js"
import { resolveCronRunOk } from "../automation/cron-run-triage.js"
import { classifyFollowEvent, DEFAULT_FOLLOW_TRIAGE_RULES } from "../orchestration/follow-triage.js"
import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"
import { createSessionsRegistry, type SessionDescriptor, type SessionsRegistry } from "../sessions/sessions.js"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions/sessions.js"
import { createWebhookNotifier } from "../webhook-notifier.js"

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: "acp_test",
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

function spawnNode(registry: SessionsRegistry, extra: { origin?: string; parentSessionId?: string } = {}): SessionDescriptor {
  return registry.spawnAgent({
    workspaceSlug: "w",
    cwd: "/tmp",
    agentSession: fakeAgentSession(),
    adapterSlug: "mock",
    depth: 0,
    ...extra,
  })
}

const textOf = (result: unknown): string => (result as { content: Array<{ text: string }> }).content[0]!.text
const isError = (result: unknown): boolean => (result as { isError?: boolean }).isError === true

describe("a scheduled session with no parent declares a failed run", () => {
  const dirs: string[] = []
  const closers: Array<() => void | Promise<void>> = []

  afterEach(async () => {
    setOperatorChannelProbe(undefined)
    for (const close of closers.splice(0)) await close()
    for (const d of dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true })
      } catch {
        /* ignore */
      }
    }
    vi.restoreAllMocks()
  })

  /** A real registry and scheduler; a scheduled spawn creates a parentless session. */
  function world(observeTurn?: CronTurnObserver, keepOutput?: (jobId: string) => boolean) {
    const workspace = mkdtempSync(join(tmpdir(), "declared-failure-"))
    dirs.push(workspace)
    const sessionEvents = createSessionEventBus()
    const events: SessionEvent[] = []
    sessionEvents.onAny(ev => events.push(ev))
    const registry = createSessionsRegistry({ persist: false, sessionEvents })
    const sent = vi.spyOn(registry, "sendMessage").mockResolvedValue({ queued: false, urgencyApplied: "next-turn" } as never)
    const spawned: string[] = []
    const reuse: { id?: string } = {}
    const dispatchTool = vi.fn(async () => {
      // `agent_start` handing back a session that already existed (`deduped`).
      if (reuse.id) return { content: [{ type: "text", text: JSON.stringify({ id: reuse.id, deduped: true, dedupeSource: "explicit" }) }] }
      const d = spawnNode(registry, { origin: "cron:job" })
      spawned.push(d.id)
      return { content: [{ type: "text", text: JSON.stringify({ id: d.id }) }] }
    })
    const scheduler = createCronScheduler({
      sessionEvents,
      registry,
      dispatchTool,
      workspace,
      ...(observeTurn ? { observeTurn } : {}),
      ...(keepOutput ? { keepOutput } : {}),
    })
    closers.push(() => scheduler.shutdown())
    return { registry, scheduler, sessionEvents, events, sent, spawned, reuse }
  }

  async function callParent(registry: SessionsRegistry, callerSessionId: string, args: Record<string, unknown>) {
    const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
    registerAgentTools(server, { registry, callerSessionId })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "test", version: "0.0.1" })
    await client.connect(clientTransport)
    try {
      return await client.callTool({ name: "message_parent", arguments: args })
    } finally {
      await client.close()
    }
  }

  const agentAction = { kind: "agent", adapter: "mock", prompt: "work" } as const

  /** A first turn that waits for `gate`, then ends cleanly like any other. */
  const gatedObserver = (gate: Promise<void>): CronTurnObserver => async (): Promise<CronTurnObservation> => {
    await gate
    return { outcome: "produced", tokensOut: 5 }
  }

  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>(r => {
      resolve = r
    })
    return { promise, resolve }
  }

  const toOwner = (sent: ReturnType<typeof world>["sent"], id: string) =>
    sent.mock.calls.map(c => c[0] as { to: string; kind: string; text: string }).filter(m => m.to === id)

  it("records the run as errored, counts it, and tells the live owner once", async () => {
    const gate = deferred()
    const w = world(gatedObserver(gate.promise))
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id, maxConsecutiveFailures: 3 })

    const started = await w.scheduler.run(job.id, { wait: false })
    const sessionId = started.sessionId!
    const reply = await callParent(w.registry, sessionId, { message: "the database is down", kind: "blocker" })
    expect(isError(reply)).toBe(false)
    expect(JSON.parse(textOf(reply))).toMatchObject({ ok: true, declaredFailure: true, delivered: "owner", recipient: owner.id })

    gate.resolve()
    await vi.waitFor(() => expect(w.scheduler.runs({ jobId: job.id }).runs).toHaveLength(1))
    const [run] = w.scheduler.runs({ jobId: job.id }).runs
    expect(run).toMatchObject({ ok: false, outcome: "errored", reason: "declared-failure", sessionId })
    expect(run!.error).toContain("the database is down")
    expect(w.scheduler.get(job.id)).toMatchObject({ lastOutcome: "errored", consecutiveFailures: 1, active: true })
    const notices = toOwner(w.sent, owner.id)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: "blocker" })
    expect(notices[0]!.text).toContain("the database is down")
  })

  it("keeps the first reason and sends nothing more when the agent declares twice", async () => {
    const gate = deferred()
    const w = world(gatedObserver(gate.promise))
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: false })

    const first = await callParent(w.registry, sessionId!, { message: "first reason", kind: "blocker" })
    const second = await callParent(w.registry, sessionId!, { message: "second reason", kind: "blocker" })
    expect(JSON.parse(textOf(first)).duplicate).toBeUndefined()
    expect(JSON.parse(textOf(second))).toMatchObject({ ok: true, duplicate: true, delivered: "owner" })

    gate.resolve()
    await vi.waitFor(() => expect(w.scheduler.runs({ jobId: job.id }).runs).toHaveLength(1))
    expect(toOwner(w.sent, owner.id)).toHaveLength(1)
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]!.error).toContain("first reason")
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]!.error).not.toContain("second reason")
    expect(w.scheduler.get(job.id)?.consecutiveFailures).toBe(1)
  })

  it("skips a dead owner and tells the creator session", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    const creator = spawnNode(w.registry)
    w.registry.kill(owner.id)
    expect(w.registry.get(owner.id)?.status).not.toBe("running")
    const job = await w.scheduler.create({
      schedule: "0 0 1 1 *",
      action: agentAction,
      ownedBy: owner.id,
      createdBy: { kind: "session", sessionId: creator.id, proof: "proven" },
    })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })

    const reply = JSON.parse(textOf(await callParent(w.registry, sessionId!, { message: "stuck", kind: "blocker" })))
    expect(reply).toMatchObject({ delivered: "creator", recipient: creator.id })
    expect(toOwner(w.sent, owner.id)).toHaveLength(0)
    expect(toOwner(w.sent, creator.id)).toHaveLength(1)
  })

  it("answers delivered: none when nobody can be told, and still records the failure", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    w.registry.kill(owner.id)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })

    const reply = JSON.parse(textOf(await callParent(w.registry, sessionId!, { message: "nobody home", kind: "blocker" })))
    expect(reply).toMatchObject({ ok: true, declaredFailure: true, delivered: "none" })
    expect(w.sent).not.toHaveBeenCalled()
    // The run had already been recorded as produced: the declaration corrects it.
    const [run] = w.scheduler.runs({ jobId: job.id }).runs
    expect(run).toMatchObject({ ok: false, outcome: "errored", reason: "declared-failure" })
    expect(w.scheduler.get(job.id)).toMatchObject({ lastOutcome: "errored", consecutiveFailures: 1 })
    const failed = w.events.filter(e => e.type === "cron:failed")
    expect(failed.at(-1)).toMatchObject({ declared: true })
  })

  it("answers delivered: operator only when the operator's webhook is set", async () => {
    setOperatorChannelProbe(() => true)
    const w = world()
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    const reply = JSON.parse(textOf(await callParent(w.registry, sessionId!, { message: "no owner", kind: "blocker" })))
    expect(reply).toMatchObject({ delivered: "operator" })
    expect(w.events.filter(e => e.type === "cron:failed").at(-1)).toMatchObject({ declared: true })
  })

  it("a declaration after the first turn corrects the ledger, counts once, and can trip the pause", async () => {
    const w = world(async () => ({ outcome: "produced", tokensOut: 9 }))
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id, maxConsecutiveFailures: 1 })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ ok: true, outcome: "produced" })

    await callParent(w.registry, sessionId!, { message: "late failure", kind: "blocker" })
    await callParent(w.registry, sessionId!, { message: "again", kind: "blocker" })
    expect(w.scheduler.runs({ jobId: job.id }).runs).toHaveLength(1)
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ ok: false, outcome: "errored", reason: "declared-failure" })
    expect(w.scheduler.get(job.id)).toMatchObject({ consecutiveFailures: 1, active: false, lastOutcome: "errored" })
    expect(w.events.filter(e => e.type === "cron:unhealthy")).toHaveLength(1)
    expect(toOwner(w.sent, owner.id).filter(m => m.kind === "blocker")).toHaveLength(1)
  })

  it("bounds the text and masks secrets before anything leaves the daemon", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    const secret = "sk-abcdefghijklmnopqrstuvwxyz0123456789"
    await callParent(w.registry, sessionId!, { message: `api_key=${secret} see https://host.example/path?token=abc ${"x".repeat(2000)}`, kind: "blocker" })
    const text = toOwner(w.sent, owner.id)[0]!.text
    expect(text).not.toContain(secret)
    expect(text).not.toContain("token=abc")
    expect(text.length).toBeLessThan(DECLARED_FAILURE_MAX_CHARS + 200)
    expect((await sanitizeDeclaration("y".repeat(2000))).length).toBeLessThanOrEqual(DECLARED_FAILURE_MAX_CHARS)
  })

  it("an ordinary session with no parent keeps the current error", async () => {
    const w = world()
    const plain = spawnNode(w.registry)
    const reply = await callParent(w.registry, plain.id, { message: "hi", kind: "blocker" })
    expect(isError(reply)).toBe(true)
    expect(textOf(reply)).toContain("no recorded parent")
    expect(w.sent).not.toHaveBeenCalled()
  })

  it("a session that claims a scheduled origin is refused", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    // Same job id in the label, but this scheduler never launched it.
    const liar = spawnNode(w.registry, { origin: `cron:${job.id}` })
    const reply = await callParent(w.registry, liar.id, { message: "fake failure", kind: "blocker" })
    expect(isError(reply)).toBe(true)
    expect(textOf(reply)).toContain("no recorded parent")
    expect(toOwner(w.sent, owner.id)).toHaveLength(0)
    expect(w.scheduler.runs({ jobId: job.id }).runs).toHaveLength(0)
  })

  it("another kind is delivered to a live owner without failing the run", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    const reply = await callParent(w.registry, sessionId!, { message: "all fine", kind: "done" })
    expect(JSON.parse(textOf(reply))).toMatchObject({ ok: true, delivered: "owner" })
    expect(toOwner(w.sent, owner.id)[0]).toMatchObject({ kind: "done" })
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ ok: true, outcome: "produced" })
  })

  it("another kind with no owner keeps the error and says that blocker declares a failure", async () => {
    const w = world()
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    const reply = await callParent(w.registry, sessionId!, { message: "hello", kind: "report" })
    expect(isError(reply)).toBe(true)
    expect(textOf(reply)).toContain("blocker")
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ ok: true })
  })

  it("a session handed back by a dedupe is not one this pass launched (agent action)", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    const other = spawnNode(w.registry) // already running, started by someone else
    w.reuse.id = other.id
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    expect(sessionId).toBe(other.id)

    const reply = await callParent(w.registry, other.id, { message: "an ordinary blocker of its own", kind: "blocker" })
    expect(isError(reply)).toBe(true)
    expect(textOf(reply)).toContain("no recorded parent")
    expect(toOwner(w.sent, owner.id)).toHaveLength(0)
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ ok: true, outcome: "produced" })
    expect(w.scheduler.get(job.id)?.consecutiveFailures ?? 0).toBe(0)
  })

  it("a session handed back by a dedupe is not launched by a tool action either", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    const other = spawnNode(w.registry)
    w.reuse.id = other.id
    const job = await w.scheduler.create({
      schedule: "0 0 1 1 *",
      action: { kind: "tool", tool: "agent_start", inputs: { adapter: "mock", prompt: "work" } },
      ownedBy: owner.id,
    })
    await w.scheduler.run(job.id, { wait: true })
    const reply = await callParent(w.registry, other.id, { message: "not this job's", kind: "blocker" })
    expect(isError(reply)).toBe(true)
    expect(toOwner(w.sent, owner.id)).toHaveLength(0)
  })

  it("a second pass that gets the first pass's session back is not marked by the first pass's declaration", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id, maxConsecutiveFailures: 5 })
    const first = await w.scheduler.run(job.id, { wait: true })
    await callParent(w.registry, first.sessionId!, { message: "pass one failed", kind: "blocker" })
    w.reuse.id = first.sessionId! // pass two: agent_start dedupes onto the same session
    const second = await w.scheduler.run(job.id, { wait: true })
    expect(second.sessionId).toBe(first.sessionId)

    // Two passes can share a start time to the millisecond: look at the set, not the order.
    const runs = w.scheduler.runs({ jobId: job.id }).runs
    expect(runs).toHaveLength(2)
    expect(runs.filter(r => r.ok && r.outcome === "produced")).toHaveLength(1)
    expect(runs.filter(r => !r.ok && r.reason === "declared-failure")).toHaveLength(1)
  })

  it("never tells the owner and the operator webhook both, whichever finishes first", async () => {
    setOperatorChannelProbe(() => true)
    // Order 1: the run is recorded while the owner's notice is still being sent.
    const gate = deferred()
    const w = world(gatedObserver(gate.promise))
    const owner = spawnNode(w.registry)
    const send = deferred()
    w.sent.mockImplementationOnce(async () => {
      await send.promise
      return { queued: false, urgencyApplied: "next-turn" } as never
    })
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: false })
    const pending = callParent(w.registry, sessionId!, { message: "slow owner", kind: "blocker" })
    await vi.waitFor(() => expect(w.sent).toHaveBeenCalledTimes(1))

    gate.resolve()
    await vi.waitFor(() => expect(w.scheduler.runs({ jobId: job.id }).runs).toHaveLength(1))
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ ok: false, reason: "declared-failure" })
    // The delivery is not decided yet: no failure event has gone out.
    expect(w.events.filter(e => e.type === "cron:failed")).toHaveLength(0)

    send.resolve()
    expect(JSON.parse(textOf(await pending))).toMatchObject({ delivered: "owner" })
    await vi.waitFor(() => expect(w.events.filter(e => e.type === "cron:failed")).toHaveLength(1))
    expect(w.events.filter(e => e.type === "cron:failed")[0]).not.toHaveProperty("declared", true)

    // Order 2: the declaration is decided before the run is recorded; nobody to tell.
    const gate2 = deferred()
    const w2 = world(gatedObserver(gate2.promise))
    const job2 = await w2.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction })
    const started = await w2.scheduler.run(job2.id, { wait: false })
    expect(JSON.parse(textOf(await callParent(w2.registry, started.sessionId!, { message: "no owner", kind: "blocker" })))).toMatchObject({ delivered: "operator" })
    gate2.resolve()
    await vi.waitFor(() => expect(w2.events.filter(e => e.type === "cron:failed")).toHaveLength(1))
    expect(w2.events.filter(e => e.type === "cron:failed")[0]).toMatchObject({ declared: true })
  })

  it("a late declaration finds its own pass by run id, even when two passes start in the same millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"))
    try {
      let pass = 0
      const w = world(async () => (pass++ === 0 ? { outcome: "errored", error: "pass one broke by itself" } : { outcome: "produced", tokensOut: 3 }))
      const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, maxConsecutiveFailures: 5 })
      const first = await w.scheduler.run(job.id, { wait: true })
      w.reuse.id = first.sessionId! // pass two gets the same session back, same instant
      await w.scheduler.run(job.id, { wait: true })

      await callParent(w.registry, first.sessionId!, { message: "late, from pass one", kind: "blocker" })
      const runs = w.scheduler.runs({ jobId: job.id }).runs
      expect(runs).toHaveLength(2)
      expect(runs[0]!.startedAt).toBe(runs[1]!.startedAt)
      // Pass one was already an error; pass two's clean run is not rewritten.
      expect(runs.filter(r => r.ok && r.outcome === "produced")).toHaveLength(1)
      expect(runs.filter(r => r.reason === "declared-failure")).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("falls back to a fixed text when masking leaves nothing", async () => {
    const w = world()
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    await callParent(w.registry, sessionId!, { message: "   ", kind: "done" })
    await callParent(w.registry, sessionId!, { message: "   ", kind: "blocker" })
    const texts = toOwner(w.sent, owner.id).map(m => m.text)
    expect(texts).toHaveLength(2)
    expect(texts[0]).toContain("(empty report)")
    expect(texts[1]).toContain("the run declared a failure")
  })

  describe.each([true, false])("a declaration after the run was recorded as a failure (operator webhook set: %s)", webhookSet => {
    const declaredEvents = (events: SessionEvent[]) => events.filter(e => e.type === "cron:failed" && (e as { declared?: boolean }).declared)

    it.each([
      ["timeout", { outcome: "timeout", durationMs: 30_000 } as CronTurnObservation, "timeout", undefined],
      ["errored turn", { outcome: "errored", reason: "error", error: "turn blew up" } as CronTurnObservation, "errored", "error"],
    ])("%s: keeps the real cause, counts once, tells the operator once", async (_name, obs, outcome, reason) => {
      setOperatorChannelProbe(() => webhookSet)
      const w = world(async () => obs)
      const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, maxConsecutiveFailures: 5 })
      const { sessionId } = await w.scheduler.run(job.id, { wait: true })
      expect(w.scheduler.get(job.id)?.consecutiveFailures).toBe(1)
      const before = w.events.filter(e => e.type === "cron:failed").length

      const reply = JSON.parse(textOf(await callParent(w.registry, sessionId!, { message: "service is down", kind: "blocker" })))
      expect(reply).toMatchObject({ ok: true, declaredFailure: true, delivered: webhookSet ? "operator" : "none" })
      await callParent(w.registry, sessionId!, { message: "service is down again", kind: "blocker" })

      const [run] = w.scheduler.runs({ jobId: job.id }).runs
      expect(run).toMatchObject({ ok: false, outcome, declaredFailure: "service is down" })
      expect(run!.reason).toBe(reason)
      expect(run!.reason).not.toBe("declared-failure")
      expect(w.scheduler.get(job.id)?.consecutiveFailures).toBe(1)
      expect(w.scheduler.get(job.id)?.lastOutcome).toBe(outcome)
      expect(declaredEvents(w.events)).toHaveLength(1)
      expect(w.events.filter(e => e.type === "cron:failed").length).toBe(before + 1)
    })

    it("an operator stop then a declaration: no alert, no count, no promise of delivery", async () => {
      setOperatorChannelProbe(() => webhookSet)
      const w = world(async () => ({ outcome: "errored", reason: "stopped", error: "stopped by the operator before completing a turn" }))
      const owner = spawnNode(w.registry)
      const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
      const { sessionId } = await w.scheduler.run(job.id, { wait: true })
      expect(w.events.filter(e => e.type === "cron:failed")).toHaveLength(0)

      const reply = JSON.parse(textOf(await callParent(w.registry, sessionId!, { message: "too late", kind: "blocker" })))
      expect(reply).toMatchObject({ ok: true, delivered: "none", runStopped: true })
      expect(w.events.filter(e => e.type === "cron:failed")).toHaveLength(0)
      expect(toOwner(w.sent, owner.id)).toHaveLength(0)
      expect(w.scheduler.get(job.id)?.consecutiveFailures ?? 0).toBe(0)
      const [run] = w.scheduler.runs({ jobId: job.id }).runs
      expect(run).toMatchObject({ reason: "stopped" })
      expect(run!.declaredFailure).toBeUndefined()
    })
  })

  it("a late declaration that an owner heard adds no second alert for a run that was already a failure", async () => {
    const w = world(async () => ({ outcome: "timeout", durationMs: 1 }))
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id, maxConsecutiveFailures: 5 })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    const before = w.events.filter(e => e.type === "cron:failed").length
    expect(JSON.parse(textOf(await callParent(w.registry, sessionId!, { message: "down", kind: "blocker" })))).toMatchObject({ delivered: "owner" })
    expect(w.events.filter(e => e.type === "cron:failed")).toHaveLength(before)
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ outcome: "timeout", declaredFailure: "down" })
    expect(w.scheduler.get(job.id)?.consecutiveFailures).toBe(1)
  })

  it("a job whose output is an app's: the owner is told that the run failed, without the text (declaration and other kinds)", async () => {
    const w = world(undefined, () => true)
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    await callParent(w.registry, sessionId!, { message: "done: SECRET-OF-APP rows", kind: "done" })
    await callParent(w.registry, sessionId!, { message: "failed because SECRET-OF-APP is down", kind: "blocker" })
    const notices = toOwner(w.sent, owner.id)
    expect(notices).toHaveLength(2)
    for (const n of notices) expect(n.text).not.toContain("SECRET-OF-APP")
    expect(notices[1]!.text).toContain("declared that its run failed")
  })

  it("the reply promises the operator only 'when the run is recorded, unless an operator stops it first'", async () => {
    setOperatorChannelProbe(() => true)
    const gate = deferred()
    const w = world(async () => {
      await gate.promise
      return { outcome: "errored", reason: "stopped", error: "stopped by the operator before completing a turn" }
    })
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction })
    const { sessionId } = await w.scheduler.run(job.id, { wait: false })
    const reply = JSON.parse(textOf(await callParent(w.registry, sessionId!, { message: "failing", kind: "blocker" })))
    expect(reply.delivered).toBe("operator")
    expect(reply.note).toMatch(/unless an operator stops the run first/)
    gate.resolve()
    await vi.waitFor(() => expect(w.scheduler.runs({ jobId: job.id }).runs).toHaveLength(1))
    // The stop came first: no alert, no count.
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ reason: "stopped" })
    expect(w.events.filter(e => e.type === "cron:failed")).toHaveLength(0)
    expect(w.scheduler.get(job.id)?.consecutiveFailures ?? 0).toBe(0)
  })

  it("an operator stop stays a stop even if the session had declared a failure", async () => {
    const gate = deferred()
    const w = world(async () => {
      await gate.promise
      return { outcome: "errored", reason: "stopped", error: "stopped by the operator before completing a turn" }
    })
    const owner = spawnNode(w.registry)
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, ownedBy: owner.id })
    const { sessionId } = await w.scheduler.run(job.id, { wait: false })
    await callParent(w.registry, sessionId!, { message: "failing", kind: "blocker" })
    gate.resolve()
    await vi.waitFor(() => expect(w.scheduler.runs({ jobId: job.id }).runs).toHaveLength(1))
    expect(w.scheduler.runs({ jobId: job.id }).runs[0]).toMatchObject({ reason: "stopped" })
  })

  it("the cron-ok follow rule no longer drops a run that declared a failure", async () => {
    const w = world()
    const job = await w.scheduler.create({ schedule: "0 0 1 1 *", action: agentAction })
    const { sessionId } = await w.scheduler.run(job.id, { wait: true })
    const classify = () =>
      classifyFollowEvent({ follower: "chief", event: "exited", sessionId: sessionId!, ts: new Date().toISOString() }, DEFAULT_FOLLOW_TRIAGE_RULES, {
        cronOk: sid => resolveCronRunOk({ runs: w.scheduler.runs({ jobId: job.id }).runs, sessionId: sid }),
      })
    expect(classify()).toEqual({ decision: "drop", rule: "cron-ok" })
    await callParent(w.registry, sessionId!, { message: "failed", kind: "blocker" })
    expect(classify()).toEqual({ decision: "wake", rule: "default" })
  })
})

describe("the operator webhook relays only declared failures", () => {
  it("relays a declared cron:failed and filters an ordinary one", async () => {
    const original = global.fetch
    const bodies: unknown[] = []
    global.fetch = vi.fn(async (_u, init) => {
      bodies.push(JSON.parse(String((init as { body: string }).body)))
      return { ok: true } as Response
    }) as unknown as typeof fetch
    try {
      const notifier = createWebhookNotifier({ globalUrl: "http://example.invalid/hook" })
      notifier.onSessionEvent({ type: "cron:failed", jobId: "j", label: "l", error: "boom", ts: "t" })
      notifier.onSessionEvent({ type: "cron:failed", jobId: "j", label: "l", error: "declared boom", ts: "t", declared: true })
      await new Promise(r => setTimeout(r, 0))
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toMatchObject({ event: "cron:failed", jobId: "j", reason: "declared-failure", error: "declared boom" })
    } finally {
      global.fetch = original
    }
  })
})
