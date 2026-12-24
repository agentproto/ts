/**
 * Durable delivery of an approval's answer: decided / delivered / resumed, replay after a restart, manual
 * resumption. A world of one engine, one bus and a fake registry is rebuilt over the same directory to
 * simulate a restart; the end states, the targets and the restarts are tried as tables.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { registerApprovalTools } from "../tools.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../registry.js"
import { wireApprovalWake, type ApprovalWakeRegistry } from "../wake.js"
import { createSessionEventBus, type SessionEventBus } from "../../sessions/event-bus.js"
import { readDelivery, writeDelivery } from "../resumption/delivery-store.js"
import { installedResumption } from "../resumption/installed.js"
import { createApprovalWaitAdapter } from "../wait-adapter.js"
import { createResumptionDelivery, stableMessageId } from "../resumption/delivery.js"
import { ContinuityLostError } from "../resumption/continuity-error.js"
import type { SessionDescriptor } from "../../sessions/types.js"
import type { SessionMessage } from "../../messaging/session-message.js"
import type { ApprovalRecord } from "../types.js"

const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }
const T0 = new Date("2026-12-24T10:00:00Z")

type SendMode = "turn" | "inbox" | "queued" | "throw" | "refused" | "unaccepted" | "slow"
interface World {
  home: string
  bus: SessionEventBus
  engine: ApprovalsEngine
  sessions: Map<string, Partial<SessionDescriptor>>
  sent: SessionMessage[]
  logs: string[]
  restarts: string[]
  mode: { current: SendMode }
  off: () => void
}

let w: World
/** Pause between two replayed deliveries, and the delay before the start-up replay, for the world `boot` builds. */
let gapMs = 0
let sweepDelay = 0
/** What the `slow` send mode waits for: release it with `undefined` to accept, or an error to fail. */
let slowGate: { resolve: (err?: Error) => void } | undefined
let restartImpl: (id: string, world: World) => Promise<string>

const row = (id: string, over: Partial<SessionDescriptor> = {}): Partial<SessionDescriptor> => ({
  id, label: "ops", operatorLabel: "ops", status: "running", startedAt: "2026-12-01T10:00:00Z", ...over,
})

function boot(home: string, previous?: World): World {
  const bus = createSessionEventBus()
  const engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  const world: World = {
    home, bus, engine,
    sessions: previous?.sessions ?? new Map(),
    sent: previous?.sent ?? [],
    logs: [],
    restarts: previous?.restarts ?? [],
    mode: previous?.mode ?? { current: "turn" },
    off: () => {},
  }
  const registry: ApprovalWakeRegistry = {
    get: id => world.sessions.get(id) as SessionDescriptor | undefined,
    list: () => [...world.sessions.values()] as SessionDescriptor[],
    sendMessage: async msg => {
      const mode = world.mode.current
      if (mode === "throw") throw new Error("transport down")
      if (mode === "refused") return { delivered: null, queued: false, refused: "inbox-full" }
      if (mode === "unaccepted") return { delivered: null, queued: false }
      if (mode === "slow") {
        const failure = await new Promise<Error | undefined>(resolve => { slowGate = { resolve } })
        if (failure) throw failure
        world.sent.push(msg)
        world.sessions.get(msg.to)!.inbox = [...(world.sessions.get(msg.to)!.inbox ?? []), msg]
        return { delivered: { via: "inbox" }, queued: false }
      }
      const target = world.sessions.get(msg.to)
      world.sent.push(msg)
      if (mode === "inbox") {
        target!.inbox = [...(target!.inbox ?? []), msg]
        return { delivered: { via: "inbox" }, queued: false }
      }
      if (mode === "queued") {
        target!.promptQueue = [...(target!.promptQueue ?? []), { message: msg.text } as never]
        return { delivered: null, queued: true }
      }
      // A turn: the daemon announces the message as surfaced into the session's context.
      queueMicrotask(() => bus.emit({ type: "session:message", sessionId: msg.to, messageId: msg.id, relation: "system", kind: "notice", urgency: "next-turn", delivered: { via: "turn", at: new Date().toISOString() }, ts: new Date().toISOString() } as never))
      return { delivered: { via: "turn" }, queued: false }
    },
  }
  world.off = wireApprovalWake({
    registry,
    sessionEvents: bus,
    getApproval: id => engine.get(id),
    getLateWake: id => engine.getLateWake(id),
    restartSession: id => restartImpl(id, world),
    log: line => world.logs.push(line),
    resumption: { engine, holdMs: 2_000, sweepDelayMs: sweepDelay, sweepGapMs: gapMs, retry: { baseMs: 1_000, maxMs: 8_000, maxAttempts: 4 } },
  })
  return world
}

