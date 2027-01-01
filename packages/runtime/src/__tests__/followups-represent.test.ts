/**
 * Presenting an unanswered wait to the human again (`followups/represent.ts`),
 * on a simulated clock: re-presented at the scheduled time, never in quiet
 * hours, at most N a day; each reminder replaces the previous presentation
 * (`superseded`) and keeps routing the answer to the subject's judge; "later"
 * re-dates, "drop" cancels the approval (never denies it); an exhausted
 * calendar lists the wait in the review and never closes it.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReachAdapter, ReachCloseOutcome, ReachMessage } from "@agentproto/reach"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { applyReachAnswer, approvalDedupeKey, createReachRouter, type ReachAnswerJudges, type ReachRouter } from "../reach/index.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import {
  createFollowupLedger,
  createRepresentation,
  describeReminder,
  registerFollowupTools,
  resolveRepresentConfig,
  wireApprovalProjection,
  type ApprovalProjection,
  type FollowupLedger,
  type RepresentConfig,
  type RepresentRequest,
  type Representation,
} from "../followups/index.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

// 2026-12-11 is winter time in Paris: UTC+1.
const T0 = Date.parse("2026-12-11T10:00:00Z") // 11:00 Paris
const HOUR = 3_600_000
const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }

const CONFIG: RepresentConfig = {
  steps: ["PT4H", "P1D", "P1D"],
  maxPerDay: 2,
  quietHours: { start: "22:00", end: "09:30", timezone: "Europe/Paris" },
  snoozes: [
    { id: "tomorrow", in: "P1D", label: "Later: tomorrow" },
    { id: "3d", in: "P3D", label: "Later: in 3 days" },
    { id: "1w", in: "P7D", label: "Later: in a week" },
  ],
  maxSnoozes: 3,
  dropLabel: "Drop it",
}

let approvalsHome: string
let followupsHome: string
let reachHome: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let ledger: FollowupLedger
let projection: ApprovalProjection
let rep: Representation | undefined
let sent: RepresentRequest[]

function boot(config: RepresentConfig = CONFIG, presenter?: (req: RepresentRequest) => Promise<"sent" | "skipped" | "failed">) {
  ledger = createFollowupLedger({ homeDir: followupsHome })
  projection = wireApprovalProjection({ ledger, approvals: engine, sessionEvents: bus, agentIdOfSession: id => (id === "sess_1" ? "ops" : undefined) })
  projection.reconcile()
  rep = createRepresentation({
    ledger,
    config,
    approvals: {
      get: id => engine.get(id),
      cancel: (id, reason) => engine.cancel(id, { operator: true }, { operatorOverride: true, reason }),
    },
    presenter: {
      present: async req => {
        sent.push(req)
        return presenter ? presenter(req) : "sent"
      },
    },
  })
  rep.start()
  return rep
}

const ask = (title = "Send the invoice") =>
  engine.request({ kind: "send", title, preview: {}, payload: { n: 1 } }, { sessionId: "sess_1" })
const at = (iso: string): void => void vi.setSystemTime(Date.parse(iso))
const waitOf = (approvalId: string) => ledger.findApprovalWait(approvalId)!

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  approvalsHome = mkdtempSync(join(tmpdir(), "fu-rep-appr-"))
  followupsHome = mkdtempSync(join(tmpdir(), "fu-rep-ledger-"))
  reachHome = mkdtempSync(join(tmpdir(), "fu-rep-reach-"))
  bus = createSessionEventBus()
  engine = createApprovalsEngine({ homeDir: approvalsHome, sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  sent = []
  rep = undefined
})

afterEach(() => {
  rep?.stop()
  projection?.dispose()
  engine.dispose()
  vi.useRealTimers()
  for (const d of [approvalsHome, followupsHome, reachHome]) rmSync(d, { recursive: true, force: true })
})

describe("the calendar, in active hours only", () => {
  it("re-presents an undecided approval at the scheduled time, not before", async () => {
    const r = boot()
    const apr = ask()
    at("2026-12-11T13:59:00Z")
    await r.tick()
    expect(sent).toHaveLength(0)
    at("2026-12-11T14:00:00Z") // 15:00 Paris, PT4H after the request
    await r.tick()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ approvalId: apr.id, ordinal: 2 })
    expect(waitOf(apr.id).represent).toMatchObject({ ordinal: 2, stepsDone: 1 })
    // Nothing more until the next step, a day later.
    at("2026-12-11T20:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(1)
  })

  it("never during quiet hours: a reminder due at 23:00 Paris goes out at 09:30 Paris", async () => {
    const r = boot()
    vi.setSystemTime(Date.parse("2026-12-11T18:00:00Z")) // 19:00 Paris
    const apr = ask()
    expect(r.nextPresentationAt(waitOf(apr.id).id)).toBe(Date.parse("2026-12-12T08:30:00Z"))
    at("2026-12-11T22:30:00Z") // 23:30 Paris, past the PT4H mark, inside quiet hours
    await r.tick()
    at("2026-12-12T08:29:00Z") // 09:29 Paris
    await r.tick()
    expect(sent).toHaveLength(0)
    at("2026-12-12T08:30:00Z") // 09:30 Paris
    await r.tick()
    expect(sent).toHaveLength(1)
  })

  it("quiet hours are read in the configured zone, not in UTC", () => {
    const r = boot({ ...CONFIG, quietHours: { start: "12:00", end: "13:00", timezone: "America/New_York" } })
    const apr = ask() // 10:00Z is 05:00 in New York in December
    // PT4H later is 09:00 in New York: active.
    expect(r.nextPresentationAt(waitOf(apr.id).id)).toBe(T0 + 4 * HOUR)
  })

  it("at most N reminders a day per human; the rest wait for the next active day", async () => {
    const r = boot() // maxPerDay 2
    const a = ask("one")
    const b = ask("two")
    const c = ask("three")
    at("2026-12-11T14:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(2)
    const held = [a, b, c].find(x => !sent.some(s => s.approvalId === x.id))!
    expect(r.nextPresentationAt(waitOf(held.id).id)).toBe(Date.parse("2026-12-12T08:30:00Z"))
    at("2026-12-11T15:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(2)
    at("2026-12-12T08:30:00Z")
    await r.tick()
    expect(sent.map(s => s.approvalId)).toContain(held.id)
  })

  it("the first presentation is not the cap's business: it only counts reminders", () => {
    const r = boot({ ...CONFIG, maxPerDay: 1 })
    ask("one")
    ask("two")
    ask("three")
    // Three approvals were opened (and presented first by the channel): none counted.
    expect(ledger.list({ kind: "wait" }).every(w => (w.represent?.presentations.length ?? 0) === 0)).toBe(true)
    expect(r.review()).toEqual([])
  })

  it("the reminder says the age and what it blocks, and is never a byte-identical repeat", async () => {
    const r = boot()
    ask()
    at("2026-12-11T14:00:00Z")
    await r.tick()
    at("2026-12-12T14:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(2)
    expect(sent[0]!.reminder).toContain("Asked 4 hours ago")
    expect(sent[0]!.reminder).toContain("agent ops is waiting on this decision")
    expect(sent[1]!.reminder).toContain("Asked 28 hours ago")
    expect(sent[1]!.reminder).not.toEqual(sent[0]!.reminder)
    expect(describeReminder({ ordinal: 2, ageMs: HOUR, blocks: 0 })).toContain("stays pending until you decide")
  })

  it("a failed presentation is retried, not counted", async () => {
    let fail = true
    const r = boot(CONFIG, async () => (fail ? "failed" : "sent"))
    const apr = ask()
    at("2026-12-11T14:00:00Z")
    await r.tick()
    expect(waitOf(apr.id).represent).toBeUndefined()
    fail = false
    at("2026-12-11T14:16:00Z")
    await r.tick()
    expect(waitOf(apr.id).represent?.ordinal).toBe(2)
  })

  it("a decided approval is never presented again", async () => {
    const r = boot()
    const apr = ask()
    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence)
    at("2026-12-11T14:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(0)
  })

  it("survives a restart: nothing is lost, nothing is sent twice", async () => {
    let r = boot()
    const apr = ask()
    at("2026-12-11T14:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(1)
    r.stop()
    projection.dispose()
    r = boot()
    await r.tick()
    expect(sent).toHaveLength(1)
    expect(waitOf(apr.id).represent?.presentations).toHaveLength(1)
  })
})

describe("answers that are not decisions", () => {
  it("\"later\" re-dates the next presentation (in active hours) and is bounded per wait", async () => {
    const r = boot()
    const apr = ask()
    const wait = waitOf(apr.id)
    at("2026-12-11T12:00:00Z")
    const first = r.snooze(wait.id, "tomorrow")
    expect(first).toMatchObject({ ok: true, until: "2026-12-12T12:00:00.000Z" })
    expect(r.nextPresentationAt(wait.id)).toBe(Date.parse("2026-12-12T12:00:00Z"))
    // Not presented at the calendar's own time any more.
    at("2026-12-11T14:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(0)
    at("2026-12-12T12:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(1)
    expect(waitOf(apr.id).represent).toMatchObject({ ordinal: 2, snoozes: 1, stepsDone: 0 })

    expect(r.snooze(wait.id, "3d")).toMatchObject({ ok: true })
    expect(r.snooze(wait.id, "1w")).toMatchObject({ ok: true })
    expect(r.snooze(wait.id, "tomorrow")).toEqual({ ok: false, reason: "snooze_limit" })
    expect(waitOf(apr.id).represent?.review).toMatchObject({ reason: "snooze-limit" })
    expect(waitOf(apr.id).state).toBe("open")
    expect(r.snooze(wait.id, "never")).toEqual({ ok: false, reason: "unknown_option" })
  })

  it("a snooze landing in quiet hours is pushed to the end of them", () => {
    const r = boot()
    vi.setSystemTime(Date.parse("2026-12-11T21:30:00Z")) // 22:30 Paris
    const apr = ask()
    r.snooze(waitOf(apr.id).id, "tomorrow") // 22:30 Paris tomorrow
    expect(r.nextPresentationAt(waitOf(apr.id).id)).toBe(Date.parse("2026-12-13T08:30:00Z"))
  })

  it("says so when the request expires before the snoozed date", () => {
    const r = boot()
    const apr = engine.request(
      { kind: "send", title: "short", preview: {}, payload: {}, expiresAt: new Date(T0 + 2 * HOUR).toISOString() },
      { sessionId: "sess_1" },
    )
    expect(r.snooze(waitOf(apr.id).id, "tomorrow")).toMatchObject({ ok: true, expiresBeforeSnooze: true })
  })

  it("\"drop\" closes the wait dropped and CANCELS the approval, never denies it", async () => {
    const r = boot()
    const apr = ask()
    const wait = waitOf(apr.id)
    expect(await r.drop(wait.id)).toEqual({ ok: true, waitId: wait.id })
    expect(engine.get(apr.id)?.status).toBe("cancelled")
    expect(engine.get(apr.id)?.decision).toBeUndefined()
    const closed = ledger.get(wait.id)!
    expect(closed).toMatchObject({ state: "closed", outcome: "dropped" })
    expect(await r.drop(wait.id)).toEqual({ ok: false, reason: "not_open" })
  })

  it("drop on an approval already decided changes nothing", async () => {
    const r = boot()
    const apr = ask()
    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(await r.drop(waitOf(apr.id).id)).toEqual({ ok: false, reason: "not_open" })
    expect(engine.get(apr.id)?.status).toBe("approved")
    expect(waitOf(apr.id).outcome).toBe("answered")
  })

  it("no agent-callable surface produces them", () => {
    boot()
    const apr = ask()
    const wait = waitOf(apr.id)
    const agent = { kind: "agent", id: "ops" } as const
    expect(() => ledger.close(wait.id, { outcome: "dropped" as never, reason: "x" }, agent)).toThrowError(/cannot be written/)
    expect(() => ledger.close(wait.id, { outcome: "declined" as never, reason: "x" }, agent)).toThrowError(/cannot be written/)
    const names: string[] = []
    registerFollowupTools({ tool: (name: string) => void names.push(name) } as unknown as McpServer, { ledger })
    expect(names.join(" ")).not.toMatch(/snooze|drop|represent/i)
    // The ids are reserved: an agent cannot offer them as its own options.
    expect(() =>
      ledger.open(
        { kind: "wait", title: "q", ask: { options: [{ id: "drop", label: "x" }], ifUnanswered: "nothing" } },
        { kind: "operator" },
      ),
    ).toThrowError(/reserved/)
  })
})

describe("calendar over: the review", () => {
  it("the wait is listed in the review, stays open, and is never closed by the host", async () => {
    const r = boot({ ...CONFIG, maxPerDay: 5 })
    const apr = ask()
    for (const iso of ["2026-12-11T14:00:00Z", "2026-12-12T14:00:00Z", "2026-12-13T14:00:00Z"]) {
      at(iso)
      await r.tick()
    }
    expect(sent).toHaveLength(3)
    const w = waitOf(apr.id)
    expect(w.represent?.review).toMatchObject({ reason: "calendar-exhausted" })
    expect(w.state).toBe("open")
    expect(w.outcome).toBeUndefined()
    expect(r.review().map(x => x.id)).toEqual([w.id])
    // Months later: still open, still no outcome, nothing sent.
    at("2027-03-01T10:00:00Z")
    await r.tick()
    expect(sent).toHaveLength(3)
    expect(waitOf(apr.id)).toMatchObject({ state: "open" })
    expect(waitOf(apr.id).outcome).toBeUndefined()
    expect(engine.get(apr.id)?.status === "pending" || engine.get(apr.id)?.status === "expired").toBe(true)
  })
})

describe("configuration", () => {
  it("absent: off; present: generic defaults for what is omitted; typos are reported, not swallowed", () => {
    expect(resolveRepresentConfig(undefined)).toBeUndefined()
    const bare = resolveRepresentConfig({})!
    expect(bare.config.steps).toEqual(["PT4H", "P1D", "P3D"])
    expect(bare.config.maxPerDay).toBe(3)
    expect(bare.warnings).toEqual([])
    expect(resolveRepresentConfig({ steps: [], maxPerDay: 0 })!.warnings).toHaveLength(2)
    const bad = resolveRepresentConfig({ steps: ["soon"], maxPerDay: -1, quietHours: { start: "9pm", end: "09:30", timezone: "Nowhere/City" } })!
    expect(bad.warnings).toHaveLength(3)
    expect(bad.config.maxPerDay).toBe(3)
    const host = resolveRepresentConfig({
      steps: ["P1D", "P1D"],
      maxPerDay: 3,
      quietHours: { start: "22:00", end: "09:30", timezone: "Europe/Paris" },
    })!
    expect(host.warnings).toEqual([])
    expect(host.config.quietHours).toEqual({ start: "22:00", end: "09:30", timezone: "Europe/Paris" })
  })
})

describe("one live presentation, answers always routed to the subject", () => {
  type Sent = { message: ReachMessage }
  let adapterSent: Sent[]
  let closes: { key: string; outcome: ReachCloseOutcome; ordinal?: number }[]
  let order: string[]
  let router: ReachRouter

  beforeEach(() => {
    adapterSent = []
    closes = []
    order = []
    const adapter: ReachAdapter = {
      id: "chat",
      kind: "telegram",
      capabilities: { maxChars: 4096, actions: 2, files: false, link: false, defers: false, retracts: true, identity: true },
      async send(message) {
        adapterSent.push({ message })
        order.push(`send:${message.ordinal ?? 1}`)
        return { status: "delivered", adapterId: "chat", at: new Date().toISOString() }
      },
      async close(key, outcome, ordinal) {
        closes.push({ key, outcome, ...(ordinal !== undefined ? { ordinal } : {}) })
        order.push(`close:${outcome}`)
      },
    }
    router = createReachRouter({ events: bus, engine, route: [adapter], log: () => {} })
  })

  const present = async (req: RepresentRequest) => {
    const r = await router.represent(req.approvalId, { ordinal: req.ordinal, reminder: req.reminder })
    return r === "sent" ? ("sent" as const) : r === "skipped" ? ("skipped" as const) : ("failed" as const)
  }

  it("closes the previous presentation superseded before sending the next, with a higher ordinal and the same key", async () => {
    const r = boot(CONFIG, present)
    const apr = ask()
    await router.route(apr.id)
    expect(order).toEqual(["send:1"])
    at("2026-12-11T14:00:00Z")
    await r.tick()
    at("2026-12-12T14:00:00Z")
    await r.tick()
    expect(order).toEqual(["send:1", "close:superseded", "send:2", "close:superseded", "send:3"])
    expect(closes.every(c => c.key === approvalDedupeKey(apr.id))).toBe(true)
    // The close names which presentation it retires.
    expect(closes.map(c => c.ordinal)).toEqual([1, 2])
    const [first, second, third] = adapterSent.map(s => s.message)
    expect(first!.ordinal).toBeUndefined()
    expect(second!.ordinal).toBe(2)
    expect(third!.ordinal).toBe(3)
    expect(new Set(adapterSent.map(s => s.message.dedupeKey))).toEqual(new Set([approvalDedupeKey(apr.id)]))
    expect(second!.sections?.[0]).toMatchObject({ title: "Reminder" })
    expect(second!.summary).toMatch(/^Reminder 1: /)
    expect(second!.ask).toEqual({ ref: apr.id, options: ["approve", "deny"] })
  })

  it("a failed close never blocks the re-presentation", async () => {
    const apr = ask()
    await router.route(apr.id)
    const send = adapterSent.length
    // Same route, an adapter whose close throws.
    const flaky: ReachAdapter = {
      id: "chat",
      kind: "telegram",
      capabilities: { maxChars: 4096, actions: 2, files: false, link: false, defers: false, retracts: true, identity: true },
      send: async message => {
        adapterSent.push({ message })
        return { status: "delivered", adapterId: "chat", at: new Date().toISOString() }
      },
      close: async () => {
        throw new Error("boom")
      },
    }
    const flakyRouter = createReachRouter({ events: bus, engine, route: [flaky], log: () => {} })
    expect(await flakyRouter.represent(apr.id, { ordinal: 2, reminder: "later" })).toBe("sent")
    expect(adapterSent.length).toBe(send + 1)
  })

  it("a restart does not announce a presentation whose receipt is kept", async () => {
    const apr = ask()
    await router.route(apr.id)
    expect(await router.represent(apr.id, { ordinal: 2, reminder: "r" })).toBe("sent")
    const count = adapterSent.length
    expect(await router.represent(apr.id, { ordinal: 2, reminder: "r" })).toBe("sent")
    expect(adapterSent.length).toBe(count)
    expect(engine.listReachReceipts(apr.id).map(x => x.ordinal)).toEqual([undefined, 2])
  })

  it("an answer to an OLD presentation is applied to the subject's judge, or refused cleanly once it is decided", async () => {
    const r = boot(CONFIG, present)
    const apr = ask()
    await router.route(apr.id)
    at("2026-12-11T14:00:00Z")
    await r.tick() // presentation 2 replaced presentation 1
    // The key never changed: an answer carrying it, from the replaced card, is the same answer.
    const judges: ReachAnswerJudges = { approvals: { engine } }
    const ok = await applyReachAnswer(judges, { channel: WEB_CLICK_CHANNEL }, {
      dedupeKey: approvalDedupeKey(apr.id),
      option: "approve",
      actor: { kind: "chat", id: "1", verifiedBy: "allow-list" },
    })
    expect(ok).toMatchObject({ ok: true, applied: "approval", status: "approved" })
    expect(waitOf(apr.id).outcome).toBe("answered")
    const late = await applyReachAnswer(judges, { channel: WEB_CLICK_CHANNEL }, {
      dedupeKey: approvalDedupeKey(apr.id),
      option: "deny",
      actor: { kind: "chat", id: "1", verifiedBy: "allow-list" },
    })
    expect(late).toEqual({ ok: false, reason: "not_pending" })
  })

  it("snooze and drop reach the wait's judge from any presentation; without that judge they are refused, not dropped into another", async () => {
    const r = boot(CONFIG, present)
    const apr = ask()
    const answerOf = (option: string) => ({
      dedupeKey: approvalDedupeKey(apr.id),
      option,
      actor: { kind: "chat", id: "1", verifiedBy: "allow-list" },
    })
    const waits = {
      snooze: (approvalId: string, id: string) => r.snooze(waitOf(approvalId).id, id),
      drop: (approvalId: string) => r.drop(waitOf(approvalId).id),
    }
    expect(await applyReachAnswer({ approvals: { engine } }, { channel: WEB_CLICK_CHANNEL }, answerOf("snooze:tomorrow"))).toEqual({
      ok: false,
      reason: "unknown_option",
    })
    expect(engine.get(apr.id)?.status).toBe("pending")
    const judges: ReachAnswerJudges = { approvals: { engine }, waits }
    expect(await applyReachAnswer(judges, { channel: "not-declared" }, answerOf("drop"))).toEqual({ ok: false, reason: "channel_not_declared" })
    expect(await applyReachAnswer(judges, { channel: WEB_CLICK_CHANNEL }, answerOf("snooze:tomorrow"))).toMatchObject({ ok: true, applied: "snooze" })
    expect(await applyReachAnswer(judges, { channel: WEB_CLICK_CHANNEL }, answerOf("snooze:nope"))).toEqual({ ok: false, reason: "unknown_option" })
    expect(await applyReachAnswer(judges, { channel: WEB_CLICK_CHANNEL }, answerOf("drop"))).toMatchObject({ ok: true, applied: "drop" })
    expect(engine.get(apr.id)?.status).toBe("cancelled")
    expect(waitOf(apr.id).outcome).toBe("dropped")
    expect(await applyReachAnswer(judges, { channel: WEB_CLICK_CHANNEL }, answerOf("drop"))).toEqual({ ok: false, reason: "not_pending" })
  })
})

describe("the buttons a card offers", () => {
  it("never offers a \"later\" that lands after the request is gone", () => {
    boot()
    const apr = engine.request(
      { kind: "start", title: "Run the emulator server", preview: {}, payload: { n: 1 }, expiresAt: new Date(T0 + 10 * 60_000).toISOString() },
      { sessionId: "sess_1" },
    )
    // Every configured "later" (a day, three days, a week) lands after a request that dies in ten minutes.
    expect(rep!.optionsFor(waitOf(apr.id).id).map(o => o.id)).toEqual(["drop"])
  })

  it("keeps every \"later\" that still fits in the request's life", () => {
    boot()
    const apr = ask()
    expect(rep!.optionsFor(waitOf(apr.id).id).map(o => o.id)).toEqual(["snooze:tomorrow", "snooze:3d", "snooze:1w", "drop"])
  })
})
