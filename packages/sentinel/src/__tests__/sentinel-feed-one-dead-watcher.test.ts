/**
 * One failing watcher must not hold the shared snapshot cursor of a
 * repository (AIP-60 feeds). Two watchers of the same repo, one aimed at a
 * session the registry does not know (typed `SessionUnknownError`), one
 * healthy: the cursor advances, the healthy watcher gets every event once,
 * the dead watcher's events are parked and delivered when its session id
 * comes back, a transient failure is retried by the journal then delivered
 * once, and the failure shows in `lastError` until it is delivered.
 */

import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { createSentinelStore } from "../sentinel-store.js"
import { createFeedRegistry } from "../sentinel-feeds.js"
import { createSentinelRuntime, type SentinelRuntimeRegistry } from "../sentinel-runtime.js"
import { createFakeSentinelProvider, makeFakeEvent } from "../sentinel-providers/fake.js"
import { singleMatch, type SentinelEvent, type SentinelProviderHandle } from "../sentinel-providers/types.js"
import type { SendMessageResult, SessionMessage } from "../local-types.js"
import { SessionUnknownError } from "./test-support.js"

const FEED = "github:o/r"
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const ok: SendMessageResult = { messageId: "m", delivered: { via: "turn" }, queued: false, urgencyApplied: "next-turn" }
const evt = (id: string): SentinelEvent => makeFakeEvent({ id, type: "fake.w.updated", subject: "fake:w", time: "2026-01-01T10:00:00.000Z" })

function setup(o: { journalBroken?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "feed-one-dead-"))
  dirs.push(dir)
  // A journal whose directory is a plain file: every append fails.
  if (o.journalBroken) writeFileSync(join(dir, "blocker"), "")
  const parkedPath = o.journalBroken ? join(dir, "blocker", "parked.jsonl") : join(dir, "parked.jsonl")
  const store = createSentinelStore({ persist: false })
  const feeds = createFeedRegistry({ persist: false })
  const base = createFakeSentinelProvider()
  // A poll-only provider scoped to one repository feed.
  const provider: SentinelProviderHandle = { ...base, feedKey: () => FEED }
  const watch = (sessionId: string) =>
    store.create({
      provider: "fake",
      handle: { provider: "fake", remoteId: "fake:w", cursor: "0" },
      spec: { match: singleMatch("fake:w"), until: { kind: "never" }, target: { kind: "session", sessionId, urgency: "next-turn" } },
    })
  const gone = watch("sess_gone")
  const healthy = watch("sess_ok")

  const known = new Set<string>(["sess_ok"])
  /** Session ids whose next sends throw a plain (transient) error. */
  const flaky = new Map<string, number>()
  /** Transient failure for a given message (by event id), until cleared. */
  const ctl: { failIf?: (eventId: string, to: string) => boolean } = {}
  const sent: SessionMessage[] = []
  const registry: SentinelRuntimeRegistry = {
    async sendMessage(msg) {
      const eventId = (msg.data as { id?: string } | undefined)?.id ?? ""
      if (ctl.failIf?.(eventId, msg.to)) throw new Error("transient: socket hang up")
      const left = flaky.get(msg.to) ?? 0
      if (left > 0) {
        flaky.set(msg.to, left - 1)
        throw new Error("transient: socket hang up")
      }
      if (!known.has(msg.to)) throw new SessionUnknownError(msg.to, "sendMessage")
      sent.push(msg)
      return ok
    },
  }

  // The repository snapshot: every event after the cursor, cursor = stream length.
  const stream: SentinelEvent[] = []
  const snapshots: Array<string | undefined> = []
  const runtime = createSentinelRuntime({
    store,
    feeds,
    registry,
    resolveProvider: async slug => (slug === "fake" ? provider : null),
    isSessionAlive: id => known.has(id) || flaky.has(id),
    restartSession: async () => {
      throw new Error("cannot resume")
    },
    // The prod wiring reads history too: a row can exist for an id the
    // registry no longer holds, so the "no longer exists" guard cannot fire.
    sessionInfo: () => ({}),
    feedPoller: {
      minIntervalMs: 0,
      snapshotAdapter: () => ({
        snapshotPoll: async (_key, cursor) => {
          snapshots.push(cursor)
          return { events: stream.slice(Number(cursor ?? 0)), cursor: String(stream.length) }
        },
      }),
    },
    parkedPath,
    ledgerPath: join(dir, "ledger.jsonl"),
    log: () => {},
  })
  const idsTo = (to: string): string[] => sent.filter(m => m.to === to).map(m => (m.data as { id: string }).id)
  const parked = (): Array<{ sentinelId: string; event: { id: string } }> =>
    existsSync(parkedPath)
      ? readFileSync(parkedPath, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { sentinelId: string; event: { id: string } })
      : []
  return { store, feeds, gone, healthy, known, flaky, ctl, sent, stream, snapshots, runtime, idsTo, parked }
}

