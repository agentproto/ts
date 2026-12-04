/**
 * Webhook cursor and replay, over the same journal as `events/poll` and `events/stream`.
 *
 * A webhook subscription is bound to the journal of its `(event name, arguments)` key:
 *   - every event the webhook path matches is journaled (deduplicated on `eventId`, so a poll watch that saw
 *     the same event shares the entry) and the delivered envelope carries a cursor in the poll/stream format;
 *   - that cursor is a **watermark**, never the event's own position: everything at or before it is
 *     delivered (or refused by the receiver with 410/413), so persisting the most recent one skips nothing.
 *     A delivery that is still pending, or died after its retries, holds the watermark back;
 *   - `events/subscribe` with a cursor replays the journal after it through the outbox, in order and with the
 *     original event ids, and answers the current watermark.
 *
 * The bindings (name, arguments, principal, stored watermark) are persisted next to the journal so a restart
 * resumes where it was; the delivery rows themselves live in the sentinel outbox.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import type { McpEventEnvelope, PersistedOutboxRow, SentinelEvent } from "@agentproto/sentinel"
import { writeFileDurableSync } from "../durable-file.js"
import { encodePollCursor, toJournalEvent } from "./adapter.js"
import type { Principal } from "./events-registry.js"
import { journalKey, type PollJournal } from "./poll-journal.js"

/** The slice of the sentinel outbox this module needs. */
export interface WebhookOutboxPort {
  rows(): PersistedOutboxRow[]
  enqueueReplay(input: { sentinelId: string; envelope: McpEventEnvelope; seq: number }): Promise<unknown>
}

export interface WebhookBinding {
  name: string
  args: Record<string, unknown>
  principal: Principal
  key: string
  journalId: string
  /** Highest position known to be fully delivered (monotonic; the returned watermark is also capped by pending rows). */
  watermark: number
}

export interface WebhookSubscribeInput {
  subId: string
  name: string
  args: Record<string, unknown>
  principal: Principal
  /** Decoded cursor the client supplied, or null for "from now". */
  after: { journalId: string; seq: number } | null
  maxAgeMs?: number
}

export interface WebhookCursors {
  /** Bind (or rebind) a subscription, replay after `after`, and return the watermark cursor. Call once the sentinel row exists. */
  subscribe(input: WebhookSubscribeInput): Promise<{ cursor: string; truncated: boolean }>
  unbind(subId: string): void
  /** The envelope stamp for a matched event: journals it and returns its cursor (watermark) and position. */
  stamp(subId: string, event: SentinelEvent): { cursor: string; seq: number } | undefined
  /** Drop bindings whose subscription is gone. */
  prune(isLive: (subId: string) => boolean): void
  has(subId: string): boolean
}

export interface WebhookCursorsOptions {
  journal: PollJournal
  outbox: WebhookOutboxPort
  /** Persist path of the bindings; omitted = in memory (tests). */
  file?: string
  /** Replay ceiling per subscribe (events). Default 1000. */
  replayLimit?: number
}

const DEFAULT_REPLAY_LIMIT = 1000
/** A receiver's own refusal: it asked for the event not to be retried, so it does not hold the watermark. */
const RECEIVER_REFUSED = new Set(["http_410", "http_413"])

/** A row that died after its retries (not a receiver refusal, not an expiry): it holds the watermark and is replayable. */
function isHeldDead(row: PersistedOutboxRow): boolean {
  return row.status === "dead" && row.deadReason === "delivered_rejected" && !RECEIVER_REFUSED.has(row.failReason ?? "")
}

