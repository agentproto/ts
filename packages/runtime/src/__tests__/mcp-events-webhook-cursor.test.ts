/**
 * Webhook cursor and replay: one cursor across poll, push and webhook.
 *
 * Real pieces: the journal (files), the poll lease, `eventsSubscribe`/`eventsPoll`, the sentinel store, runtime
 * and persisted outbox. Faked boundaries: the sentinel provider (in memory) and the POST (`deliverEvent`).
 */

import "../sentinel-platform.js"

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createFakeSentinelProvider,
  createSentinelRuntime,
  createSentinelStore,
  makeFakeEvent,
  type FakeSentinelProvider,
  type SentinelEvent,
  type SentinelRuntime,
  type SentinelStore,
} from "@agentproto/sentinel"

import { decodePollCursor, eventsPoll, eventsSubscribe, toJournalEvent } from "../mcp-events/adapter.js"
import { daemonBearerPrincipal } from "../mcp-events/events-registry.js"
import { createPollJournal, type PollJournal } from "../mcp-events/poll-journal.js"
import { createPollLeaseManager, type PollLeaseManager } from "../mcp-events/poll-lease.js"
import { createWebhookCursors, type WebhookCursors } from "../mcp-events/webhook-cursor.js"

const NAME = "github.pull_request.closed"
const ARGS = { repo: "agentproto/ts", number: 1428 }
const SUBJECT = "github:agentproto/ts#1428"
const SECRET = "whsec_" + Buffer.from(new Uint8Array(32).fill(7)).toString("base64")
const URL_ = "https://receiver.example.com/hook"
const principal = daemonBearerPrincipal()

interface Sent {
  eventId: string
  cursor: string | null
}

interface Boot {
  store: SentinelStore
  runtime: SentinelRuntime
  journal: PollJournal
  leases: PollLeaseManager
  cursors: WebhookCursors
}

let dir: string
let provider: FakeSentinelProvider
/** What the receiver got, in order. */
let sent: Sent[]
/** Event ids the receiver refuses (retries exhausted) or whose POST crashes. */
let failing: Set<string>
let crashing: Set<string>
let boots: Boot[]

function boot(): Boot {
  const store = createSentinelStore({ filePath: join(dir, "sentinels.json") })
  const journal = createPollJournal({ dir: join(dir, "poll") })
  const leases = createPollLeaseManager({
    journal,
    resolveProvider: async () => provider,
    toEvent: toJournalEvent,
    pumpIntervalMs: 0,
    background: false,
  })
  // eslint-disable-next-line prefer-const
  let runtime: SentinelRuntime
  const cursors = createWebhookCursors({
    journal,
    file: join(dir, "bindings.json"),
    outbox: {
      rows: () => runtime.webhookOutbox.rows(),
      enqueueReplay: input => runtime.webhookOutbox.enqueueReplay(input),
    },
  })
  runtime = createSentinelRuntime({
    store,
    registry: { sendMessage: async () => ({}) as never },
    resolveProvider: async () => provider,
    isSessionAlive: () => true,
    restartSession: async id => id,
    outboxPath: join(dir, "outbox.json"),
    webhookStamp: (id, event) => cursors.stamp(id, event),
    deliverEvent: async ({ row }) => {
      if (crashing.has(row.eventId)) throw new Error("process died mid-POST")
      if (failing.has(row.eventId)) return { ok: false, reason: "retries_exhausted", delivery: { attempts: 5 } }
      const envelope = row.envelope as unknown as Sent
      sent.push({ eventId: envelope.eventId, cursor: envelope.cursor })
      return { ok: true, delivery: { attempts: 1 } }
    },
  })
  const b = { store, runtime, journal, leases, cursors }
  boots.push(b)
  return b
}

const event = (id: string): SentinelEvent =>
  makeFakeEvent({ id, type: NAME, subject: SUBJECT, subjects: [SUBJECT], summary: id, data: { id } })

const subscribe = (b: Boot, cursor?: string | null) =>
  eventsSubscribe(
    { name: NAME, arguments: ARGS, delivery: { mode: "webhook", url: URL_, secret: SECRET }, ...(cursor !== undefined ? { cursor } : {}) },
    {
      principal,
      store: b.store,
      resolveProvider: async () => provider,
      verify: async () => ({ ok: true }) as never,
      webhook: b.cursors,
    },
  )

const poll = (b: Boot, cursor: string | null) =>
  eventsPoll({ name: NAME, arguments: ARGS, cursor }, { principal, journal: b.journal, leases: b.leases })

/** Deliver one provider event through the webhook path. */
async function fire(b: Boot, id: string): Promise<void> {
  provider.emit(event(id))
  await b.runtime.pollOnce()
  await b.runtime.webhookOutbox.dispatch()
}

const seqOf = (cursor: string | null): number => decodePollCursor(cursor!, principal).seq

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-events-webhook-cursor-"))
  provider = createFakeSentinelProvider({ slug: "local-gh" })
  sent = []
  failing = new Set()
  crashing = new Set()
  boots = []
})
afterEach(async () => {
  for (const b of boots) {
    b.runtime.stop()
    await b.leases.stop()
  }
  rmSync(dir, { recursive: true, force: true })
})