describe("a watcher that cannot be delivered to does not hold the repository's cursor", () => {
  it("serves the healthy watcher once per event, advances the cursor, parks the dead one", async () => {
    const t = setup()
    t.stream.push(evt("e0"))
    await t.runtime.pollOnce()
    expect(t.feeds.get(FEED)?.pollCursor).toBe("1")

    // A pull request opened after the first failure, then its review and merge.
    t.stream.push(evt("e1"), evt("e2"), evt("e3"))
    await t.runtime.pollOnce()
    await t.runtime.pollOnce()

    expect(t.idsTo("sess_ok")).toEqual(["e0", "e1", "e2", "e3"])
    expect(t.feeds.get(FEED)?.pollCursor).toBe("4")
    // Every snapshot after the first one started from where the last ended.
    expect(t.snapshots.slice(0, 2)).toEqual([undefined, "1"])
    expect(t.parked().filter(p => p.sentinelId === t.gone.id).map(p => p.event.id)).toEqual(["e0", "e1", "e2", "e3"])
    expect(t.store.get(t.gone.id)?.status).toBe("orphaned")
    expect(t.store.get(t.healthy.id)?.status).toBe("active")
  })

  it("shows a dead-target park in lastError, cleared once the events are delivered", async () => {
    const t = setup()
    t.stream.push(evt("e0"), evt("e1"))
    await t.runtime.pollOnce()
    expect(t.store.get(t.gone.id)?.lastError).toMatch(/^feed delivery failed: 2 event\(s\) parked for replay/)
    expect(t.store.get(t.healthy.id)?.lastError).toBeUndefined()

    t.known.add("sess_gone")
    await t.runtime.replayParked("sess_gone")
    expect(t.idsTo("sess_gone")).toEqual(["e0", "e1"])
    expect(t.store.get(t.gone.id)?.lastError).toBeUndefined()
  })

  it("keeps lastError while the journal still holds an event for the watch", async () => {
    const t = setup()
    t.known.add("sess_gone")
    t.ctl.failIf = (_id, to) => to === "sess_gone"
    t.stream.push(evt("e0"), evt("e1"))
    await t.runtime.pollOnce()
    expect(t.parked()).toHaveLength(2)

    // The replay lands e0 then fails on e1: one event is still parked.
    t.ctl.failIf = (id, to) => to === "sess_gone" && id === "e1"
    await t.runtime.pollOnce()
    expect(t.idsTo("sess_gone")).toEqual(["e0"])
    expect(t.parked().map(p => p.event.id)).toEqual(["e1"])
    expect(t.store.get(t.gone.id)?.lastError).toMatch(/^feed delivery failed:/)

    delete t.ctl.failIf
    await t.runtime.pollOnce()
    expect(t.idsTo("sess_gone")).toEqual(["e0", "e1"])
    expect(t.store.get(t.gone.id)?.lastError).toBeUndefined()
  })

  it("does not book a dead-target event as parked when the journal append fails: it stays unseen, the hold applies", async () => {
    const t = setup({ journalBroken: true })
    t.stream.push(evt("e0"))

    await t.runtime.pollOnce()
    // sess_gone is unknown: the in-place dead-session park cannot be written.
    expect(t.store.isSeen(t.gone.id, "e0")).toBe(false)
    expect(t.store.get(t.gone.id)?.eventCount).toBe(0)
    expect(t.store.get(t.gone.id)?.lastError).toMatch(/feed delivery failed: will be retried/)
    expect(t.feeds.get(FEED)?.pollCursor).toBeUndefined()
    expect(t.idsTo("sess_ok")).toEqual(["e0"])

    // Re-offered next tick, and the healthy watcher is not served twice.
    await t.runtime.pollOnce()
    expect(t.idsTo("sess_ok")).toEqual(["e0"])
  })

  it("an entry of an expired watch does not keep the parked lastError alive", async () => {
    const t = setup()
    t.known.add("sess_gone")
    t.flaky.set("sess_gone", 1)
    t.stream.push(evt("e0"))
    await t.runtime.pollOnce()
    expect(t.store.get(t.gone.id)?.lastError).toMatch(/parked for replay/)
    expect(t.parked()).toHaveLength(1)

    // The watch ends: the replay will never reach its journal entry.
    t.store.update(t.gone.id, { status: "expired" })
    await t.runtime.pollOnce()
    expect(t.parked()).toHaveLength(1)
    expect(t.store.get(t.gone.id)?.lastError).toBeUndefined()
  })

  it("does not book an event as parked when the journal append fails: it stays unseen and holds the cursor", async () => {
    const t = setup({ journalBroken: true })
    t.known.add("sess_gone")
    t.flaky.set("sess_gone", 1)
    t.stream.push(evt("e0"))

    await t.runtime.pollOnce()
    expect(t.store.isSeen(t.gone.id, "e0")).toBe(false)
    expect(t.store.get(t.gone.id)?.eventCount).toBe(0)
    expect(t.store.get(t.gone.id)?.lastError).toMatch(/will be retried/)
    // Unparkable failure: the cursor is held (bounded), the healthy watcher is served once.
    expect(t.feeds.get(FEED)?.pollCursor).toBeUndefined()
    expect(t.idsTo("sess_ok")).toEqual(["e0"])

    // The next tick re-offers the event and, the send now working, delivers it once.
    await t.runtime.pollOnce()
    expect(t.idsTo("sess_gone")).toEqual(["e0"])
    expect(t.idsTo("sess_ok")).toEqual(["e0"])
    expect(t.feeds.get(FEED)?.pollCursor).toBe("1")
    expect(t.store.get(t.gone.id)?.lastError).toBeUndefined()
  })

  it("delivers the parked events once when the session id comes back", async () => {
    const t = setup()
    t.stream.push(evt("e0"), evt("e1"))
    await t.runtime.pollOnce()
    expect(t.idsTo("sess_gone")).toEqual([])

    t.known.add("sess_gone")
    expect(await t.runtime.replayParked("sess_gone")).toBe(2)
    expect(t.idsTo("sess_gone")).toEqual(["e0", "e1"])
    expect(t.parked()).toEqual([])
    // Not delivered twice by the next ticks, and the healthy watcher is unaffected.
    await t.runtime.pollOnce()
    expect(t.idsTo("sess_gone")).toEqual(["e0", "e1"])
    expect(t.idsTo("sess_ok")).toEqual(["e0", "e1"])
    expect(t.store.get(t.gone.id)?.status).toBe("active")
  })

  it("retries a transient failure through the journal and delivers it once", async () => {
    const t = setup()
    t.known.add("sess_gone")
    t.flaky.set("sess_gone", 2)
    t.stream.push(evt("e0"))

    await t.runtime.pollOnce()
    // Cursor moved on, the healthy watcher was served, the failed one is parked, not lost.
    expect(t.feeds.get(FEED)?.pollCursor).toBe("1")
    expect(t.idsTo("sess_ok")).toEqual(["e0"])
    expect(t.idsTo("sess_gone")).toEqual([])
    expect(t.parked()).toHaveLength(1)

    await t.runtime.pollOnce() // replay attempt 2: still failing
    expect(t.idsTo("sess_gone")).toEqual([])
    await t.runtime.pollOnce() // replay attempt 3: lands
    expect(t.idsTo("sess_gone")).toEqual(["e0"])
    await t.runtime.pollOnce()
    expect(t.idsTo("sess_gone")).toEqual(["e0"])
    expect(t.idsTo("sess_ok")).toEqual(["e0"])
    expect(t.parked()).toEqual([])
  })

  it("shows the failure in lastError, and clears it once the events are delivered", async () => {
    const t = setup()
    t.known.add("sess_gone")
    t.flaky.set("sess_gone", 1)
    t.stream.push(evt("e0"))

    await t.runtime.pollOnce()
    expect(t.store.get(t.gone.id)?.lastError).toMatch(/feed delivery failed: .*parked for replay.*socket hang up/)
    expect(t.store.get(t.healthy.id)?.lastError).toBeUndefined()

    await t.runtime.pollOnce() // the journal replay delivers it
    expect(t.idsTo("sess_gone")).toEqual(["e0"])
    expect(t.store.get(t.gone.id)?.lastError).toBeUndefined()
  })
})
