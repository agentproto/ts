import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { SessionDescriptor } from "../../sessions/types.js"
import type { SessionsRegistry } from "../../sessions/registry-interface.js"
import type { SessionMessage } from "../../messaging/session-message.js"
import { createSessionEventBus, type SessionEventBus } from "../../sessions/event-bus.js"
import { createEventRing } from "../../event-ring.js"
import type { ToolJobHandle } from "../../tool-jobs/wait-adapters.js"
import { WaitReleasedError } from "../../tool-jobs/wait-adapters.js"
import { createSessionFollowStore, type SessionFollowStore } from "../session-follow-store.js"
import { wireSessionFollow, type SessionFollowHandle } from "../session-follow.js"
import { defaultFollowTriageConfig } from "../follow-triage.js"
import { createSessionMonitorAdapter } from "../session-monitor-adapter.js"
import { monitorSessionWait } from "../orchestration-tools.js"

const NOW = "2026-12-23T10:00:00.000Z"

type Desc = Partial<SessionDescriptor> & { id: string }

interface FakeJob extends ToolJobHandle {
  settled: unknown[]
  failed: unknown[]
  timedOut: Array<string | undefined>
  abort(): void
}

let jobSeq = 0
function fakeJob(callerSessionId: string): FakeJob {
  const ctl = new AbortController()
  const job: FakeJob = {
    jobId: `job_${++jobSeq}`,
    callerSessionId,
    signal: ctl.signal,
    settled: [],
    failed: [],
    timedOut: [],
    settle: r => void job.settled.push(r),
    fail: e => void job.failed.push(e),
    timeOut: r => void job.timedOut.push(r),
    abort: () => ctl.abort(),
  }
  return job
}

const running = (id: string, extra: Partial<SessionDescriptor> = {}): Desc => ({ id, status: "running", cwd: "/work", ...extra })

function parse(result: unknown): { body: Record<string, unknown>; isError: boolean } {
  const r = result as { content: Array<{ text: string }>; isError?: boolean }
  return { body: JSON.parse(r.content[0]!.text) as Record<string, unknown>, isError: r.isError === true }
}