describe("webhook cursor", () => {
  it("returns a cursor on subscribe that poll accepts, and stamps each delivery with a watermark", async () => {
    const b = boot()
    await poll(b, null) // a poller already watches this key
    const sub = await subscribe(b)
    expect(sub.cursor).toBeTypeOf("string")
    expect(sub.truncated).toBe(false)
    expect(await poll(b, sub.cursor)).toMatchObject({ events: [], truncated: false })

    await fire(b, "e1")
    await fire(b, "e2")
    expect(sent.map(s => s.eventId)).toEqual(["e1", "e2"])
    // The cursor in a delivery is a watermark: behind the event itself, in the poll cursor format.
    expect(seqOf(sent[1]!.cursor)).toBeLessThan(seqOf(sub.cursor) + 2)
    // Once delivered, the refresh watermark reaches the last event, and poll reads nothing after it.
    const refreshed = await subscribe(b, sent[0]!.cursor)
    expect(seqOf(refreshed.cursor)).toBe(seqOf(sub.cursor) + 2)
    expect((await poll(b, refreshed.cursor)).events).toEqual([])
    // A refresh with an old cursor does not resend what was delivered.
    expect(sent).toHaveLength(2)
  })

  it("resumes a webhook from a poll cursor, in order, with the original event ids", async () => {
    const b = boot()
    const first = await poll(b, null)
    provider.emit(event("p1"))
    const second = await poll(b, first.cursor)
    expect(second.events.map(e => e.eventId)).toEqual(["p1"])
    provider.emit(event("p2"))
    provider.emit(event("p3"))
    const third = await poll(b, second.cursor)
    expect(third.events.map(e => e.eventId)).toEqual(["p2", "p3"])

    // The webhook starts from the cursor the poller held after p1: p2 and p3 are owed.
    const sub = await subscribe(b, second.cursor)
    await b.runtime.webhookOutbox.dispatch()
    expect(sent.map(s => s.eventId)).toEqual(["p2", "p3"])
    expect(sub.truncated).toBe(false)
    // The watermark in the answer is a cursor poll reads from.
    expect(seqOf(sub.cursor)).toBeGreaterThanOrEqual(seqOf(second.cursor))
    // It never passes an unacknowledged event; once both are delivered a refresh reaches the head.
    const refreshed = await subscribe(b, sub.cursor)
    expect((await poll(b, refreshed.cursor)).events).toEqual([])
    expect(seqOf(refreshed.cursor)).toBe(seqOf(third.cursor))
    expect(sent).toHaveLength(2)
  })

  it("retries a failed delivery under the same event id: the subscriber comes back with its cursor and gets it again", async () => {
    const b = boot()
    const sub = await subscribe(b)
    await fire(b, "ok1")
    failing.add("bad")
    await fire(b, "bad")
    failing.delete("bad")
    await fire(b, "ok2")
    expect(sent.map(s => s.eventId)).toEqual(["ok1", "ok2"])

    // The dead delivery holds the watermark: ok2 carries a cursor behind "bad".
    const cursorOfOk2 = sent[1]!.cursor
    const badSeq = seqOf(sub.cursor) + 2
    expect(seqOf(cursorOfOk2)).toBeLessThan(badSeq)

    await subscribe(b, cursorOfOk2)
    await b.runtime.webhookOutbox.dispatch()
    // Only the dead one is sent again, with its original id (ok2 was delivered: no-op).
    expect(sent.map(s => s.eventId)).toEqual(["ok1", "ok2", "bad"])
    const after = await subscribe(b, cursorOfOk2)
    expect(seqOf(after.cursor)).toBe(badSeq + 1)
  })

  it("keeps the cursor and the pending delivery across a restart", async () => {
    const b1 = boot()
    const sub = await subscribe(b1)
    await fire(b1, "r1")
    crashing.add("r2")
    await fire(b1, "r2")
    expect(sent.map(s => s.eventId)).toEqual(["r1"])
    expect(b1.runtime.webhookOutbox.rows().find(r => r.eventId === "r2")?.status).toBe("pending")
    b1.store.flushSync()
    b1.runtime.webhookOutbox.flushSync()
    b1.runtime.stop()
    await b1.leases.stop()

    // New process over the same files.
    crashing.clear()
    const b2 = boot()
    await b2.runtime.start()
    await b2.runtime.webhookOutbox.resumeDeliveries()
    expect(sent.map(s => s.eventId)).toEqual(["r1", "r2"])
    // The binding survived: the refresh watermark is past both, and a cursor from before the restart replays nothing.
    const refreshed = await subscribe(b2, sub.cursor)
    expect(seqOf(refreshed.cursor)).toBe(seqOf(sub.cursor) + 2)
    await b2.runtime.webhookOutbox.dispatch()
    expect(sent).toHaveLength(2)
  })

  it("answers truncated when the cursor comes from a journal that is gone", async () => {
    const b = boot()
    const other = boot()
    // A cursor minted on another journal id is a gap, not an error.
    const foreign = await (async () => {
      const dir2 = mkdtempSync(join(tmpdir(), "mcp-events-webhook-cursor-other-"))
      try {
        const j = createPollJournal({ dir: dir2 })
        const l = createPollLeaseManager({ journal: j, resolveProvider: async () => provider, toEvent: toJournalEvent, background: false })
        const r = await eventsPoll({ name: NAME, arguments: ARGS, cursor: null }, { principal, journal: j, leases: l })
        await l.stop()
        return r.cursor
      } finally {
        rmSync(dir2, { recursive: true, force: true })
      }
    })()
    expect(other).toBeDefined()
    const sub = await subscribe(b, foreign)
    expect(sub.truncated).toBe(true)
    expect(sub.cursor).toBeTypeOf("string")
  })
})