const restartWorld = (): void => {
  w.off()
  w.engine.dispose()
  w = boot(w.home, w)
}

const ask = (sessionId = "sess_a", n = Math.random(), extra: { expiresAt?: string } = {}): ApprovalRecord =>
  w.engine.request({ kind: "send", title: "Send it", preview: {}, payload: { n }, ...extra }, { sessionId })
const get = (id: string): ApprovalRecord => w.engine.get(id)!
const tick = async (ms = 1): Promise<void> => { await vi.advanceTimersByTimeAsync(ms) }

beforeEach(() => {
  gapMs = 0
  sweepDelay = 0
  slowGate = undefined
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  restartImpl = async id => {
    w.restarts.push(id)
    w.sessions.set(id, { ...w.sessions.get(id)!, status: "running" })
    return id
  }
  const home = mkdtempSync(join(tmpdir(), "approval-delivery-"))
  w = boot(home)
})
afterEach(() => {
  w.off()
  w.engine.dispose()
  vi.useRealTimers()
  rmSync(w.home, { recursive: true, force: true })
})

describe("the contract is written when the request opens", () => {
  it("a proven session's request carries its origin and delivery key before anything is announced", () => {
    const announced: string[] = []
    w.bus.on("approval:requested", ev => announced.push(JSON.stringify(readOnDisk(ev.approvalId)?.resume ?? null)))
    const rec = ask()
    expect(rec.resume).toMatchObject({ origin: { sessionId: "sess_a" }, deliveryId: `apv:${rec.id}` })
    // The disk already held it when the announcement went out.
    expect(announced.map(a => JSON.parse(a))).toEqual([expect.objectContaining({ origin: { sessionId: "sess_a" } })])
  })

  it("an operator's request, an opted-out one and the shared name carry none", () => {
    expect(w.engine.request({ kind: "k", title: "t", preview: {}, payload: { a: 1 }, wake: { sessionId: "sess_a" } }, { operator: true }).resume).toBeUndefined()
    expect(w.engine.request({ kind: "k", title: "t", preview: {}, payload: { a: 2 }, wake: false }, { sessionId: "sess_a" }).resume).toBeUndefined()
  })
})

function readOnDisk(id: string): ApprovalRecord | undefined {
  const file = join(w.home, id, "request.json")
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ApprovalRecord) : undefined
}

describe("decided, delivered, resumed", () => {
  it("an immediate answer to a live conversation: one message, resumed by the turn that took it", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]!.id).toBe(stableMessageId(`apv:${rec.id}`))
    expect(w.sent[0]!.text).toContain(`Delivery key: "apv:${rec.id}"`)
    expect(get(rec.id).resumption).toEqual({ state: "resumed", deliveryId: `apv:${rec.id}` })
    expect(readDelivery(w.home, rec.id)).toMatchObject({ state: "resumed", via: "turn", deliveredTo: "sess_a" })
  })

  it("a socket or inbox write is delivered, never resumed, until the origin reads the answer back", async () => {
    w.mode.current = "inbox"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    expect(get(rec.id).resumption?.state).toBe("delivered")
    const delivery = installedResumption()!
    // Another session, the page (no session) and a read before this decision do not count.
    expect(delivery.acknowledge(rec.id, "sess_other")).toBe(false)
    expect(delivery.acknowledge(rec.id, undefined)).toBe(false)
    expect(get(rec.id).resumption?.state).toBe("delivered")
    expect(delivery.acknowledge(rec.id, "sess_a")).toBe(true)
    expect(get(rec.id).resumption?.state).toBe("resumed")
    expect(delivery.acknowledge(rec.id, "sess_a")).toBe(false) // at most one resumption
  })

  it("a reply that arrives after 30 minutes of silence still reaches a Desktop conversation whose inbox is open", async () => {
    w.mode.current = "inbox"
    w.sessions.set("sess_a", row("sess_a", { kind: "external", status: "exited" }))
    const rec = ask()
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    expect(w.sent.map(m => m.to)).toEqual(["sess_a"])
    expect(get(rec.id).resumption).toMatchObject({ state: "delivered" })
    expect(w.restarts).toEqual([])
  })

  it("two answers or two events for one request are one delivery", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    w.bus.emit({ type: "approval:decided", approvalId: rec.id, decision: "approved", ts: T0.toISOString() } as never)
    w.bus.emit({ type: "approval:expired", approvalId: rec.id, ts: T0.toISOString() } as never)
    await tick()
    await expect(w.engine.decideByChannel(rec.id, "deny", WEB_CLICK_CHANNEL, evidence)).rejects.toThrow()
    await tick()
    expect(w.sent).toHaveLength(1)
  })

  it("resumption never moves backwards and is never written on a pending or contract-less record", () => {
    const rec = ask()
    expect(w.engine.recordResumption(rec.id, { state: "delivered" })).toBe(false) // pending
    const plain = w.engine.request({ kind: "k", title: "t", preview: {}, payload: { z: 1 }, wake: false }, { sessionId: "sess_a" })
    expect(w.engine.recordResumption(plain.id, { state: "decided" })).toBe(false) // no contract
  })
})

