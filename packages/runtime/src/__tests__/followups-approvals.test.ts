/**
 * Approvals projected into the follow-up ledger, and the ledger's own clock
 * (`followups/approval-projection.ts`, `followups/scheduler.ts`): a pending
 * approval is a wait with no action from any agent, closes with the decision,
 * and an expiry is "unanswered", never an approval; a restart loses nothing
 * and fires nothing twice; missed dues come as one notice per owner.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import {
  createFollowupLedger,
  createFollowupScheduler,
  inertFollowupHost,
  renderDueNoticeText,
  wireApprovalProjection,
  type DueNotice,
  type FollowupHost,
  type FollowupLedger,
  type FollowupScheduler,
  type ApprovalProjection,
} from "../followups/index.js"

const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }
const T0 = Date.parse("2026-12-11T10:00:00Z")

let approvalsHome: string
let followupsHome: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let ledger: FollowupLedger
let projection: ApprovalProjection
let scheduler: FollowupScheduler | undefined
let labels: Map<string, string>
const agentA = { kind: "agent", id: "ops" } as const

function boot(host?: FollowupHost) {
  ledger = createFollowupLedger({ homeDir: followupsHome })
  projection = wireApprovalProjection({
    ledger,
    approvals: engine,
    sessionEvents: bus,
    agentIdOfSession: id => labels.get(id),
  })
  projection.reconcile()
  scheduler = createFollowupScheduler({
    ledger,
    ...(host ? { host } : {}),
    touchSubject: s => {
      if (s.kind === "approval") projection.sync(s.ref)
    },
    launchGapMs: 0,
    jitterMs: 0,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  approvalsHome = mkdtempSync(join(tmpdir(), "fu-appr-"))
  followupsHome = mkdtempSync(join(tmpdir(), "fu-ledger-"))
  bus = createSessionEventBus()
  engine = createApprovalsEngine({ homeDir: approvalsHome, sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  labels = new Map([["sess_1", "Ops"]])
  scheduler = undefined
})

afterEach(() => {
  scheduler?.stop()
  projection?.dispose()
  engine.dispose()
  vi.useRealTimers()
  rmSync(approvalsHome, { recursive: true, force: true })
  rmSync(followupsHome, { recursive: true, force: true })
})

const ask = (extra: Record<string, unknown> = {}, requester: { sessionId: string } | { operator: true } = { sessionId: "sess_1" }) =>
  engine.request({ kind: "send", title: "Send the invoice", preview: {}, payload: { n: 1 }, ...extra }, requester)

describe("approvals projected as waits", () => {
  it("a pending approval appears as a wait with no action from any agent, and closes at the decision", async () => {
    boot()
    expect(ledger.list()).toEqual([])
    const apr = ask()
    const waits = ledger.list({ kind: "wait" })
    expect(waits).toHaveLength(1)
    const wait = waits[0]!
    expect(wait.subject).toEqual({ kind: "approval", ref: apr.id })
    expect(wait.state).toBe("open")
    expect(wait.openedBy).toBe("host")
    expect(wait.owner).toBe("ops") // agent identity (label), never the session id
    expect(wait.principal).toBe("owner")
    expect(wait.subjectExpiresAt).toBe(apr.expiresAt)
    expect(wait.outcome).toBeUndefined()

    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence)
    const closed = ledger.get(wait.id)!
    expect(closed.state).toBe("closed")
    expect(closed.outcome).toBe("answered")
    expect(closed.evidence?.[0]).toMatchObject({ kind: "approval", ref: apr.id })
  })

  it("is recorded even when the requester asked for the approval not to be announced", () => {
    boot()
    ask({ reach: false })
    expect(ledger.list({ kind: "wait" })).toHaveLength(1)
  })

  it("a denial closes the wait declined; a cancel by the requester closes it withdrawn", async () => {
    boot()
    const a = ask()
    const b = ask()
    await engine.decideByChannel(a.id, "deny", WEB_CLICK_CHANNEL, evidence)
    await engine.cancel(b.id, { sessionId: "sess_1" }, { supersedeBy: "apr_next" })
    expect(ledger.findApprovalWait(a.id)?.outcome).toBe("declined")
    const withdrawn = ledger.findApprovalWait(b.id)!
    expect(withdrawn.outcome).toBe("withdrawn")
    expect(withdrawn.state).toBe("closed")
  })

  it("an operator-requested approval is a wait with no owner", () => {
    boot()
    ask({}, { operator: true })
    expect(ledger.list({ kind: "wait" })[0]!.owner).toBeUndefined()
  })

  it("an agent cannot close the projected wait of its own approval", () => {
    boot()
    const apr = ask()
    const wait = ledger.findApprovalWait(apr.id)!
    expect(() => ledger.close(wait.id, { outcome: "withdrawn", reason: "skip" }, agentA)).toThrowError(/subject|approval/)
    expect(ledger.get(wait.id)?.state).toBe("open")
  })

  it("expiry: the wait becomes unanswered, stays open, and has no outcome, never an approval", async () => {
    boot()
    const apr = ask({ expiresAt: new Date(T0 + 60_000).toISOString() })
    const wait = ledger.findApprovalWait(apr.id)!
    // nobody reads the approval: the ledger's own timer must notice the instant
    await scheduler!.start()
    await vi.advanceTimersByTimeAsync(61_000)
    const after = ledger.get(wait.id)!
    expect(after.state).toBe("open")
    expect(after.unanswered?.reason).toBe("subject-expired")
    expect(after.outcome).toBeUndefined()
    expect(after.history.map(h => h.event)).toContain("subject-unanswered")
    expect(engine.get(apr.id)?.status).toBe("expired")
    expect(after).not.toHaveProperty("outcome")
    expect(JSON.stringify(after)).not.toMatch(/approved/)
  })

  it("expiry notifies the owner's host once, as 'subject-expired', never as a decision", async () => {
    const notices: DueNotice[] = []
    boot({ ensureAgentSession: async () => ({ sessionId: "s" }), deliverDueNotice: async n => void notices.push(n) })
    ask({ expiresAt: new Date(T0 + 60_000).toISOString() })
    await scheduler!.start()
    await vi.advanceTimersByTimeAsync(61_000)
    await scheduler!.tick()
    expect(notices).toHaveLength(1)
    expect(notices[0]!.owner).toBe("ops")
    expect(notices[0]!.items.map(i => i.reason)).toEqual(["subject-expired"])
    expect(renderDueNoticeText(notices[0]!)).toContain("NOT an approval")
  })

  it("the default host is inert: expiry is recorded, nobody is woken, nothing is flagged orphaned", async () => {
    boot()
    expect(inertFollowupHost.inert).toBe(true)
    const apr = ask({ expiresAt: new Date(T0 + 1000).toISOString() })
    vi.setSystemTime(T0 + 5000)
    await scheduler!.start()
    const wait = ledger.findApprovalWait(apr.id)!
    expect(wait.unanswered).toBeDefined()
    expect(wait.firedAt).toBeDefined()
    expect(wait.flags ?? []).not.toContain("orphaned")
  })
})

describe("restart", () => {
  it("a daemon restart loses no wait and re-projects nothing twice", async () => {
    boot()
    const apr = ask()
    const before = ledger.findApprovalWait(apr.id)!
    scheduler!.stop()
    projection.dispose()
    boot() // simulated restart: new ledger + projection on the same dirs
    const waits = ledger.list({ kind: "wait" })
    expect(waits).toHaveLength(1)
    expect(waits[0]!.id).toBe(before.id)
  })

  it("a decision made while the ledger was down closes the wait on the next boot", async () => {
    boot()
    const apr = ask()
    projection.dispose()
    scheduler!.stop()
    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence) // nobody listening
    boot()
    expect(ledger.findApprovalWait(apr.id)?.outcome).toBe("answered")
  })

  it("an approval that expired while the daemon was down is unanswered, not approved", async () => {
    boot()
    const apr = ask({ expiresAt: new Date(T0 + 60_000).toISOString() })
    scheduler!.stop()
    projection.dispose()
    vi.setSystemTime(T0 + 3_600_000)
    boot()
    const wait = ledger.findApprovalWait(apr.id)!
    expect(wait.unanswered).toBeDefined()
    expect(wait.outcome).toBeUndefined()
  })

  it("missed dues come as ONE late notice per owner, once, and a second restart fires nothing", async () => {
    const notices: DueNotice[] = []
    const host: FollowupHost = {
      ensureAgentSession: async () => ({ sessionId: "s" }),
      deliverDueNotice: async n => void notices.push(n),
    }
    boot(host)
    const other = { kind: "agent", id: "writer" } as const
    for (const t of ["a", "b", "c"]) ledger.open({ kind: "commitment", title: `ops ${t}`, due: { in: "PT1H" } }, agentA)
    for (const t of ["d", "e"]) ledger.open({ kind: "commitment", title: `writer ${t}`, due: { in: "PT2H" } }, other)
    scheduler!.stop()

    vi.setSystemTime(T0 + 6 * 3_600_000) // the daemon was down for 6 hours
    boot(host)
    await scheduler!.start()
    expect(notices).toHaveLength(2) // one per owner, not five
    const ops = notices.find(n => n.owner === "ops")!
    expect(ops.items).toHaveLength(3)
    expect(ops.late).toBe(true)
    expect(ops.items.every(i => i.lateByMs > 0)).toBe(true)
    expect(ledger.list().every(f => f.flags?.includes("late"))).toBe(true)

    await scheduler!.tick()
    expect(notices).toHaveLength(2)
    scheduler!.stop()
    boot(host) // restart again
    await scheduler!.start()
    expect(notices).toHaveLength(2) // nothing fires a second time
  })

  it("caps concurrent launches after downtime", async () => {
    let live = 0
    let peak = 0
    const host: FollowupHost = {
      ensureAgentSession: async () => ({ sessionId: "s" }),
      deliverDueNotice: async () => {
        live++
        peak = Math.max(peak, live)
        await new Promise<void>(r => setTimeout(r, 10))
        live--
      },
    }
    ledger = createFollowupLedger({ homeDir: followupsHome })
    for (const id of ["a1", "a2", "a3", "a4", "a5"]) {
      ledger.open({ kind: "commitment", title: `t ${id}`, due: { in: "PT1H" } }, { kind: "agent", id })
    }
    vi.setSystemTime(T0 + 3 * 3_600_000)
    const sched = createFollowupScheduler({ ledger, host, maxConcurrentLaunches: 2, launchGapMs: 0, jitterMs: 0 })
    const done = sched.start()
    await vi.advanceTimersByTimeAsync(200)
    await done
    sched.stop()
    expect(peak).toBe(2)
    expect(ledger.pendingTimerEvents()).toEqual([])
  })

  it("a commitment fires at its due instant through the armed timer", async () => {
    const notices: DueNotice[] = []
    boot({ ensureAgentSession: async () => ({ sessionId: "s" }), deliverDueNotice: async n => void notices.push(n) })
    ledger.open({ kind: "commitment", title: "on time", due: { in: "PT30M" } }, agentA)
    await scheduler!.start()
    expect(notices).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.late).toBe(false)
    expect(notices[0]!.items[0]!.reason).toBe("due")
  })

  it("a failing host is retried with a bound and never spams", async () => {
    let calls = 0
    boot({
      ensureAgentSession: async () => ({ sessionId: "s" }),
      deliverDueNotice: async () => {
        calls++
        throw new Error("boom")
      },
    })
    const f = ledger.open({ kind: "commitment", title: "x", due: { in: "PT1M" } }, agentA)
    await scheduler!.start()
    vi.setSystemTime(T0 + 120_000)
    await scheduler!.tick()
    expect(calls).toBe(1)
    await scheduler!.tick() // inside the retry delay: nothing
    expect(calls).toBe(1)
    expect(ledger.get(f.id)?.deliveryAttempts).toBe(1)
    expect(ledger.get(f.id)?.firedAt).toBeUndefined()
  })
})
