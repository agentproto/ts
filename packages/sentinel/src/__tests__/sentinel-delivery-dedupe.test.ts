/**
 * One event reaches one target session once, however many sentinels watch
 * its subject for that session (an auto-linked PR watch plus an explicit
 * `sentinel_watch`, a batched and an unbatched watch, ...).
 */

import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createDeliveryDedupe } from "../sentinel-delivery-dedupe.js"
import { createSentinelStore, type Sentinel, type SentinelStore } from "../sentinel-store.js"
import { createSentinelRuntime, type SentinelRuntimeRegistry } from "../sentinel-runtime.js"
import { createFakeSentinelProvider, makeFakeEvent, type FakeSentinelProvider } from "../sentinel-providers/fake.js"
import { singleMatch } from "../sentinel-providers/types.js"
import type { SendMessageResult, SessionMessage } from "../local-types.js"

const okResult = (): SendMessageResult => ({
  messageId: "msg_test",
  delivered: { via: "turn" },
  queued: false,
  urgencyApplied: "next-turn",
})

const SUBJECT = "fake:pr-7"

interface Harness {
  store: SentinelStore
  provider: FakeSentinelProvider
  sent: SessionMessage[]
  runtime: ReturnType<typeof createSentinelRuntime>
  ledger: () => Array<Record<string, unknown>>
  /** Make the next `n` sends throw a plain (non session-gone) error. */
  failNext: (n: number) => void
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-dedupe-"))
  dirs.push(dir)
  const ledgerPath = join(dir, "delivery-ledger.jsonl")
  const store = createSentinelStore({ persist: false })
  const provider = createFakeSentinelProvider()
  const sent: SessionMessage[] = []
  let failures = 0
  const registry: SentinelRuntimeRegistry = {
    async sendMessage(msg) {
      if (failures > 0) {
        failures--
        throw new Error("transient send failure")
      }
      sent.push(msg)
      return okResult()
    },
  }
  const runtime = createSentinelRuntime({
    store,
    registry,
    resolveProvider: async slug => (slug === "fake" ? provider : null),
    isSessionAlive: () => true,
    restartSession: async id => id,
    ledgerPath,
    parkedPath: join(dir, "parked.jsonl"),
    outboxPersist: false,
    log: () => undefined,
  })
  const ledger = (): Array<Record<string, unknown>> => {
    try {
      return readFileSync(ledgerPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map(line => JSON.parse(line) as Record<string, unknown>)
    } catch {
      return []
    }
  }
  return { store, provider, sent, runtime, ledger, failNext: n => (failures = n) }
}

function watch(store: SentinelStore, sessionId: string, opts: { batchMs?: number; label?: string } = {}): Sentinel {
  return store.create({
    provider: "fake",
    handle: { provider: "fake", remoteId: SUBJECT, cursor: "0" },
    spec: {
      match: singleMatch(SUBJECT, ["fake.*"]),
      until: { kind: "never" },
      target: {
        kind: "session",
        sessionId,
        urgency: "next-turn",
        ...(opts.batchMs !== undefined ? { batchMs: opts.batchMs } : {}),
      },
      ...(opts.label ? { label: opts.label } : {}),
    },
  })
}

const event = (id: string) => makeFakeEvent({ id, type: "fake.review.submitted", subject: SUBJECT })

describe("createDeliveryDedupe", () => {
  it("lets the first owner deliver, refuses another owner, and lets the owner retry", () => {
    const dedupe = createDeliveryDedupe()
    expect(dedupe.claim("sess_a", "evt_1", "sen_1")).toBe(true)
    expect(dedupe.claim("sess_a", "evt_1", "sen_2")).toBe(false)
    expect(dedupe.claim("sess_a", "evt_1", "sen_1")).toBe(true)
    // Same event, another session: not a duplicate.
    expect(dedupe.claim("sess_b", "evt_1", "sen_2")).toBe(true)
  })

  it("release frees the claim for anyone, but only the owner can release it", () => {
    const dedupe = createDeliveryDedupe()
    dedupe.claim("sess_a", "evt_1", "sen_1")
    dedupe.release("sess_a", "evt_1", "sen_2")
    expect(dedupe.claim("sess_a", "evt_1", "sen_2")).toBe(false)
    dedupe.release("sess_a", "evt_1", "sen_1")
    expect(dedupe.claim("sess_a", "evt_1", "sen_2")).toBe(true)
  })

  it("forgets claims after the TTL and never holds more than maxEntries", () => {
    let now = 0
    const dedupe = createDeliveryDedupe({ ttlMs: 1000, maxEntries: 3, nowMs: () => now })
    dedupe.claim("sess_a", "evt_1", "sen_1")
    now = 1500
    expect(dedupe.claim("sess_a", "evt_1", "sen_2")).toBe(true)
    for (let i = 2; i <= 10; i++) dedupe.claim("sess_a", `evt_${i}`, "sen_1")
    expect(dedupe.size).toBeLessThanOrEqual(3)
  })
})

describe("sentinel runtime: one copy per (session, event)", () => {
  it("two sentinels on the same subject for the same session deliver the event once", async () => {
    const h = setup()
    const auto = watch(h.store, "sess_supervisor", { label: "auto:pr#7" })
    const explicit = watch(h.store, "sess_supervisor")
    h.provider.emit(event("evt_review_1"))

    await h.runtime.pollOnce()

    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.to).toBe("sess_supervisor")
    // Both sentinels still consumed the event (seen, counted), so neither
    // re-delivers it on a later tick.
    expect(h.store.isSeen(auto.id, "evt_review_1")).toBe(true)
    expect(h.store.isSeen(explicit.id, "evt_review_1")).toBe(true)
    await h.runtime.pollOnce()
    expect(h.sent).toHaveLength(1)
    expect(h.ledger().map(l => l.outcome).sort()).toEqual(["delivered", "duplicate"])
  })

  it("the same event still reaches two different sessions", async () => {
    const h = setup()
    watch(h.store, "sess_child")
    watch(h.store, "sess_supervisor")
    h.provider.emit(event("evt_review_1"))

    await h.runtime.pollOnce()

    expect(h.sent.map(m => m.to).sort()).toEqual(["sess_child", "sess_supervisor"])
  })

  it("a failed send does not swallow the event: the other sentinel delivers it, exactly once", async () => {
    const h = setup()
    watch(h.store, "sess_supervisor")
    watch(h.store, "sess_supervisor")
    h.provider.emit(event("evt_review_1"))
    h.failNext(1)

    await h.runtime.pollOnce()
    await h.runtime.pollOnce()

    expect(h.sent).toHaveLength(1)
  })

  it("a batched and an unbatched sentinel for the same session deliver one copy", async () => {
    const h = setup()
    watch(h.store, "sess_supervisor")
    watch(h.store, "sess_supervisor", { batchMs: 60_000 })
    h.provider.emit(event("evt_review_1"))

    await h.runtime.pollOnce()
    await h.runtime.flushBatches()
    await h.runtime.pollOnce()
    await h.runtime.flushBatches()

    expect(h.sent).toHaveLength(1)
  })

  it("pushed copies of one event racing on two sentinels deliver once", async () => {
    const h = setup()
    const a = watch(h.store, "sess_supervisor")
    const b = watch(h.store, "sess_supervisor")
    const e = event("evt_review_1")

    await Promise.all([h.runtime.deliverPushed(a.id, [e]), h.runtime.deliverPushed(b.id, [e])])

    expect(h.sent).toHaveLength(1)
  })
})