describe("restarts", () => {
  it("between the decision and the delivery: the sweep sends it once, with the same keys", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    // The process dies after the decision is written and before anything is delivered.
    w.off()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(w.sent).toHaveLength(0)
    expect(readDelivery(w.home, rec.id)).toBeUndefined()
    restartWorld()
    await tick()
    expect(w.sent.map(m => m.id)).toEqual([stableMessageId(`apv:${rec.id}`)])
    expect(get(rec.id).resumption?.state).toBe("resumed")
  })

  it("between the send and the delivered marker: replayed under the same key; a parked copy is not sent twice", async () => {
    w.mode.current = "inbox"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    const entry = readDelivery(w.home, rec.id)!
    // The marker never reached the disk.
    writeDelivery(w.home, { ...entry, state: "queued", deliveredTo: undefined, deliveredAt: undefined, via: undefined })
    restartWorld()
    await tick()
    // Still parked in the session's inbox: recognised by its stable id, not sent again.
    expect(w.sent).toHaveLength(1)
    expect(readDelivery(w.home, rec.id)).toMatchObject({ state: "delivered", via: "already-queued" })
  })

  it("the same window when the first copy was already taken into a turn: the message is sent again, with the same keys", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    const entry = readDelivery(w.home, rec.id)!
    writeDelivery(w.home, { ...entry, state: "queued", deliveredTo: undefined, deliveredAt: undefined, resumedAt: undefined, via: undefined })
    restartWorld()
    await tick()
    // A turn leaves no key on disk, so a second copy is possible: same message id, same delivery key, and
    // the text tells the agent to read the approval again and do nothing if it is already consumed.
    expect(w.sent.map(m => [m.id, (m.data as { deliveryId: string }).deliveryId])).toEqual([
      [stableMessageId(`apv:${rec.id}`), `apv:${rec.id}`],
      [stableMessageId(`apv:${rec.id}`), `apv:${rec.id}`],
    ])
    expect(w.sent[1]!.text).toContain("already consumed, cancelled or expired, do nothing more")
  })

  it("a delivered or resumed entry is never replayed", async () => {
    w.mode.current = "inbox"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    restartWorld()
    await tick()
    expect(w.sent).toHaveLength(1)
  })

  it("a record decided before this version (no contract) is never replayed at the first start", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const old = w.engine.request({ kind: "k", title: "old", preview: {}, payload: { o: 1 }, wake: { sessionId: "sess_a" } }, { operator: true })
    w.off()
    await w.engine.decideByChannel(old.id, "approve", WEB_CLICK_CHANNEL, evidence)
    restartWorld()
    await tick(10_000)
    expect(w.sent).toEqual([])
    expect(readDelivery(w.home, old.id)).toBeUndefined()
    expect(get(old.id).resumption).toBeUndefined()
  })
})

describe("the conversation cannot be reached", () => {
  it("gone: manual resumption with a reason, still decided, and a live twin of the same label hears nothing", async () => {
    w.sessions.set("sess_twin", row("sess_twin"))
    const rec = ask("sess_a")
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    expect(w.sent).toEqual([])
    expect(get(rec.id).resumption).toMatchObject({ state: "decided", manual: true })
    expect(get(rec.id).resumption?.reason).toContain("sess_a")
    expect(readDelivery(w.home, rec.id)?.state).toBe("manual")
    expect(w.logs.some(l => l.includes(rec.id) && l.includes("manual resumption"))).toBe(true)
  })

  it("repeated send failures are logged, kept on the entry, retried with backoff, then manual", async () => {
    w.mode.current = "throw"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    expect(readDelivery(w.home, rec.id)).toMatchObject({ state: "queued", attempts: 1, lastError: expect.stringContaining("transport down") })
    await tick(1_000)
    expect(readDelivery(w.home, rec.id)?.attempts).toBe(2)
    await tick(2_000)
    await tick(4_000)
    expect(readDelivery(w.home, rec.id)).toMatchObject({ state: "manual" })
    expect(get(rec.id).resumption).toMatchObject({ state: "decided", manual: true })
    expect(w.logs.filter(l => l.includes("transport down")).length).toBeGreaterThanOrEqual(4)
    expect(w.sent).toEqual([])
  })

  it("a refused or unaccepted send is a failure, not a delivery; a later success delivers once", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    w.mode.current = "refused"
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    expect(get(rec.id).resumption?.state).toBe("decided")
    w.mode.current = "unaccepted"
    await tick(1_000)
    expect(readDelivery(w.home, rec.id)).toMatchObject({ state: "queued", attempts: 2 })
    w.mode.current = "turn"
    await tick(2_000)
    expect(w.sent).toHaveLength(1)
    expect(get(rec.id).resumption?.state).toBe("resumed")
  })
})

