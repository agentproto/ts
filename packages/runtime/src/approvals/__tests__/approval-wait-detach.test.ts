/**
 * Detached `approval_wait` (docs/design/tool-call-detach.md, 5.2): late wake
 * targets, the expiry timer, every terminal state waking, one prompt per session.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createSessionEventBus, type SessionEventBus } from "../../sessions/event-bus.js"
import type { SessionDescriptor } from "../../sessions/types.js"
import type { SessionMessage } from "../../messaging/session-message.js"
import type { ToolJobHandle } from "../../tool-jobs/wait-adapters.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../registry.js"
import { wireApprovalWake, type ApprovalWakeRegistry } from "../wake.js"
import { createApprovalWaitAdapter } from "../wait-adapter.js"
import type { ApprovalRecord } from "../types.js"

const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }
const HOUR = 3_600_000

let home: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let sessions: Map<string, Partial<SessionDescriptor>>
let sent: Array<{ to: string; text: string }>

const live = (id: string): Partial<SessionDescriptor> => ({ id, status: "running", startedAt: "2026-12-01T10:00:00Z" })

const makeRegistry = (): ApprovalWakeRegistry => ({
  get: id => sessions.get(id) as SessionDescriptor | undefined,
  list: () => [...sessions.values()] as SessionDescriptor[],
  sendMessage: async (msg: SessionMessage) => {
    sent.push({ to: msg.to, text: msg.text })
  },
})

const build = (extra: { defaultTtlMs?: number } = {}): ApprovalsEngine =>
  createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL], ...extra })

interface FakeJob extends ToolJobHandle {
  settled: unknown[]
}
let jobSeq = 0
const fakeJob = (callerSessionId: string): FakeJob => {
  const settled: unknown[] = []
  return {
    jobId: `job_${++jobSeq}`,
    callerSessionId,
    signal: new AbortController().signal,
    settle: r => void settled.push(r),
    fail: () => {},
    timeOut: () => {},
    settled,
  }
}
const asText = (r: ApprovalRecord | undefined): string => JSON.stringify({ status: r?.status ?? "missing" })

// A request wakes the session that opened it, so "wake: X" is opened BY X, and "no wake" opts out.
const ask = (wake?: { sessionId: string }, extra: { expiresAt?: string } = {}) =>
  engine.request(
    { kind: "send", title: "Send it", preview: {}, payload: { x: 1 }, ...(wake ? {} : { wake: false as const }), ...extra },
    { sessionId: wake?.sessionId ?? "sess_req" },
  )

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-23T10:00:00Z"))
  home = mkdtempSync(join(tmpdir(), "approval-wait-detach-"))
  bus = createSessionEventBus()
  sessions = new Map([["sess_a", live("sess_a")], ["sess_b", live("sess_b")], ["sess_req", live("sess_req")]])
  sent = []
  engine = build()
  wireApprovalWake({ registry: makeRegistry(), sessionEvents: bus, getApproval: id => engine.get(id), getLateWake: id => engine.getLateWake(id) })
})

afterEach(() => {
  engine.dispose()
  vi.useRealTimers()
  rmSync(home, { recursive: true, force: true })
})

describe("late wake target", () => {
  it("is stored apart from wake, one per session, and refused once not pending", async () => {
    const rec = ask({ sessionId: "sess_req" })
    expect(engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "j1" })).toBe(true)
    expect(engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "j2" })).toBe(true)
    expect(engine.addLateWake(rec.id, { sessionId: "sess_b", jobId: "j3" })).toBe(true)
    const stored = engine.get(rec.id)!
    expect(stored.wake).toEqual({ sessionId: "sess_req" })
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_a", jobId: "j2" }, { sessionId: "sess_b", jobId: "j3" }])
    expect(stored.payloadHash).toBe(rec.payloadHash)

    expect(engine.removeLateWake(rec.id, "j1")).toBe(false)
    expect(engine.removeLateWake(rec.id, "j2")).toBe(true)
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_b", jobId: "j3" }])

    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "j4" })).toBe(false)
  })

  it("survives a restart on the record", () => {
    const rec = ask()
    engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "j1" })
    const second = build()
    expect(second.getLateWake(rec.id)).toEqual([{ sessionId: "sess_a", jobId: "j1" }])
    second.dispose()
  })
})

describe("expiry timer", () => {
  it("an approval nobody reads expires and wakes the late waiter", async () => {
    const rec = ask(undefined, { expiresAt: new Date(Date.now() + 60_000).toISOString() })
    engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "gone" })
    const events: string[] = []
    bus.on("approval:expired", ev => void events.push(ev.approvalId))

    await vi.advanceTimersByTimeAsync(61_000) // no get, no list before the assertion

    expect(events).toEqual([rec.id])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: "sess_a" })
    expect(sent[0]!.text).toContain("expired without a decision")
    // The lazy check afterwards does not emit a second one.
    engine.get(rec.id)
    expect(events).toHaveLength(1)
  })

  it("is cleared by a decision: no expiry after it", async () => {
    const rec = ask(undefined, { expiresAt: new Date(Date.now() + 60_000).toISOString() })
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    const events: string[] = []
    bus.on("approval:expired", ev => void events.push(ev.approvalId))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(events).toEqual([])
    expect(engine.get(rec.id)!.status).toBe("approved")
  })

  it("clamps to the 32-bit setTimeout limit and re-arms", async () => {
    const rec = ask(undefined, { expiresAt: new Date(Date.now() + 40 * 24 * HOUR).toISOString() })
    const events: string[] = []
    bus.on("approval:expired", ev => void events.push(ev.approvalId))
    await vi.advanceTimersByTimeAsync(2_147_483_647 + 10)
    expect(events).toEqual([])
    expect(engine.get(rec.id)!.status).toBe("pending")
    await vi.advanceTimersByTimeAsync(20 * 24 * HOUR)
    expect(events).toEqual([rec.id])
  })

  it("a restored record past its expiry expires after the wake wiring, never inside the constructor", async () => {
    const rec = ask(undefined, { expiresAt: new Date(Date.now() + 1000).toISOString() })
    engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "gone" })
    engine.dispose()
    vi.setSystemTime(Date.now() + 5000)
    bus = createSessionEventBus() // a restart: new bus, the old wiring is gone
    const events: string[] = []
    bus.on("approval:expired", ev => void events.push(ev.approvalId))
    engine = build()
    expect(events).toEqual([])
    wireApprovalWake({ registry: makeRegistry(), sessionEvents: bus, getApproval: id => engine.get(id), getLateWake: id => engine.getLateWake(id) })
    await vi.advanceTimersByTimeAsync(1)
    expect(events).toEqual([rec.id])
    expect(sent.map(s => s.to)).toEqual(["sess_a"])
  })

  it("a request that expires during start-up neither restarts a stopped requester nor trips on a hook not yet defined", async () => {
    const rec = engine.request(
      { kind: "send", title: "Send it", preview: {}, payload: { x: 9 }, expiresAt: new Date(Date.now() + 1000).toISOString() },
      { sessionId: "sess_req" },
    )
    expect(engine.get(rec.id)?.wake).toEqual({ sessionId: "sess_req" })
    engine.dispose()
    vi.setSystemTime(Date.now() + 5000)
    bus = createSessionEventBus()
    engine = build()
    sessions.set("sess_req", { ...live("sess_req"), status: "exited" })
    const logs: string[] = []
    const restarts: string[] = []
    wireApprovalWake({
      registry: makeRegistry(),
      sessionEvents: bus,
      getApproval: id => engine.get(id),
      log: line => logs.push(line),
      // The shape of the start-up hazard: a hook whose body reads something declared later in the gateway.
      restartSession: id => {
        restarts.push(id)
        throw new ReferenceError("Cannot access 'later' before initialization")
      },
    })
    await vi.advanceTimersByTimeAsync(1)
    expect(engine.get(rec.id)?.status).toBe("expired")
    expect(restarts).toEqual([])
    expect(sent).toEqual([])
    expect(logs.some(l => l.includes(rec.id) && l.includes("not restarted"))).toBe(true)
  })

  it("a refused request for a stopped requester whose restart hook throws is logged, never lost silently", async () => {
    const rec = ask({ sessionId: "sess_req" })
    sessions.set("sess_req", { ...live("sess_req"), status: "exited" })
    const logs: string[] = []
    wireApprovalWake({
      registry: makeRegistry(),
      sessionEvents: bus,
      getApproval: id => engine.get(id),
      log: line => logs.push(line),
      restartSession: () => {
        throw new ReferenceError("Cannot access 'later' before initialization")
      },
    })
    await engine.decideByChannel(rec.id, "deny", WEB_CLICK_CHANNEL, evidence)
    await vi.advanceTimersByTimeAsync(1)
    expect(logs.some(l => l.includes(rec.id) && l.includes("before initialization"))).toBe(true)
  })

  it("a restored pending record gets its timer at boot", async () => {
    const rec = ask(undefined, { expiresAt: new Date(Date.now() + 60_000).toISOString() })
    engine.dispose()
    engine = build()
    const events: string[] = []
    bus.on("approval:expired", ev => void events.push(ev.approvalId))
    await vi.advanceTimersByTimeAsync(61_000)
    expect(events).toEqual([rec.id])
  })
})

describe("every terminal state wakes, once per session", () => {
  const outcomes: Array<[string, (id: string) => Promise<unknown>, string, string]> = [
    ["approved", id => engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, evidence), "decided: approved", "approved"],
    ["refused", id => engine.decideByChannel(id, "deny", WEB_CLICK_CHANNEL, evidence), "decided: refused", "denied"],
    ["cancelled", id => engine.cancel(id, { sessionId: "sess_req" }), "cancelled", "cancelled"],
  ]
  for (const [name, act, word, status] of outcomes) {
    it(`${name}: the detached wait settles its job once and prompts nobody`, async () => {
      const rec = ask()
      const adapter = createApprovalWaitAdapter(engine, asText)
      const job = fakeJob("sess_a")
      await adapter.subscribe({ id: rec.id }, job)
      await act(rec.id)
      expect(job.settled).toEqual([JSON.stringify({ status })])
      expect(sent).toEqual([])
    })

    it(`${name}: without an open job, a plain notice names the outcome`, async () => {
      const rec = ask()
      engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "gone" })
      await act(rec.id)
      expect(sent).toHaveLength(1)
      expect(sent[0]!.text).toContain(`[Approval ${rec.id} ${word}]`)
    })
  }

  it("wake: true plus a detached wait by the same session gives one prompt", async () => {
    const rec = ask({ sessionId: "sess_a" })
    const adapter = createApprovalWaitAdapter(engine, asText)
    const job = fakeJob("sess_a")
    await adapter.subscribe({ id: rec.id }, job)
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(job.settled).toHaveLength(1)
    expect(sent).toEqual([])
  })

  it("wake: true and a late target on the same session without a job give one notice", async () => {
    const rec = ask({ sessionId: "sess_a" })
    engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "gone" })
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(sent.map(s => s.to)).toEqual(["sess_a"])
  })

  it("two sessions waiting on the same approval each get theirs", async () => {
    const rec = ask()
    const adapter = createApprovalWaitAdapter(engine, asText)
    const a = fakeJob("sess_a")
    const b = fakeJob("sess_b")
    await adapter.subscribe({ id: rec.id }, a)
    await adapter.subscribe({ id: rec.id }, b)
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(a.settled).toHaveLength(1)
    expect(b.settled).toHaveLength(1)
  })

  it("the requester's own cancel is silent, but its open job still settles", async () => {
    const rec = ask({ sessionId: "sess_req" })
    const adapter = createApprovalWaitAdapter(engine, asText)
    const own = fakeJob("sess_req")
    await adapter.subscribe({ id: rec.id }, own)
    engine.addLateWake(rec.id, { sessionId: "sess_b", jobId: "gone" })
    await engine.cancel(rec.id, { sessionId: "sess_req" })
    expect(own.settled).toHaveLength(1)
    // Only the other session is told; the requester is not.
    expect(sent.map(s => s.to)).toEqual(["sess_b"])
  })

  it("the requester's own cancel sends it nothing with wake: true", async () => {
    const rec = ask({ sessionId: "sess_req" })
    await engine.cancel(rec.id, { sessionId: "sess_req" })
    expect(sent).toEqual([])
  })

  it("an operator cancel of someone else's request still wakes the requester", async () => {
    const rec = ask({ sessionId: "sess_req" })
    await engine.cancel(rec.id, { operator: true }, { operatorOverride: true })
    expect(sent.map(s => s.to)).toEqual(["sess_req"])
  })
})

describe("delegated answer", () => {
  const subject = { kind: "harness-permission" as const, id: "perm_1" }

  it("the requester's wake gets no notice for a request that was answered elsewhere", async () => {
    const rec = ask({ sessionId: "sess_a" })
    await engine.recordDelegatedAnswer({ subject, outcome: "allow", approvalIds: [rec.id] })
    expect(engine.get(rec.id)!.status).toBe("cancelled")
    expect(sent).toEqual([])
  })

  it("an open detached job still settles with the record, and gets no notice", async () => {
    const rec = ask({ sessionId: "sess_a" })
    const job = fakeJob("sess_a")
    await createApprovalWaitAdapter(engine, asText).subscribe({ id: rec.id }, job)
    await engine.recordDelegatedAnswer({ subject, outcome: "allow", approvalIds: [rec.id] })
    expect(job.settled).toEqual([JSON.stringify({ status: "cancelled" })])
    expect(sent).toEqual([])
  })

  it("a waiter without an open job is told it was handled by a delegated answer", async () => {
    const rec = ask({ sessionId: "sess_req" })
    engine.addLateWake(rec.id, { sessionId: "sess_b", jobId: "gone" })
    await engine.recordDelegatedAnswer({ subject, outcome: "allow", approvalIds: [rec.id] })
    expect(sent.map(s => s.to)).toEqual(["sess_b"])
    expect(sent[0]!.text).toContain("delegated answer")
  })
})

describe("notice texts and who is told", () => {
  it("the late waiter's notice leaves the title out; the wake notice keeps it", async () => {
    const rec = ask({ sessionId: "sess_req" })
    engine.addLateWake(rec.id, { sessionId: "sess_b", jobId: "gone" })
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    const byTarget = Object.fromEntries(sent.map(m => [m.to, m.text]))
    expect(byTarget["sess_req"]).toContain("Send it")
    expect(byTarget["sess_b"]).toContain(`[Approval ${rec.id} decided: approved]`)
    expect(byTarget["sess_b"]).not.toContain("Send it")
  })

  it("a plain cancel whose free text reason is 'delegated' is not a delegated answer", async () => {
    const rec = ask({ sessionId: "sess_a" })
    await engine.cancel(rec.id, { operator: true }, { operatorOverride: true, reason: "delegated" })
    expect(engine.get(rec.id)!.delegatedAnswer).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain(`[Approval ${rec.id} cancelled]`)
    expect(sent[0]!.text).not.toContain("déléguée")
  })

  it("an operator cancelling the request it made still tells the session named in wake", async () => {
    const rec = engine.request(
      { kind: "send", title: "Send it", preview: {}, payload: { x: 1 }, wake: { sessionId: "sess_a" } },
      { operator: true },
    )
    await engine.cancel(rec.id, { operator: true })
    expect(sent.map(m => m.to)).toEqual(["sess_a"])
  })

  it("only the session that cancelled is left out: another woken session is told", async () => {
    const rec = ask({ sessionId: "sess_req" })
    engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "gone" })
    await engine.cancel(rec.id, { sessionId: "sess_req" })
    expect(sent.map(m => m.to)).toEqual(["sess_a"])
  })
})

describe("what the engine returns never carries the late targets", () => {
  it("get, list, wait and every decision or cancel result leave lateWake out, the disk keeps it", async () => {
    const one = ask()
    const two = ask()
    const three = ask()
    for (const r of [one, two, three]) engine.addLateWake(r.id, { sessionId: "sess_a", jobId: `j_${r.id}` })
    expect("lateWake" in engine.get(one.id)!).toBe(false)
    expect(engine.list().some(r => "lateWake" in r)).toBe(false)
    expect("lateWake" in (await engine.decideByChannel(one.id, "approve", WEB_CLICK_CHANNEL, evidence))).toBe(false)
    expect("lateWake" in (await engine.wait(one.id, 0))!).toBe(false)
    expect("lateWake" in (await engine.cancel(two.id, { sessionId: "sess_req" }))).toBe(false)
    expect("lateWake" in (await engine.decideByChannel(three.id, "deny", WEB_CLICK_CHANNEL, evidence))).toBe(false)
    expect(engine.getLateWake(one.id)).toEqual([{ sessionId: "sess_a", jobId: `j_${one.id}` }])
  })
})

describe("expiry timer, edge cases", () => {
  it("an expiresAt that does not parse is armed with delay 0, like the read that expires it", async () => {
    const events: string[] = []
    bus.on("approval:expired", ev => void events.push(ev.approvalId))
    const rec = ask({ sessionId: "sess_a" }, { expiresAt: "not a date" })
    await vi.advanceTimersByTimeAsync(1)
    expect(events).toEqual([rec.id])
    expect(sent.map(m => m.to)).toEqual(["sess_a"])
    engine.get(rec.id)
    expect(events).toHaveLength(1)
  })

  it("with deferBootTimers a lapsed record expires only when the host arms the boot timers", async () => {
    const rec = ask(undefined, { expiresAt: new Date(Date.now() + 1000).toISOString() })
    engine.dispose()
    vi.setSystemTime(Date.now() + 5000)
    bus = createSessionEventBus()
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL], deferBootTimers: true })
    const events: string[] = []
    bus.on("approval:expired", ev => void events.push(ev.approvalId))
    await vi.advanceTimersByTimeAsync(100)
    expect(events).toEqual([])
    engine.armBootTimers()
    engine.armBootTimers()
    await vi.advanceTimersByTimeAsync(1)
    expect(events).toEqual([rec.id])
  })
})

describe("adapter lifecycle", () => {
  it("a record already decided at subscribe settles at once", async () => {
    const rec = ask()
    await engine.decideByChannel(rec.id, "deny", WEB_CLICK_CHANNEL, evidence)
    const job = fakeJob("sess_a")
    await createApprovalWaitAdapter(engine, asText).subscribe({ id: rec.id }, job)
    expect(job.settled).toEqual([JSON.stringify({ status: "denied" })])
    expect(engine.getLateWake(rec.id)).toEqual([])
  })

  it("cancel of the job removes the target: the later decision prompts nobody", async () => {
    const rec = ask()
    const adapter = createApprovalWaitAdapter(engine, asText)
    const job = fakeJob("sess_a")
    await adapter.subscribe({ id: rec.id }, job)
    await adapter.unsubscribe(job)
    await adapter.unsubscribe(job)
    expect(engine.getLateWake(rec.id)).toEqual([])
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(job.settled).toEqual([])
    expect(sent).toEqual([])
  })

  it("unsubscribing an old job does not remove the target a newer wait of the same session set", async () => {
    const rec = ask()
    const adapter = createApprovalWaitAdapter(engine, asText)
    const first = fakeJob("sess_a")
    const second = fakeJob("sess_a")
    await adapter.subscribe({ id: rec.id }, first)
    await adapter.subscribe({ id: rec.id }, second)
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_a", jobId: second.jobId }])
    await adapter.unsubscribe(first)
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_a", jobId: second.jobId }])
  })

  it("waiting again after a restart leaves one target and one prompt", async () => {
    const rec = ask()
    const before = fakeJob("sess_a")
    await createApprovalWaitAdapter(engine, asText).subscribe({ id: rec.id }, before)
    // Restart: the new engine reads the record, the job table is gone.
    engine.dispose()
    engine = build()
    const after = fakeJob("sess_a")
    await createApprovalWaitAdapter(engine, asText).subscribe({ id: rec.id }, after)
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_a", jobId: after.jobId }])
  })

  it("engine.wait frees its waiter at once on abort and answers the current record", async () => {
    const rec = ask()
    const controller = new AbortController()
    const waiting = engine.wait(rec.id, 45_000, controller.signal)
    controller.abort()
    await expect(waiting).resolves.toMatchObject({ id: rec.id, status: "pending" })
    // The freed waiter does not keep a timer or a resolver behind.
    expect(vi.getTimerCount()).toBe(1) // only the expiry timer
  })
})

describe("retarget (the caller's row was superseded)", () => {
  const movingJob = (from: string) => {
    let caller = from
    const settled: unknown[] = []
    const job: ToolJobHandle = {
      jobId: `job_move_${++jobSeq}`,
      get callerSessionId() {
        return caller
      },
      signal: new AbortController().signal,
      settle: r => void settled.push(r),
      fail: () => {},
      timeOut: () => {},
    }
    return { job, settled, moveTo: (to: string) => void (caller = to) }
  }
  const supersede = (): void => {
    sessions.set("sess_a", { id: "sess_a", status: "killed", continuedTo: "sess_b", startedAt: "2026-12-01T10:00:00Z" })
  }

  it("a pending record: the late target moves to the successor in one write", async () => {
    const adapter = createApprovalWaitAdapter(engine, asText)
    const rec = ask({ sessionId: "sess_req" })
    const m = movingJob("sess_a")
    await adapter.subscribe({ id: rec.id }, m.job)
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_a", jobId: m.job.jobId }])
    m.moveTo("sess_b")
    supersede()
    await adapter.retarget!(m.job, "sess_a")
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_b", jobId: m.job.jobId }])
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(m.settled).toHaveLength(1)
    expect(sent.filter(m => m.to === "sess_a" || m.to === "sess_b")).toEqual([])
  })

  it("a record that is no longer pending: the old target is left alone and the one prompt is the job report", async () => {
    const adapter = createApprovalWaitAdapter(engine, asText)
    const rec = ask({ sessionId: "sess_req" })
    const m = movingJob("sess_a")
    await adapter.subscribe({ id: rec.id }, m.job)
    m.moveTo("sess_b")
    supersede()
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    // The target is refused on a terminal record, and nothing is removed.
    expect(engine.moveLateWake(rec.id, m.job.jobId, "sess_b")).toBe(false)
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_a", jobId: m.job.jobId }])
    await adapter.retarget!(m.job, "sess_a")
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_a", jobId: m.job.jobId }])
    // The wake settled the job once and sent no plain notice next to the report: one prompt, never zero, never two.
    expect(m.settled).toHaveLength(1)
    expect(sent.filter(m => m.to === "sess_a" || m.to === "sess_b")).toEqual([])
  })

  it("moveLateWake replaces a target the successor already has, and refuses an unknown job", () => {
    const rec = ask()
    engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "j1" })
    engine.addLateWake(rec.id, { sessionId: "sess_b", jobId: "j2" })
    expect(engine.moveLateWake(rec.id, "j1", "sess_b")).toBe(true)
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_b", jobId: "j1" }])
    expect(engine.moveLateWake(rec.id, "nope", "sess_a")).toBe(false)
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: "sess_b", jobId: "j1" }])
  })
})
