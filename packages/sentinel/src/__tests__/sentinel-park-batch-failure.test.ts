/**
 * A batch where one item parks and another cannot (the journal fails on the
 * second append only): the item that parked is neither parked nor delivered a
 * second time, the one that did not is handed back to the caller (the feed
 * path), nothing is lost, and every event reaches the session exactly once
 * after the replay. Covers the vanished-target branch and the not-alive
 * fallback loop of `flushBatch`, both reached through a replayed group.
 */

import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const journal = vi.hoisted(() => ({ path: "", n: 0, failAt: new Set<number>() }))
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    appendFileSync: ((path: Parameters<typeof actual.appendFileSync>[0], data: Parameters<typeof actual.appendFileSync>[1], opts?: Parameters<typeof actual.appendFileSync>[2]) => {
      if (path === journal.path) {
        journal.n++
        if (journal.failAt.has(journal.n)) throw new Error("ENOSPC: no space left on device")
      }
      return actual.appendFileSync(path, data, opts)
    }) as typeof actual.appendFileSync,
  }
})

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
  journal.path = ""
  journal.n = 0
  journal.failAt.clear()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const ok: SendMessageResult = { messageId: "m", delivered: { via: "turn" }, queued: false, urgencyApplied: "next-turn" }
const evt = (id: string): SentinelEvent =>
  makeFakeEvent({ id, type: "fake.w.updated", subject: "fake:w", time: "2026-01-01T10:00:00.000Z", replayed: true })

/** `mode`: how the unreachable target refuses the combined send. */
function setup(mode: "vanished" | "not-alive") {
  const dir = mkdtempSync(join(tmpdir(), "park-batch-"))
  dirs.push(dir)
  const parkedPath = join(dir, "parked.jsonl")
  journal.path = parkedPath
  const store = createSentinelStore({ persist: false })
  const feeds = createFeedRegistry({ persist: false })
  const provider: SentinelProviderHandle = { ...createFakeSentinelProvider(), feedKey: () => FEED }
  const sentinel = store.create({
    provider: "fake",
    handle: { provider: "fake", remoteId: "fake:w", cursor: "0" },
    spec: { match: singleMatch("fake:w"), until: { kind: "never" }, target: { kind: "session", sessionId: "sess_gone", urgency: "next-turn" } },
  })
  let up = false
  const sent: SessionMessage[] = []
  const registry: SentinelRuntimeRegistry = {
    async sendMessage(msg) {
      if (!up) {
        if (mode === "not-alive") throw new SessionUnknownError(msg.to, "sendMessage")
        throw new Error("transport closed")
      }
      sent.push(msg)
      return ok
    },
  }
  const stream: SentinelEvent[] = []
  const runtime = createSentinelRuntime({
    store,
    feeds,
    registry,
    resolveProvider: async slug => (slug === "fake" ? provider : null),
    isSessionAlive: () => up,
    restartSession: async () => {
      throw new Error("cannot resume")
    },
    // vanished: no row at all; not-alive: a history row exists.
    sessionInfo: () => (mode === "vanished" ? undefined : {}),
    feedPoller: {
      minIntervalMs: 0,
      snapshotAdapter: () => ({
        snapshotPoll: async (_key, cursor) => ({ events: stream.slice(Number(cursor ?? 0)), cursor: String(stream.length) }),
      }),
    },
    parkedPath,
    ledgerPath: join(dir, "ledger.jsonl"),
    log: () => {},
  })
  const delivered = (): string[] =>
    sent.flatMap(m => {
      const data = m.data as { id?: string; events?: Array<{ id: string }> }
      return data.events ? data.events.map(e => e.id) : data.id ? [data.id] : []
    })
  const lines = (): string[] => (existsSync(parkedPath) ? readFileSync(parkedPath, "utf8").split("\n").filter(Boolean) : [])
  return { store, feeds, sentinel, stream, runtime, sent, delivered, lines, bringUp: () => (up = true) }
}

describe("a batch where one item parks and another cannot", () => {
  it("vanished target: the parked item is not parked or delivered twice, the other is parked once", async () => {
    const t = setup("vanished")
    journal.failAt.add(2) // the second append of the whole run fails
    t.stream.push(evt("e0"), evt("e1"))

    await t.runtime.pollOnce()

    // e0 parked once, e1 failed the batch write then parked by the feed failure path: two lines, no duplicate.
    const lines = t.lines().map(l => (JSON.parse(l) as { event: { id: string } }).event.id)
    expect(lines.sort()).toEqual(["e0", "e1"])
    expect(t.feeds.get(FEED)?.pollCursor).toBe("2")
    expect(t.store.get(t.sentinel.id)?.eventCount).toBe(2)
    expect(t.store.isSeen(t.sentinel.id, "e0")).toBe(true)
    expect(t.store.isSeen(t.sentinel.id, "e1")).toBe(true)

    t.bringUp()
    expect(await t.runtime.replayParked("sess_gone")).toBe(2)
    expect(t.delivered().sort()).toEqual(["e0", "e1"])
    expect(t.lines()).toEqual([])
  })

  it("not-alive fallback: a failed park reaches the caller instead of counting as delivered", async () => {
    const t = setup("not-alive")
    journal.failAt.add(2)
    t.stream.push(evt("e0"), evt("e1"))

    await t.runtime.pollOnce()

    // Before: e1 was lost (unseen, never journaled) while the cursor advanced and the group counted as delivered.
    const lines = t.lines().map(l => (JSON.parse(l) as { event: { id: string } }).event.id)
    expect(lines.sort()).toEqual(["e0", "e1"])
    expect(t.feeds.get(FEED)?.pollCursor).toBe("2")
    expect(t.store.get(t.sentinel.id)?.eventCount).toBe(2)
    expect(t.store.isSeen(t.sentinel.id, "e1")).toBe(true)

    t.bringUp()
    expect(await t.runtime.replayParked("sess_gone")).toBe(2)
    expect(t.delivered().sort()).toEqual(["e0", "e1"])
    expect(t.lines()).toEqual([])
  })
})