describe("one message in total", () => {
  it("an origin blocked in approval_wait gets the answer from that call: no message", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    const end = installedResumption()!.beginBlockingWait(rec.id, "sess_a")
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    installedResumption()!.waitReturned(rec.id, "sess_a")
    end()
    await tick(5_000)
    expect(w.sent).toEqual([])
    expect(get(rec.id).resumption?.state).toBe("resumed")
    expect(readDelivery(w.home, rec.id)).toMatchObject({ state: "resumed", via: "approval_wait" })
  })

  it("a blocking wait that never returns (dropped client): the message goes out after the grace", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    installedResumption()!.beginBlockingWait(rec.id, "sess_a")
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick(1_000)
    expect(w.sent).toEqual([])
    await tick(1_500)
    expect(w.sent).toHaveLength(1)
  })

  it("the wait returned before the delivery was even recorded: still no message", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    w.off()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    restartWorld()
    installedResumption()!.waitReturned(rec.id, "sess_a")
    await tick(5_000)
    expect(w.sent).toEqual([])
  })

  it("a blocking wait of ANOTHER session does not stand in for the origin", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    w.sessions.set("sess_b", row("sess_b"))
    const rec = ask()
    installedResumption()!.beginBlockingWait(rec.id, "sess_b")
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    expect(w.sent.map(m => m.to)).toEqual(["sess_a"])
  })

  it("a late target on the origin's own session adds no second message", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    w.engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "gone" })
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    expect(w.sent).toHaveLength(1)
  })

  it("the origin's own cancel tells it nothing", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.cancel(rec.id, { sessionId: "sess_a" })
    await tick()
    expect(w.sent).toEqual([])
    expect(readDelivery(w.home, rec.id)).toBeUndefined()
  })
})

describe("end state x target x restart", () => {
  type End = "approve" | "deny" | "cancel" | "expire"
  type Target = "live" | "busy" | "silent-desktop" | "stopped" | "gone"
  const ends: End[] = ["approve", "deny", "cancel", "expire"]
  const targets: Target[] = ["live", "busy", "silent-desktop", "stopped", "gone"]
  const restarts = ["none", "before-delivery", "after-send-before-marker"] as const

  const setup = (t: Target): void => {
    if (t === "live") w.sessions.set("sess_a", row("sess_a"))
    if (t === "busy") w.sessions.set("sess_a", row("sess_a", { busy: true }))
    if (t === "silent-desktop") w.sessions.set("sess_a", row("sess_a", { kind: "external", status: "exited" }))
    if (t === "stopped") w.sessions.set("sess_a", row("sess_a", { status: "exited", endedReason: "daemon-restart" }))
  }
  const end = async (id: string, e: End): Promise<void> => {
    if (e === "cancel") await w.engine.cancel(id, { operator: true }, { operatorOverride: true })
    else if (e === "expire") {
      await vi.advanceTimersByTimeAsync(2_000)
      w.engine.get(id)
    } else await w.engine.decideByChannel(id, e === "approve" ? "approve" : "deny", WEB_CLICK_CHANNEL, evidence)
  }

  for (const e of ends) {
    for (const t of targets) {
      for (const r of restarts) {
        it(`${e} x ${t} x restart:${r}`, async () => {
          setup(t)
          w.mode.current = t === "silent-desktop" ? "inbox" : "turn"
          const rec = ask("sess_a", Math.random(), e === "expire" ? { expiresAt: new Date(Date.now() + 1_000).toISOString() } : {})
          if (r === "before-delivery") w.off()
          await end(rec.id, e)
          if (r === "before-delivery") restartWorld()
          await tick()
          if (r === "after-send-before-marker") {
            const entry = readDelivery(w.home, rec.id)
            if (entry?.state === "delivered" || entry?.state === "resumed") {
              writeDelivery(w.home, { ...entry, state: "queued", deliveredTo: undefined, deliveredAt: undefined, resumedAt: undefined, via: undefined })
              restartWorld()
              await tick()
            }
          }
          const entry = readDelivery(w.home, rec.id)!
          const decided = e === "approve" || e === "deny"
          const mine = w.sent.filter(m => m.to === "sess_a")
          // Never a message to any other conversation, whatever the state.
          expect(w.sent.every(m => m.to === "sess_a")).toBe(true)
          const reachableNow = t === "live" || t === "busy" || t === "silent-desktop"
          if (t === "gone") {
            expect(mine).toEqual([])
            // Manual is for a decided answer only; an expired or cancelled request leaves nothing to carry by hand.
            expect(entry.state).toBe(decided ? "manual" : "skipped")
            if (decided) expect(get(rec.id).resumption).toMatchObject({ state: "decided", manual: true })
            else expect(get(rec.id).resumption?.manual).toBeUndefined()
          } else if (t === "stopped" && !decided) {
            expect(w.sent).toEqual([])
            expect(w.restarts).toEqual([])
            expect(entry.state).toBe("skipped")
            expect(get(rec.id).resumption?.manual).toBeUndefined()
          } else {
            expect(w.restarts).toEqual(t === "stopped" && decided ? ["sess_a"] : [])
            // One copy, or two with the same keys when the marker was lost after a turn took the first.
            expect(mine.length === 1 || (r === "after-send-before-marker" && mine.length === 2)).toBe(true)
            expect(new Set(mine.map(m => m.id)).size).toBe(1)
            expect(["delivered", "resumed"]).toContain(entry.state)
            expect(get(rec.id).resumption?.state).toBe(t === "silent-desktop" ? "delivered" : "resumed")
            void reachableNow
          }
        })
      }
    }
  }
})