export function createWebhookCursors(opts: WebhookCursorsOptions): WebhookCursors {
  const replayLimit = opts.replayLimit ?? DEFAULT_REPLAY_LIMIT
  const bindings = new Map<string, WebhookBinding>()

  if (opts.file && existsSync(opts.file)) {
    try {
      const parsed = JSON.parse(readFileSync(opts.file, "utf8")) as Record<string, WebhookBinding>
      for (const [id, b] of Object.entries(parsed)) {
        if (b && typeof b.key === "string" && typeof b.journalId === "string" && typeof b.watermark === "number") bindings.set(id, b)
      }
    } catch {
      // An unreadable file starts empty: a subscriber's cursor then replays from the journal as a new binding.
    }
  }

  function persist(): void {
    if (!opts.file) return
    mkdirSync(dirname(opts.file), { recursive: true, mode: 0o700 })
    writeFileDurableSync(opts.file, JSON.stringify(Object.fromEntries(bindings)))
  }

  /** Watermark of `subId`, counting `extraPending` (a row about to be enqueued) as pending. */
  function watermarkOf(subId: string, binding: WebhookBinding, extraPending?: number): number {
    let minPending = extraPending
    let terminalMax = -1
    const terminal: number[] = []
    for (const row of opts.outbox.rows()) {
      if (row.sentinelId !== subId || row.seq === undefined) continue
      const passes = row.status === "delivered" || (row.status === "dead" && !isHeldDead(row))
      if (passes) terminal.push(row.seq)
      else if (minPending === undefined || row.seq < minPending) minPending = row.seq
    }
    for (const seq of terminal) if ((minPending === undefined || seq < minPending) && seq > terminalMax) terminalMax = seq
    if (terminalMax > binding.watermark) {
      binding.watermark = terminalMax
      persist()
    }
    return minPending === undefined ? binding.watermark : Math.min(binding.watermark, minPending - 1)
  }

  return {
    has: subId => bindings.has(subId),

    unbind(subId) {
      if (bindings.delete(subId)) persist()
    },

    prune(isLive) {
      let changed = false
      for (const id of [...bindings.keys()]) {
        if (!isLive(id)) {
          bindings.delete(id)
          changed = true
        }
      }
      if (changed) persist()
    },

    stamp(subId, event) {
      const binding = bindings.get(subId)
      if (!binding || event.type !== binding.name) return undefined
      const at = opts.journal.appendOne(binding.key, toJournalEvent(event))
      if (at.journalId !== binding.journalId) {
        // The journal was replaced: positions of the old one mean nothing here.
        binding.journalId = at.journalId
        binding.watermark = at.seq - 1
        persist()
      }
      const watermark = watermarkOf(subId, binding, at.seq)
      return { cursor: encodePollCursor(binding.journalId, watermark, binding.principal), seq: at.seq }
    },

    async subscribe(input) {
      const key = journalKey(input.name, input.args)
      const head = opts.journal.head(key)
      let binding = bindings.get(input.subId)
      let truncated = false
      if (!binding || binding.journalId !== head.journalId) {
        binding = {
          name: input.name,
          args: input.args,
          principal: input.principal,
          key,
          journalId: head.journalId,
          // Nothing before the client's position is owed; with no cursor the subscription starts now.
          watermark: input.after && input.after.journalId === head.journalId ? Math.min(input.after.seq, head.seq) : head.seq,
        }
        bindings.set(input.subId, binding)
        persist()
      } else if (input.after && input.after.journalId === head.journalId && input.after.seq > binding.watermark) {
        // The client holds a later position (it read through poll or push meanwhile): nothing before it is owed.
        binding.watermark = Math.min(input.after.seq, head.seq)
        persist()
      }

      if (input.after) {
        if (input.after.journalId !== head.journalId) {
          // The journal this cursor came from is gone: nothing can be replayed.
          truncated = true
        } else {
          // Replay starts at the stored watermark when it is later than the client's cursor: what is behind it
          // is delivered already. Above it, an event with a delivery row that is pending, delivered or refused
          // by the receiver is left alone (a refresh with an old cursor is a no-op for a live subscription);
          // a missing row, or one that died after its retries, is sent again with its original id.
          const held = new Map<string, PersistedOutboxRow>()
          for (const row of opts.outbox.rows()) if (row.sentinelId === input.subId) held.set(row.eventId, row)
          let after = { journalId: head.journalId, seq: Math.max(input.after.seq, binding.watermark) }
          let sent = 0
          for (;;) {
            const read = opts.journal.read(key, {
              after,
              ...(input.maxAgeMs !== undefined ? { maxAgeMs: input.maxAgeMs } : {}),
              maxEvents: Math.min(replayLimit - sent, 1000),
            })
            if (read.truncated) truncated = true
            for (const { seq, event } of read.events) {
              const row = held.get(event.eventId)
              if (row && !isHeldDead(row)) continue
              // Rows go out in journal order; the cursor in each is the watermark with this row pending.
              const envelope: McpEventEnvelope = {
                ...event,
                data: event.data as Record<string, unknown>,
                cursor: encodePollCursor(binding.journalId, Math.max(watermarkOf(input.subId, binding, seq), 0), binding.principal),
              }
              await opts.outbox.enqueueReplay({ sentinelId: input.subId, envelope, seq })
              sent++
            }
            if (!read.hasMore || sent >= replayLimit) {
              if (read.hasMore) truncated = true
              break
            }
            after = { journalId: read.journalId, seq: read.lastReturnedSeq }
          }
        }
      }
      return { cursor: encodePollCursor(binding.journalId, Math.max(watermarkOf(input.subId, binding), 0), binding.principal), truncated }
    },
  }
}
