/**
 * `replayed` events (AIP-60, feeds: natural key and `replayed`): a catch-up is
 * a record of the past. It never restarts a dead session, it only triggers the
 * delivery step, and one sentinel's replayed events travel as one notice.
 */

import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createSentinelStore } from "../sentinel-store.js"
import { createSentinelRuntime, type SentinelRuntimeOptions, type SentinelRuntimeRegistry } from "../sentinel-runtime.js"
import { createFakeSentinelProvider, makeFakeEvent } from "../sentinel-providers/fake.js"
import { singleMatch, type SentinelProviderHandle } from "../sentinel-providers/types.js"
import type { SendMessageResult, SessionMessage } from "../local-types.js"
import { SessionNotAliveError } from "./test-support.js"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const ok: SendMessageResult = { messageId: "m", delivered: { via: "turn" }, queued: false, urgencyApplied: "next-turn" }

function setup(opts: {
  deadSessions?: string[]
  sessionInfo?: SentinelRuntimeOptions["sessionInfo"]
  alive?: (id: string) => boolean
}) {
  const dir = mkdtempSync(join(tmpdir(), "replayed-"))
  dirs.push(dir)
  const parkedPath = join(dir, "parked.jsonl")
  const store = createSentinelStore({ persist: false })
  const provider = createFakeSentinelProvider()
  const sentinel = store.create({
    provider: "fake",
    handle: { provider: "fake", remoteId: "fake:w", cursor: "0" },
    spec: { match: singleMatch("fake:w"), until: { kind: "never" }, target: { kind: "session", sessionId: "sess_dead", urgency: "next-turn" } },
  })
  const dead = new Set(opts.deadSessions ?? [])
  const sent: SessionMessage[] = []
  const registry: SentinelRuntimeRegistry = {
    async sendMessage(msg) {
      sent.push(msg)
      if (dead.has(msg.to)) throw new SessionNotAliveError(msg.to, "error", "sendMessage")
      return ok
    },
  }
  const restartSession = vi.fn(async (id: string) => id)
  const runtime = createSentinelRuntime({
    store,
    registry,
    resolveProvider: async slug => (slug === "fake" ? (provider as SentinelProviderHandle) : null),
    isSessionAlive: opts.alive ?? (() => false),
    restartSession,
    ...(opts.sessionInfo ? { sessionInfo: opts.sessionInfo } : {}),
    parkedPath,
    ledgerPath: join(dir, "ledger.jsonl"),
  })
  return { store, provider, sentinel, sent, runtime, restartSession, parkedPath }
}

const evt = (id: string, extra: Record<string, unknown> = {}) =>
  makeFakeEvent({ id, type: "fake.w.updated", subject: "fake:w", time: "2026-01-01T10:00:00.000Z", ...extra })

describe("replayed events", () => {
  it("a live event for a dead session still resumes it (control)", async () => {
    const t = setup({ deadSessions: ["sess_dead"] })
    t.provider.emit(evt("e1"))
    await t.runtime.pollOnce()
    expect(t.restartSession).toHaveBeenCalledTimes(1)
  })

  it("never restarts a dead session: the event is parked and only the delivery was attempted", async () => {
    const t = setup({ deadSessions: ["sess_dead"] })
    t.provider.emit(evt("e1", { replayed: true }))

    await t.runtime.pollOnce()

    expect(t.restartSession).not.toHaveBeenCalled()
    // Delivery attempts only, all to the dead session: nothing goes to a resumed one.
    expect(t.sent.every(m => m.to === "sess_dead")).toBe(true)
    expect(existsSync(t.parkedPath)).toBe(true)
    const parked = readFileSync(t.parkedPath, "utf8").trim().split("\n").map(l => JSON.parse(l))
    expect(parked).toHaveLength(1)
    expect(parked[0].event.id).toBe("e1")
    expect(parked[0].event.replayed).toBe(true)
    expect(t.store.get(t.sentinel.id)?.status).toBe("orphaned")
  })

  it("groups the replayed events of one sentinel into a single notice, with their original time", async () => {
    const t = setup({})
    t.provider.emit(evt("e1", { replayed: true, time: "2026-01-01T09:00:00.000Z" }))
    t.provider.emit(evt("e2", { replayed: true, time: "2026-01-01T09:05:00.000Z" }))
    t.provider.emit(evt("e3", { replayed: true, time: "2026-01-01T09:10:00.000Z" }))

    await t.runtime.pollOnce()

    expect(t.sent).toHaveLength(1)
    const data = t.sent[0]!.data as { batch: boolean; count: number; replayed: boolean; events: Array<{ id: string; time: string }> }
    expect(data.batch).toBe(true)
    expect(data.replayed).toBe(true)
    expect(data.count).toBe(3)
    expect(data.events.map(e => e.time)).toEqual(["2026-01-01T09:00:00.000Z", "2026-01-01T09:05:00.000Z", "2026-01-01T09:10:00.000Z"])
    // Every event is booked: a second tick delivers nothing more.
    await t.runtime.pollOnce()
    expect(t.sent).toHaveLength(1)
    expect(t.store.get(t.sentinel.id)?.eventCount).toBe(3)
  })

  it("a live event next to replayed ones is delivered on its own", async () => {
    const t = setup({})
    t.provider.emit(evt("live"))
    t.provider.emit(evt("r1", { replayed: true }))
    t.provider.emit(evt("r2", { replayed: true }))
    await t.runtime.pollOnce()
    expect(t.sent).toHaveLength(2)
    expect((t.sent[1]!.data as { count: number }).count).toBe(2)
  })
})