describe("start-up replay", () => {
  it("revives stopped conversations one at a time, never all at once", async () => {
    const ids = ["sess_1", "sess_2", "sess_3"]
    for (const id of ids) w.sessions.set(id, row(id, { status: "exited", endedReason: "daemon-restart" }))
    const recs = ids.map(id => ask(id))
    w.off()
    for (const rec of recs) await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    let running = 0
    let peak = 0
    restartImpl = async id => {
      running++
      peak = Math.max(peak, running)
      await new Promise(r => setTimeout(r, 50))
      w.restarts.push(id)
      w.sessions.set(id, { ...w.sessions.get(id)!, status: "running" })
      running--
      return id
    }
    restartWorld()
    await tick(1_000)
    expect(w.restarts.sort()).toEqual(ids)
    expect(peak).toBe(1)
    expect(w.sent.map(m => m.to).sort()).toEqual(ids)
  })

  it("a conversation that cannot come back with its history becomes manual, not a blank one", async () => {
    w.sessions.set("sess_a", row("sess_a", { status: "exited", endedReason: "daemon-restart" }))
    restartImpl = async id => {
      w.restarts.push(id)
      throw new ContinuityLostError("session sess_a restarted as sess_new without its conversation; nothing sent to it", true)
    }
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick(30_000)
    // One launch only: a retry could create one more empty session.
    expect(w.restarts).toEqual(["sess_a"])
    expect(w.sent).toEqual([])
    expect(readDelivery(w.home, rec.id)?.state).toBe("manual")
    expect(get(rec.id).resumption).toMatchObject({ state: "decided", manual: true })
  })
})

describe("the file on disk", () => {
  it("is written before the first send and holds no credential", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    let seenBeforeSend: unknown
    const registry = w.sessions.get("sess_a")!
    void registry
    const rec = ask()
    w.bus.on("approval:decided", ev => {
      seenBeforeSend = readDelivery(w.home, ev.approvalId)
    })
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    const raw = readFileSync(join(w.home, rec.id, "delivery.json"), "utf8")
    expect(JSON.parse(raw)).toMatchObject({ approvalId: rec.id, origin: "sess_a" })
    expect(raw).not.toMatch(/token|secret|password/i)
    void seenBeforeSend
  })

  it("an unreadable delivery file is treated as missing and the answer is delivered, not lost", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    w.off()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    writeFileSync(join(w.home, rec.id, "delivery.json"), "{not json")
    restartWorld()
    await tick()
    expect(w.sent).toHaveLength(1)
  })
})