describe("sentinel runtime: replayed (feed catch-up) events", () => {
  // The feed fallback poller hands one repo snapshot to every watcher of the
  // feed, each copy marked `replayed`. Two watches of the same PR for the
  // same session (auto-link + explicit) used to send it twice: the replay
  // group went straight to the send without claiming the (session, event).
  it("two sentinels for the same session deliver a replayed event once", async () => {
    const h = setup()
    const auto = watch(h.store, "sess_supervisor", { label: "auto:pr#7" })
    const explicit = watch(h.store, "sess_supervisor")
    const e = { ...event("evt_ci_1"), replayed: true }

    await h.runtime.deliverPushed(auto.id, [e])
    await h.runtime.deliverPushed(explicit.id, [e])

    expect(h.sent).toHaveLength(1)
    expect(h.store.isSeen(auto.id, "evt_ci_1")).toBe(true)
    expect(h.store.isSeen(explicit.id, "evt_ci_1")).toBe(true)
    expect(h.ledger().map(l => l.outcome).sort()).toEqual(["delivered", "duplicate"])
  })

  it("a replayed copy is a duplicate of the same event already delivered live", async () => {
    const h = setup()
    const live = watch(h.store, "sess_supervisor")
    const fed = watch(h.store, "sess_supervisor")
    const e = event("evt_ci_1")

    await h.runtime.deliverPushed(live.id, [e])
    await h.runtime.deliverPushed(fed.id, [{ ...e, replayed: true }])

    expect(h.sent).toHaveLength(1)
  })

  it("a failed replay send releases the claim so the other sentinel can deliver it", async () => {
    const h = setup()
    const a = watch(h.store, "sess_supervisor")
    const b = watch(h.store, "sess_supervisor")
    const e = { ...event("evt_ci_1"), replayed: true }
    h.failNext(1)

    await h.runtime.deliverPushed(a.id, [e])
    await h.runtime.deliverPushed(b.id, [e])

    expect(h.sent).toHaveLength(1)
  })
})