describe("session_monitor wait adapter", () => {
  let bus: SessionEventBus
  let tmp: string
  let handle: SessionFollowHandle | undefined
  let store: SessionFollowStore
  let sent: SessionMessage[]
  let sessions: Map<string, Desc>

  beforeEach(() => {
    bus = createSessionEventBus()
    tmp = mkdtempSync(join(tmpdir(), "session-monitor-adapter-"))
  })
  afterEach(() => {
    handle?.dispose()
    handle = undefined
    vi.useRealTimers()
    rmSync(tmp, { recursive: true, force: true })
  })

  function setup(descs: Desc[], extra: Partial<Parameters<typeof wireSessionFollow>[0]> = {}) {
    sessions = new Map(descs.map(d => [d.id, d]))
    sent = []
    const registry = {
      get: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
      peek: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
      findByIdOrName: (q: string) => sessions.get(q) as SessionDescriptor | undefined,
      sendMessage: async (msg: SessionMessage) => {
        sent.push(msg)
        return {}
      },
    }
    store = createSessionFollowStore({ persist: false })
    handle = wireSessionFollow({
      registry,
      sessionEvents: bus,
      store,
      readLastOutput: () => undefined,
      parkedPath: join(tmp, "parked.jsonl"),
      prSentPath: join(tmp, "pr-sent.jsonl"),
      ledgerPath: join(tmp, "ledger.jsonl"),
      log: () => {},
      ...extra,
    })
    return createSessionMonitorAdapter({ registry, followStore: store })
  }

  const turnEnd = (sessionId: string, extra: Record<string, unknown> = {}): void =>
    bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: NOW, ...extra } as never)

  it("settles the job on the first event, once, removes the follow and sends no digest", async () => {
    const adapter = setup([running("chief"), running("w")])
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    expect(store.list()).toHaveLength(1)
    turnEnd("w")
    turnEnd("w")
    await handle!.flush()
    expect(job.settled).toHaveLength(1)
    const { body, isError } = parse(job.settled[0])
    expect(isError).toBe(false)
    expect(body).toMatchObject({ sessionId: "w", event: "turn-end", source: "bus", status: "running", awaitingInput: false })
    expect(store.list()).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it("sees a child of the caller", async () => {
    const adapter = setup([running("chief"), running("kid", { parentSessionId: "chief" })])
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: "kid" }, job)
    turnEnd("kid")
    expect(job.settled).toHaveLength(1)
  })

  it("arms the follow synchronously, before any await", () => {
    const adapter = setup([running("chief"), running("w")])
    const job = fakeJob("chief")
    void adapter.subscribe({ sessionIds: ["w"] }, job)
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]).toMatchObject({ once: true, follower: "chief", batchMs: 0, skipEmptyTurns: false, excludeFollowerChildren: false })
  })

  describe("the event argument", () => {
    const awaiting = (): void => bus.emit({ type: "session:awaiting-input", sessionId: "w", ts: NOW } as never)
    const exited = (): void => bus.emit({ type: "session:exited", sessionId: "w", ts: NOW, status: "exited" } as never)
    const crashed = (): void => bus.emit({ type: "session:exited", sessionId: "w", ts: NOW, status: "error", reason: "crashed" } as never)
    const plainTurn = (): void => turnEnd("w")
    const cases: Array<[string, Record<string, boolean>]> = [
      ["any", { plainTurn: true, awaiting: true, exited: true, crashed: true }],
      ["turn-end", { plainTurn: true, awaiting: true, exited: false, crashed: false }],
      ["awaiting-input", { plainTurn: false, awaiting: true, exited: false, crashed: false }],
      ["exited", { plainTurn: false, awaiting: false, exited: true, crashed: true }],
    ]
    for (const [event, expected] of cases) {
      for (const [name, emit] of [["plainTurn", plainTurn], ["awaiting", awaiting], ["exited", exited], ["crashed", crashed]] as const) {
        it(`${event} ${expected[name] ? "settles on" : "ignores"} ${name}`, async () => {
          const adapter = setup([running("chief"), running("w")])
          const job = fakeJob("chief")
          await adapter.subscribe({ sessionIds: ["w"], event: event as "any" }, job)
          emit()
          expect(job.settled).toHaveLength(expected[name] ? 1 : 0)
          // An ignored exit still ends the watch: the job fails instead of staying open for ever.
          const sessionEnded = name === "exited" || name === "crashed"
          expect(store.list()).toHaveLength(expected[name] || sessionEnded ? 0 : 1)
          expect(job.failed).toHaveLength(!expected[name] && sessionEnded ? 1 : 0)
        })
      }
    }
  })

  it("keeps isError on an empty turn and on a failed turn", async () => {
    const adapter = setup([running("chief"), running("w")])
    const empty = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, empty)
    turnEnd("w", { empty: true })
    expect(parse(empty.settled[0])).toMatchObject({ isError: true, body: { empty: true } })
    expect(String(parse(empty.settled[0]).body.error)).toContain("empty turn")

    const failed = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, failed)
    turnEnd("w", { reason: "error", error: "boom" })
    expect(parse(failed.settled[0])).toMatchObject({ isError: true, body: { reason: "error", error: expect.stringContaining("boom") } })
  })

  it("leaves a standing follow of the same selector alone, and both deliver", async () => {
    const adapter = setup([running("chief"), running("w")])
    store.upsert({ follower: "chief", selector: { sessionIds: ["w"] }, batchMs: 0, excludeFollowerChildren: false })
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    expect(store.list()).toHaveLength(2)
    turnEnd("w")
    await handle!.flush()
    expect(job.settled).toHaveLength(1)
    expect(sent).toHaveLength(1)
    expect(store.list().filter(f => f.once)).toHaveLength(0)
  })

  it("two parallel monitors of one session both settle", async () => {
    const adapter = setup([running("chief"), running("w")])
    const a = fakeJob("chief")
    const b = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, a)
    await adapter.subscribe({ sessionIds: ["w"] }, b)
    expect(store.list()).toHaveLength(2)
    turnEnd("w")
    expect(a.settled).toHaveLength(1)
    expect(b.settled).toHaveLength(1)
    expect(sent).toHaveLength(0)
  })

  it("unsubscribe removes the follow and later events deliver nothing", async () => {
    const adapter = setup([running("chief"), running("w")])
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    job.abort()
    await adapter.unsubscribe(job)
    await adapter.unsubscribe(job)
    expect(store.list()).toHaveLength(0)
    turnEnd("w")
    await handle!.flush()
    expect(job.settled).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it("an event between the end of the job and unsubscribe is swallowed, not sent as a digest", async () => {
    const adapter = setup([running("chief"), running("w")])
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    job.abort()
    turnEnd("w")
    await handle!.flush()
    expect(sent).toHaveLength(0)
    expect(store.list()).toHaveLength(0)
  })

  it("expires: times the job out and removes the follow", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(NOW))
    const adapter = setup([running("chief"), running("w")])
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    const expiresAt = Date.parse(store.list()[0]!.expiresAt!)
    await vi.advanceTimersByTimeAsync(expiresAt - Date.now() + 1)
    expect(job.timedOut).toHaveLength(1)
    expect(job.settled).toHaveLength(0)
    expect(store.list()).toHaveLength(0)
  })

  it("a follow removed by another path settles the job as failed", async () => {
    const adapter = setup([running("chief"), running("w")])
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    store.remove(store.list()[0]!.id)
    expect(job.failed).toHaveLength(1)
    expect(String(job.failed[0])).toContain("removed")
  })

  it("a restored one-shot follow with no job delivers a digest once and disappears", async () => {
    setup([running("chief"), running("w")])
    // Daemon restart: the follow was read back from disk, no job holds it.
    store.upsert({ key: "monitor:any:w:job_gone", follower: "chief", selector: { sessionIds: ["w"] }, batchMs: 0, excludeFollowerChildren: false, once: true })
    turnEnd("w")
    turnEnd("w")
    await handle!.flush()
    expect(sent).toHaveLength(1)
    expect(store.list()).toHaveLength(0)
  })

  it("triage does not drop a one-shot follow whose job is gone", async () => {
    const triage = { ...defaultFollowTriageConfig(), enabled: true }
    setup([running("chief"), running("w")], { triage })
    store.upsert({ key: "monitor:any:w:old", follower: "chief", selector: { sessionIds: ["w"] }, batchMs: 0, excludeFollowerChildren: false, once: true })
    turnEnd("w", { reason: "completed" })
    await handle!.flush()
    expect(sent).toHaveLength(1)
  })

  it("replaces the follow a previous daemon left behind instead of holding two", async () => {
    const adapter = setup([running("chief"), running("w")])
    store.upsert({ key: "monitor:any:w:job_old", follower: "chief", selector: { sessionIds: ["w"] }, events: ["turn-end", "awaiting-input", "exited", "crashed"], once: true })
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]!.key).toBe(`monitor:any:w:${job.jobId}`)
  })

  it("replaces a persisted one-shot follow whose key kept the id of a superseded session", async () => {
    const adapter = setup([running("chief"), running("w"), running("w2")])
    store.upsert({ key: "monitor:any:w:job_old", follower: "chief", selector: { sessionIds: ["w"] }, events: ["turn-end", "awaiting-input", "exited", "crashed"], once: true })
    store.retargetSelectedSession("w", "w2")
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w2"] }, job)
    expect(store.list()).toHaveLength(1)
    turnEnd("w2")
    await handle!.flush()
    expect(job.settled).toHaveLength(1)
    expect(sent).toHaveLength(0)
  })

  it("keeps unknown ids out of the follow, so it closes when every known watched session ended", async () => {
    const adapter = setup([running("chief"), running("w")])
    const job = fakeJob("chief")
    await adapter.subscribe({ event: "turn-end", sessionIds: ["w", "ghost"] }, job)
    expect(store.list()[0]!.selector.sessionIds).toEqual(["w"])
    sessions.get("w")!.status = "exited"
    bus.emit({ type: "session:exited", sessionId: "w", ts: NOW } as never)
    await handle!.flush()
    expect(job.failed).toHaveLength(1)
    expect(store.list()).toHaveLength(0)
  })

  it("fails the job, and closes the monitor, when the hit cannot be built", async () => {
    const watched = running("w")
    let armed = false
    Object.defineProperty(watched, "awaitingQuestion", {
      get() {
        if (armed) throw new Error("registry down")
        return undefined
      },
    })
    const adapter = setup([running("chief"), watched])
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    armed = true
    turnEnd("w")
    await handle!.flush()
    expect(job.failed).toHaveLength(1)
    expect(job.settled).toHaveLength(0)
    expect(store.list()).toHaveLength(0)
  })

  it("fails the job when no id is a known session, or the only one is the caller", async () => {
    const adapter = setup([running("chief"), running("w")])
    const unknown = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["nope"] }, unknown)
    expect(String(unknown.failed[0])).toContain("none of these is a known session")
    const self = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["chief"] }, self)
    expect(String(self.failed[0])).toContain("cannot monitor itself")
    expect(store.list()).toHaveLength(0)
  })

  describe("canDetach", () => {
    const check = (descs: Desc[], args: Record<string, unknown>, openToolJobs: (id: string) => number = () => 0): boolean => {
      setup(descs)
      const registry = {
        get: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
        findByIdOrName: (q: string) => sessions.get(q) as SessionDescriptor | undefined,
      }
      return createSessionMonitorAdapter({ registry, followStore: store, openToolJobs }).canDetach!(args, "chief")
    }
    const chief = running("chief")

    it("is false for an idle child, a dead one, an unknown id and the caller itself", () => {
      expect(check([chief, running("w", { busy: false })], { sessionIds: ["w"], event: "turn-end" })).toBe(false)
      expect(check([chief, running("w", { status: "exited" })], { sessionIds: ["w"], event: "turn-end" })).toBe(false)
      expect(check([chief, running("w", { status: "exited" })], { sessionIds: ["w"], event: "exited" })).toBe(false)
      expect(check([chief], { sessionIds: ["nope"] })).toBe(false)
      expect(check([chief], { sessionIds: ["chief"] })).toBe(false)
      expect(check([chief, running("w", { processAlive: false, busy: true })], { sessionIds: ["w"] })).toBe(false)
    })

    it("is true when a watched session is starting, busy, has a queued prompt or holds an open tool job", () => {
      expect(check([chief, running("w", { status: "starting" })], { sessionIds: ["w"] })).toBe(true)
      expect(check([chief, running("w", { busy: true })], { sessionIds: ["w"] })).toBe(true)
      expect(check([chief, running("w", { promptQueue: [{} as never] })], { sessionIds: ["w"] })).toBe(true)
      expect(check([chief, running("w")], { sessionIds: ["w"] }, id => (id === "w" ? 1 : 0))).toBe(true)
    })

    it("is true for an exited wait on any live session, and when one of several qualifies", () => {
      expect(check([chief, running("w")], { sessionIds: ["w"], event: "exited" })).toBe(true)
      expect(check([chief, running("a"), running("b", { busy: true })], { sessionIds: ["a", "b", "chief"] })).toBe(true)
    })
  })

  describe("which bus event settles the job", () => {
    const awaitingEvent = (): void => bus.emit({ type: "session:awaiting-input", sessionId: "w", ts: NOW } as never)

    it("awaiting-input waits for the awaiting-input event, not for a turn end that also left the session waiting", async () => {
      const adapter = setup([running("chief"), running("w")])
      const job = fakeJob("chief")
      await adapter.subscribe({ sessionIds: ["w"], event: "awaiting-input" }, job)
      turnEnd("w", { awaitingInput: true })
      await handle!.flush()
      expect(job.settled).toHaveLength(0)
      expect(store.list()).toHaveLength(1)
      expect(sent).toHaveLength(0)
      awaitingEvent()
      expect(job.settled).toHaveLength(1)
      expect(parse(job.settled[0]).body).toMatchObject({ event: "awaiting-input" })
      turnEnd("w", { awaitingInput: true })
      expect(job.settled).toHaveLength(1)
      expect(store.list()).toHaveLength(0)
    })

    it("turn-end settles once on whichever of the two events comes first, with that event's type", async () => {
      const first = setup([running("chief"), running("w")])
      const a = fakeJob("chief")
      await first.subscribe({ sessionIds: ["w"], event: "turn-end" }, a)
      turnEnd("w", { awaitingInput: true })
      awaitingEvent()
      expect(a.settled).toHaveLength(1)
      expect(parse(a.settled[0]).body).toMatchObject({ event: "turn-end", awaitingInput: false })
      handle!.dispose()

      const second = setup([running("chief"), running("w", { awaitingInput: false })])
      const b = fakeJob("chief")
      await second.subscribe({ sessionIds: ["w"], event: "turn-end" }, b)
      awaitingEvent()
      turnEnd("w", { awaitingInput: true })
      expect(b.settled).toHaveLength(1)
      expect(parse(b.settled[0]).body).toMatchObject({ event: "awaiting-input" })
    })
  })

  it("never collapses a one-shot digest into a standing follow's batch, nor makes it wait for that window", async () => {
    vi.useFakeTimers()
    setup([running("chief"), running("w")])
    store.upsert({ follower: "chief", selector: { sessionIds: ["w"] }, batchMs: 15_000, excludeFollowerChildren: false, untilExit: false })
    store.upsert({ key: "monitor:any:w:job_gone", follower: "chief", selector: { sessionIds: ["w"] }, batchMs: 0, excludeFollowerChildren: false, once: true })
    turnEnd("w")
    await vi.advanceTimersByTimeAsync(1)
    // The one-shot digest went out on its own window.
    expect(sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(15_000)
    // The standing follow's digest came later and was not replaced by, nor merged into, the first.
    expect(sent).toHaveLength(2)
  })

  it("unsubscribe called before subscribe's promise settles still removes everything it armed", async () => {
    const adapter = setup([running("chief"), running("w")])
    const job = fakeJob("chief")
    const subscribing = adapter.subscribe({ sessionIds: ["w"] }, job)
    const unsubscribing = adapter.unsubscribe(job)
    expect(store.list()).toHaveLength(0)
    await Promise.all([subscribing, unsubscribing])
    turnEnd("w")
    await handle!.flush()
    expect(job.settled).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it("keeps watching a session that is restarted (retargeted)", async () => {
    const adapter = setup([running("chief"), running("w"), running("w2")])
    const job = fakeJob("chief")
    await adapter.subscribe({ sessionIds: ["w"] }, job)
    store.retargetSelectedSession("w", "w2")
    turnEnd("w2")
    expect(job.settled).toHaveLength(1)
  })
})

describe("monitorSessionWait release", () => {
  function registryWithWatchers() {
    const counts = new Map<string, number>()
    const registry = {
      get: (id: string) => ({ id, status: "running", watchers: counts.get(id) ?? 0 }) as SessionDescriptor,
      findByIdOrName: (q: string) => ({ id: q }) as SessionDescriptor,
      incWatchers: (id: string) => void counts.set(id, (counts.get(id) ?? 0) + 1),
      decWatchers: (id: string) => void counts.set(id, (counts.get(id) ?? 0) - 1),
    } as unknown as SessionsRegistry
    return { registry, counts }
  }

  it("rejects with the reason and removes its listeners and watchers at once", async () => {
    const { registry, counts } = registryWithWatchers()
    const bus = createSessionEventBus()
    const ctl = new AbortController()
    const pending = monitorSessionWait({ registry, sessionEvents: bus, eventRing: createEventRing(), sessionIds: ["w"], timeoutMs: 60_000, signal: ctl.signal })
    expect(counts.get("w")).toBe(1)
    const reason = new WaitReleasedError()
    ctl.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(counts.get("w")).toBe(0)
    // No listener is left: a later event cannot touch the counts.
    bus.emit({ type: "session:turn-end", sessionId: "w", awaitingInput: false, ts: NOW } as never)
    expect(counts.get("w")).toBe(0)
  })

  it("an event that hit before the release is returned as a genuine result", async () => {
    const { registry, counts } = registryWithWatchers()
    const bus = createSessionEventBus()
    const ctl = new AbortController()
    const pending = monitorSessionWait({ registry, sessionEvents: bus, eventRing: createEventRing(), sessionIds: ["w"], timeoutMs: 60_000, signal: ctl.signal })
    bus.emit({ type: "session:turn-end", sessionId: "w", awaitingInput: false, ts: NOW } as never)
    ctl.abort(new WaitReleasedError())
    await expect(pending).resolves.toMatchObject({ sessionId: "w", event: "turn-end" })
    expect(counts.get("w")).toBe(0)
  })

  it("without a signal the wait is unchanged", async () => {
    vi.useFakeTimers()
    const { registry } = registryWithWatchers()
    const pending = monitorSessionWait({ registry, sessionEvents: createSessionEventBus(), eventRing: createEventRing(), sessionIds: ["w"], timeoutMs: 1_000 })
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(pending).resolves.toMatchObject({ timedOut: true })
    vi.useRealTimers()
  })
})