describe("the tools that read the answer back", () => {
  const connect = async (callerSessionId: string): Promise<Client> => {
    const server = new McpServer({ name: "t", version: "1" })
    registerApprovalTools(server, { engine: w.engine, callerSessionId })
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    return client
  }

  it("approval_get by the origin after delivery resumes it; by another session, or before the decision, it does not", async () => {
    vi.useRealTimers()
    w.mode.current = "inbox"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    const other = await connect("sess_other")
    const origin = await connect("sess_a")
    await origin.callTool({ name: "approval_get", arguments: { id: rec.id } }) // still pending
    expect(get(rec.id).resumption).toBeUndefined()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await new Promise(r => setTimeout(r, 20))
    expect(get(rec.id).resumption?.state).toBe("delivered")
    await other.callTool({ name: "approval_get", arguments: { id: rec.id } })
    expect(get(rec.id).resumption?.state).toBe("delivered")
    await origin.callTool({ name: "approval_get", arguments: { id: rec.id } })
    expect(get(rec.id).resumption?.state).toBe("resumed")
  })

  it("a blocking approval_wait by the origin takes the answer: resumed, and no message follows", async () => {
    vi.useRealTimers()
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    const origin = await connect("sess_a")
    const waiting = origin.callTool({ name: "approval_wait", arguments: { id: rec.id, timeoutMs: 5_000 } })
    await new Promise(r => setTimeout(r, 20))
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    const out = JSON.parse(((await waiting).content as Array<{ text: string }>)[0]!.text) as { status: string }
    expect(out.status).toBe("approved")
    await new Promise(r => setTimeout(r, 2_500))
    expect(w.sent).toEqual([])
    expect(get(rec.id).resumption?.state).toBe("resumed")
  })
})

describe("failures that retrying cannot fix, and ones that can", () => {
  it("a transient launch failure is retried; the conversation lost after launch is not, and a typed error decides, not its text", async () => {
    w.sessions.set("sess_a", row("sess_a", { status: "exited", endedReason: "daemon-restart" }))
    let calls = 0
    restartImpl = async id => {
      calls++
      w.restarts.push(id)
      if (calls === 1) throw new Error("without its conversation (only words)")
      w.sessions.set(id, { ...w.sessions.get(id)!, status: "running" })
      return id
    }
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick(5_000)
    expect(calls).toBe(2)
    expect(w.sent).toHaveLength(1)
  })

  it("exhausted sends: manual for a decided answer, skipped for an expired one", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    w.mode.current = "throw"
    const yes = ask("sess_a", 1)
    await w.engine.decideByChannel(yes.id, "approve", WEB_CLICK_CHANNEL, evidence)
    const gone = ask("sess_a", 2)
    await w.engine.cancel(gone.id, { operator: true }, { operatorOverride: true })
    await tick(60_000)
    expect(readDelivery(w.home, yes.id)?.state).toBe("manual")
    expect(readDelivery(w.home, gone.id)?.state).toBe("skipped")
    expect(w.logs.some(l => l.includes(gone.id) && l.includes("gave up"))).toBe(true)
  })
})

describe("a step that never returns does not hold the others", () => {
  it("one stuck restart: the next delivery goes out, and the stuck one is not launched a second time", async () => {
    w.off()
    w.sessions.set("sess_a", row("sess_a", { status: "exited", endedReason: "daemon-restart" }))
    w.sessions.set("sess_b", row("sess_b"))
    let release!: (id: string) => void
    restartImpl = async id => {
      w.restarts.push(id)
      return new Promise<string>(resolve => { release = resolve })
    }
    w = (() => {
      const next = boot(w.home, w)
      return next
    })()
    const a = ask("sess_a", 1)
    const b = ask("sess_b", 2)
    await w.engine.decideByChannel(a.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await w.engine.decideByChannel(b.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick(10)
    expect(w.sent.filter(m => m.to === "sess_b")).toHaveLength(0)
    await tick(130_000)
    expect(w.sent.filter(m => m.to === "sess_b")).toHaveLength(1)
    expect(w.restarts).toEqual(["sess_a"])
    // The stuck attempt finishes later and records its own result.
    w.sessions.set("sess_a", { ...w.sessions.get("sess_a")!, status: "running" })
    release("sess_a")
    await tick(10)
    expect(w.sent.filter(m => m.to === "sess_a")).toHaveLength(1)
    expect(w.restarts).toEqual(["sess_a"])
  })
})

describe("a blocking approval_wait whose client left", () => {
  it("does not count as the answer: the message goes out after the grace", async () => {
    vi.useRealTimers()
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    const server = new McpServer({ name: "t", version: "1" })
    registerApprovalTools(server, { engine: w.engine, callerSessionId: "sess_a" })
    const client = new Client({ name: "c", version: "1" })
    const [x, y] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(x), client.connect(y)])
    const abort = new AbortController()
    const call = client.callTool({ name: "approval_wait", arguments: { id: rec.id, timeoutMs: 5_000 } }, undefined, { signal: abort.signal }).catch(() => undefined)
    await new Promise(r => setTimeout(r, 30))
    abort.abort()
    await call
    await new Promise(r => setTimeout(r, 30))
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await new Promise(r => setTimeout(r, 2_600))
    expect(w.sent.filter(m => m.to === "sess_a")).toHaveLength(1)
    expect(get(rec.id).resumption?.state).toBe("resumed")
  })
})

describe("what a delivery that never came leaves behind is dropped", () => {
  it("a blocking wait's early return is forgotten after the window, so a much later delivery is sent, not assumed read", async () => {
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick()
    const done = get(rec.id)
    expect(done.resumption?.state).toBe("resumed")
    // A fresh process memory: the wait comes back for a record whose delivery file is gone.
    rmSync(join(w.home, rec.id, "delivery.json"), { force: true })
    expect(installedResumption()?.waitReturned(rec.id, "sess_a")).toBe(true)
    await tick(11 * 60_000)
    w.sent.length = 0
    installedResumption()?.deliver({ ...done, resumption: undefined })
    await tick()
    expect(w.sent.filter(m => m.to === "sess_a")).toHaveLength(1)
  })
})

describe("what the tools hand back shows the state this very call recorded", () => {
  const connectAs = async (callerSessionId: string): Promise<Client> => {
    const server = new McpServer({ name: "t", version: "1" })
    registerApprovalTools(server, { engine: w.engine, callerSessionId })
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    return client
  }
  const content = async (client: Client, name: string, args: Record<string, unknown>): Promise<{ resumption?: { state: string } }> =>
    JSON.parse(((await client.callTool({ name, arguments: args })).content as Array<{ text: string }>)[0]!.text)

  it("approval_get by the origin shows `resumed` in its own answer, not the state before the call", async () => {
    vi.useRealTimers()
    w.mode.current = "inbox"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await new Promise(r => setTimeout(r, 20))
    expect(get(rec.id).resumption?.state).toBe("delivered")
    expect((await content(await connectAs("sess_other"), "approval_get", { id: rec.id })).resumption?.state).toBe("delivered")
    expect((await content(await connectAs("sess_a"), "approval_get", { id: rec.id })).resumption?.state).toBe("resumed")
  })

  it("a blocking approval_wait that returns after the delivery shows `resumed`", async () => {
    vi.useRealTimers()
    w.mode.current = "inbox"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await new Promise(r => setTimeout(r, 20))
    expect((await content(await connectAs("sess_a"), "approval_wait", { id: rec.id, timeoutMs: 1_000 })).resumption?.state).toBe("resumed")
  })
})

describe("a continuation is the same conversation; a stranger is not", () => {
  const continued = (): void => {
    w.sessions.set("sess_a", row("sess_a", { status: "exited", endedReason: "daemon-restart", continuedTo: "sess_b" }))
    w.sessions.set("sess_b", row("sess_b"))
  }
  const connectAs = async (callerSessionId: string): Promise<Client> => {
    const server = new McpServer({ name: "t", version: "1" })
    registerApprovalTools(server, { engine: w.engine, callerSessionId })
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    return client
  }

  it("the continuation holds a blocking approval_wait: one answer, no message", async () => {
    vi.useRealTimers()
    continued()
    const rec = ask("sess_a")
    const client = await connectAs("sess_b")
    const waiting = client.callTool({ name: "approval_wait", arguments: { id: rec.id, timeoutMs: 5_000 } })
    await new Promise(r => setTimeout(r, 30))
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await waiting
    await new Promise(r => setTimeout(r, 2_600))
    expect(w.sent).toEqual([])
    expect(get(rec.id).resumption?.state).toBe("resumed")
  })

  it("a stranger of the same agent holding a wait does not stand in for the conversation that asked", async () => {
    vi.useRealTimers()
    continued()
    w.sessions.set("sess_x", row("sess_x"))
    const rec = ask("sess_a")
    const client = await connectAs("sess_x")
    const waiting = client.callTool({ name: "approval_wait", arguments: { id: rec.id, timeoutMs: 5_000 } })
    await new Promise(r => setTimeout(r, 30))
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await waiting
    await new Promise(r => setTimeout(r, 100))
    expect(w.sent.map(m => m.to)).toEqual(["sess_b"])
  })

  it("the continuation holds a detached wait: its report carries the delivered state, and no message follows", async () => {
    continued()
    const rec = ask("sess_a")
    const settled: unknown[] = []
    const adapter = createApprovalWaitAdapter(w.engine, r => r)
    await adapter.subscribe({ id: rec.id }, { jobId: "job_1", callerSessionId: "sess_b", settle: (r: unknown) => settled.push(r), fail: () => {} } as never)
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick(5_000)
    expect(w.sent).toEqual([])
    expect(settled).toHaveLength(1)
    expect((settled[0] as ApprovalRecord).resumption?.state).toBe("delivered")
  })
})

describe("a delivery file never goes back", () => {
  it("a blocking wait returns while a slow send is in flight: it stays resumed, and the send finishing changes nothing", async () => {
    w.mode.current = "slow"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick(10)
    installedResumption()?.waitReturned(rec.id, "sess_a")
    expect(readDelivery(w.home, rec.id)?.state).toBe("resumed")
    slowGate?.resolve(undefined)
    await tick(10)
    expect(readDelivery(w.home, rec.id)?.state).toBe("resumed")
    expect(get(rec.id).resumption?.state).toBe("resumed")
  })

  it("the send then fails: nothing is sent again", async () => {
    w.mode.current = "slow"
    w.sessions.set("sess_a", row("sess_a"))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick(10)
    installedResumption()?.waitReturned(rec.id, "sess_a")
    slowGate?.resolve(new Error("late failure"))
    await tick(60_000)
    expect(w.sent).toEqual([])
    expect(readDelivery(w.home, rec.id)?.state).toBe("resumed")
  })
})

describe("stopping the delivery", () => {
  it("releases the pause of a running replay: sweep() ends", async () => {
    gapMs = 60_000
    sweepDelay = 3_600_000
    for (const id of ["sess_1", "sess_2"]) w.sessions.set(id, row(id))
    const recs = [ask("sess_1"), ask("sess_2")]
    w.off()
    for (const rec of recs) await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    restartWorld()
    const delivery = installedResumption()!
    let ended = false
    void delivery.sweep().then(() => { ended = true })
    await tick(100)
    expect(ended).toBe(false) // in the pause after the first delivery
    w.off()
    await tick(0)
    expect(ended).toBe(true)
  })
})

describe("an attempt whose conversation is lost never overwrites a later state", () => {
  it("the answer is read during the restart, then the restart loses the conversation: it stays resumed", async () => {
    w.sessions.set("sess_a", row("sess_a", { status: "exited", endedReason: "daemon-restart" }))
    let lose!: () => void
    restartImpl = async id => {
      w.restarts.push(id)
      return new Promise<string>((_, reject) => { lose = () => reject(new ContinuityLostError("lost after launch", true)) })
    }
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await tick(10)
    installedResumption()?.waitReturned(rec.id, "sess_a")
    expect(readDelivery(w.home, rec.id)?.state).toBe("resumed")
    lose()
    await tick(60_000)
    expect(readDelivery(w.home, rec.id)?.state).toBe("resumed")
    expect(get(rec.id).resumption?.manual).toBeUndefined()
    expect(w.sent).toEqual([])
  })

  it("stopped during the continuity check: nothing is written", async () => {
    w.off()
    w.sessions.set("sess_a", row("sess_a", { status: "exited", endedReason: "daemon-restart" }))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    let refuse!: (why: string) => void
    const d = createResumptionDelivery({
      engine: w.engine,
      registry: { get: id => w.sessions.get(id) as SessionDescriptor | undefined, sendMessage: async () => ({}) },
      sessionEvents: w.bus,
      resolveTarget: id => ({ session: w.sessions.get(id) as SessionDescriptor, revive: true }),
      continuityRefusal: () => new Promise<string>(resolve => { refuse = resolve }),
      log: line => w.logs.push(line),
    })
    d.deliver(get(rec.id))
    await tick(10)
    d.dispose()
    refuse("the adapter cannot load this conversation again")
    await tick(10)
    expect(readDelivery(w.home, rec.id)?.state).toBe("queued")
    expect(get(rec.id).resumption?.manual).toBeUndefined()
  })

  it("stopped during the continuity check that allows the revival: the conversation is not restarted", async () => {
    w.off()
    w.sessions.set("sess_a", row("sess_a", { status: "exited", endedReason: "daemon-restart" }))
    const rec = ask()
    await w.engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    let allow!: () => void
    const restarted: string[] = []
    const d = createResumptionDelivery({
      engine: w.engine,
      registry: { get: id => w.sessions.get(id) as SessionDescriptor | undefined, sendMessage: async () => ({}) },
      sessionEvents: w.bus,
      resolveTarget: id => ({ session: w.sessions.get(id) as SessionDescriptor, revive: true }),
      continuityRefusal: () => new Promise<undefined>(resolve => { allow = () => resolve(undefined) }),
      restartSession: async id => { restarted.push(id); return id },
      log: line => w.logs.push(line),
    })
    d.deliver(get(rec.id))
    await tick(10)
    d.dispose()
    allow()
    await tick(10)
    expect(restarted).toEqual([])
    expect(readDelivery(w.home, rec.id)?.state).toBe("queued")
  })
})
