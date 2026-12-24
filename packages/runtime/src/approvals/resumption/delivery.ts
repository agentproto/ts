/**
 * Durable delivery of an approval's answer to the conversation that asked, with three states that are
 * never confused: DECIDED (the request left `pending`), DELIVERED (the transport accepted the message),
 * RESUMED (proof that the conversation took it up).
 *
 * What is written, and when:
 *  - the record carries `resume` from the moment it opens (engine), so a record opened before this existed
 *    has none and is never replayed;
 *  - when the request ends, `<id>/delivery.json` is written (durable) BEFORE the first send;
 *  - every step rewrites it; `record.resumption` follows (decided, delivered, resumed, or manual + reason).
 *
 * What a restart does: `sweep` finds (a) records ended with `resume` and no delivery file (the process died
 * between the decision and the file), (b) entries still `queued`, and replays them with the SAME deliveryId
 * and messageId, one at a time. It re-sends the message, never the action the approval was for.
 *
 * The window that stays open, on purpose: the process dying between the transport accepting the message and
 * `delivery.json` saying so. The replay then sends the same message again. What protects the receiver on
 * disk is only what the receiving session keeps: a message still parked in its inbox, or still waiting in its
 * prompt queue, is recognised and not sent twice. A message already taken into a turn leaves no key on disk
 * (the `dedupeKey` of `agent_prompt` is refused for a typed message and covers prompts only), so it can
 * arrive twice. That is harmless by construction: the message carries its delivery key and tells the agent
 * to read the approval again, and an approval already consumed, cancelled or expired starts nothing.
 *
 * The answer never goes to a conversation other than the one that asked or its continuation the daemon
 * proved. When that conversation cannot be reached the case becomes MANUAL: it is recorded with the reason,
 * stays open, and nothing is sent anywhere else.
 */

import { createHash } from "node:crypto"
import type { SessionDescriptor } from "../../sessions/types.js"
import { createSessionMessage, type SessionMessage } from "../../messaging/session-message.js"
import type { SessionEventBus } from "../../sessions/event-bus.js"
import type { ApprovalRecord, ApprovalResumption } from "../types.js"
import { approvalNoticeText, isDelegatedCancel, type NoticeFacts } from "./notice.js"
import { ContinuityLostError } from "./continuity-error.js"
import { readDelivery, writeDelivery, type DeliveryEntry } from "./delivery-store.js"

/** What the delivery needs from the registry. */
export interface DeliveryRegistry {
  get(id: string): SessionDescriptor | undefined
  sendMessage(msg: SessionMessage, opts?: { source?: string; origin?: string }): Promise<unknown>
}

/** What the delivery needs from the engine. */
export interface DeliveryEngine {
  /** Where the approval directories live. */
  readonly homeDir: string
  get(id: string): ApprovalRecord | undefined
  list(): ApprovalRecord[]
  recordResumption(id: string, next: ApprovalResumption): boolean
}

/** The conversation to write to, proven from the origin: it, or its continuation. `revive`: stopped, must restart first. */
export type DeliveryTarget = { session: SessionDescriptor; revive: boolean } | undefined

export interface ResumptionDeliveryOptions {
  engine: DeliveryEngine
  registry: DeliveryRegistry
  sessionEvents: Pick<SessionEventBus, "on">
  /** The proven target of an origin session (`resolveWakeCandidate`). */
  resolveTarget: (originSessionId: string) => DeliveryTarget
  /** Restart a stopped conversation and return the id that now runs THE SAME conversation; throws otherwise. */
  restartSession?: (sessionId: string) => Promise<string>
  /** Why a stopped conversation cannot come back with its history, checked before any launch. */
  continuityRefusal?: (desc: SessionDescriptor) => string | undefined | Promise<string | undefined>
  notice?: NoticeFacts
  log: (line: string) => void
  /** How long a blocking `approval_wait` of the origin has to return the answer itself before a message is sent. */
  holdMs?: number
  retry?: { baseMs: number; maxMs: number; maxAttempts: number }
  /** Pause between two deliveries replayed at start, so a restart never wakes every session at once. */
  sweepGapMs?: number
  /** How long one send or restart may hold the single chain. Past it the chain moves on; the attempt keeps running and records its own result. */
  attemptTimeoutMs?: number
  /** Whether two session ids are the same conversation (one continued into the other, proven). Default: the same id. */
  sameConversation?: (a: string, b: string) => boolean
}

const DEFAULT_RETRY = { baseMs: 5_000, maxMs: 5 * 60_000, maxAttempts: 6 }
/** Deliveries that took the message into the conversation's context: the proof of RESUMED. */
const RESUMING_VIA: ReadonlySet<string> = new Set(["turn", "steer", "wait", "interrupt"])
const ERROR_MAX = 300
/** What a blocking wait or a turn event left behind for a delivery that never came: dropped after this. */
const MEMO_TTL_MS = 10 * 60_000
const MEMO_MAX = 500

export interface ResumptionDelivery {
  /** A request ended. Returns false when the record takes no part in durable delivery (no `resume`). */
  deliver(record: ApprovalRecord): boolean
  /** The origin learned the answer through a detached wait job that just settled: delivered, not yet proof of a resumption. */
  settledByJob(record: ApprovalRecord): boolean
  /** Replay what a restart left undone, one delivery at a time. Resolves when the queue has drained. */
  sweep(): Promise<void>
  /** The origin read the answer back (`approval_get` / `approval_wait` return). Only the origin, or the conversation the message went to, and only after this decision was delivered, counts. */
  acknowledge(approvalId: string, sessionId: string | undefined): boolean
  /** The origin is blocked in `approval_wait` on this approval: its return IS the answer. Returns the function that ends it. */
  beginBlockingWait(approvalId: string, sessionId: string): () => void
  /** The blocking `approval_wait` returned a request that left `pending`: that return is the resumption. */
  waitReturned(approvalId: string, sessionId: string, opts?: { interrupted?: boolean }): boolean
  dispose(): void
}

export const stableMessageId = (deliveryId: string): string =>
  `msg_${createHash("sha256").update(deliveryId).digest("hex").slice(0, 12)}`

const nowIso = (): string => new Date().toISOString()
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX)

export function createResumptionDelivery(opts: ResumptionDeliveryOptions): ResumptionDelivery {
  const { engine, registry, log } = opts
  const homeDir = engine.homeDir
  const retry = { ...DEFAULT_RETRY, ...opts.retry }
  const holdMs = opts.holdMs ?? 2_000
  const sweepGapMs = opts.sweepGapMs ?? 500
  const attemptTimeoutMs = opts.attemptTimeoutMs ?? 120_000
  const same = (a: string, b: string): boolean => a === b || opts.sameConversation?.(a, b) === true
  let disposed = false
  const gaps = new Set<() => void>() // sweep pauses, released when the delivery is disposed

  // Everything that sends or restarts goes through one chain: two answers never restart two sessions at once.
  let chain: Promise<void> = Promise.resolve()
  // A restart or a send that never returns must not hold every later delivery. Past the limit the chain moves
  // on; that proves nothing about the attempt, which keeps running and writes its own result. `inflight` makes
  // sure no second attempt (retry, replay) for the same approval starts while it runs: no second restart.
  const enqueue = (task: () => Promise<void>): void => {
    chain = chain
      .then(() => {
        const running = task()
        running.catch(err => log(`[approval-delivery] task failed: ${errText(err)}`))
        return new Promise<void>(resolve => {
          const t = setTimeout(() => {
            log(`[approval-delivery] a delivery step is still running after ${attemptTimeoutMs} ms; the next one goes ahead`)
            resolve()
          }, attemptTimeoutMs)
          t.unref?.()
          running.then(() => undefined, () => undefined).finally(() => { clearTimeout(t); resolve() })
        })
      })
      .catch(err => log(`[approval-delivery] task failed: ${errText(err)}`))
  }
  const inflight = new Map<string, Promise<void>>()
  const run = (approvalId: string): Promise<void> => {
    const existing = inflight.get(approvalId)
    if (existing) return existing
    const p = attempt(approvalId).finally(() => inflight.delete(approvalId))
    inflight.set(approvalId, p)
    return p
  }
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (ms: number, fn: () => void): void => {
    const t = setTimeout(() => {
      timers.delete(t)
      if (!disposed) fn()
    }, ms)
    t.unref?.()
    timers.add(t)
  }

  const blocking = new Map<string, Set<string>>()
  const earlyReturn = new Set<string>() // a blocking wait returned before the entry existed (bounded: `remember`)
  const awaiting = new Map<string, string>() // messageId -> approvalId, until resumed
  // Ended in this process and already scheduled (held, queued or retrying): the start-up replay leaves them alone.
  const handled = new Set<string>()
  const turnSeen = new Set<string>() // a message surfaced into a turn before it was marked delivered (bounded: `remember`)

  /** Keep a note in `set` for a while only: a delivery that never comes must not leave it behind for good. */
  const remember = (set: Set<string>, key: string): void => {
    if (set.size >= MEMO_MAX) set.delete(set.values().next().value as string)
    set.add(key)
    later(MEMO_TTL_MS, () => void set.delete(key))
  }

  const save = (entry: DeliveryEntry): boolean => {
    try {
      writeDelivery(homeDir, entry)
      return true
    } catch (err) {
      log(`[approval-delivery] ${entry.approvalId}: could not write delivery.json: ${errText(err)}`)
      return false
    }
  }

  const setResumption = (entry: DeliveryEntry, next: ApprovalResumption): void => {
    engine.recordResumption(entry.approvalId, { ...next, deliveryId: entry.deliveryId })
  }

  const markResumed = (entry: DeliveryEntry, via: string): void => {
    if (entry.state === "resumed" || entry.state === "manual") return
    const at = nowIso()
    const next: DeliveryEntry = { ...entry, state: "resumed", resumedAt: at, deliveredAt: entry.deliveredAt ?? at, via: entry.via ?? via }
    if (save(next)) {
      awaiting.delete(entry.messageId)
      turnSeen.delete(entry.messageId)
      setResumption(next, { state: "delivered" })
      setResumption(next, { state: "resumed" })
    }
  }

  const markManual = (entry: DeliveryEntry, reason: string): void => {
    const next: DeliveryEntry = { ...entry, state: "manual", manualReason: reason }
    log(`[approval-delivery] ${entry.approvalId}: manual resumption: ${reason}`)
    if (save(next)) setResumption(next, { state: "decided", manual: true, reason })
  }

  /** Nothing to send and nothing for a person to carry: an ended request whose conversation is stopped. */
  const markSkipped = (entry: DeliveryEntry, reason: string): void => {
    log(`[approval-delivery] ${entry.approvalId}: ${reason}`)
    save({ ...entry, state: "skipped", manualReason: reason })
  }

  /** The entry as it is on disk now, only while it is still queued: an attempt re-reads it after every await,
   *  so a resumption recorded meanwhile is never overwritten, and nothing is written after `dispose`. */
  const queuedOnDisk = (approvalId: string): DeliveryEntry | undefined => {
    const cur = readDelivery(homeDir, approvalId)
    return cur?.state === "queued" ? cur : undefined
  }
  const stillQueued = (approvalId: string): DeliveryEntry | undefined => (disposed ? undefined : queuedOnDisk(approvalId))

  const alreadyParked = (desc: SessionDescriptor, entry: DeliveryEntry, text: string): boolean =>
    desc.inbox?.some(m => m.id === entry.messageId) === true || desc.promptQueue?.some(p => p.message === text) === true

  const attempt = async (approvalId: string): Promise<void> => {
    if (disposed) return
    const entry = readDelivery(homeDir, approvalId)
    if (!entry || entry.state !== "queued") return
    const record = engine.get(approvalId)
    if (!record || record.status === "pending") return
    const decided = record.status === "approved" || record.status === "denied"
    // A person carries over only an answer that was decided (a yes or a no). An expired or cancelled request
    // leaves nothing to pick up by hand: that case ends as skipped, with the reason in the log.
    // The entry is read again first: after an await it may have moved on (the answer was read back) or the
    // delivery may have been stopped, and neither may be overwritten.
    const unreachable = (why: string): void => {
      const cur = stillQueued(approvalId)
      if (!cur) return
      if (decided) markManual(cur, why)
      else markSkipped(cur, `${record.status}; ${why}`)
    }
    const found = opts.resolveTarget(entry.origin)
    if (!found) return unreachable(`the conversation that asked (${entry.origin}) is gone, closed or cannot be resumed`)
    if (found.revive && !decided) {
      return unreachable(`${found.session.id} is stopped and is not restarted for it`)
    }
    let to = found.session.id
    if (found.revive) {
      const refusal = await opts.continuityRefusal?.(found.session)
      if (refusal !== undefined) return unreachable(`${found.session.id} cannot be revived with its conversation: ${refusal}`)
      // The delivery may have been stopped, or the answer read back, while the check was running: no conversation is launched for it then.
      if (!stillQueued(approvalId)) return
      if (!opts.restartSession) return unreachable(`${found.session.id} is stopped and this daemon cannot restart it`)
      try {
        to = await opts.restartSession(found.session.id)
      } catch (err) {
        // The conversation could not be brought back (found out after the launch too): never retried, since
        // each launch could create one more empty session. Only a launch that merely threw is retried.
        if (err instanceof ContinuityLostError) return unreachable(`restart of ${found.session.id} lost the conversation: ${errText(err)}`)
        return failed(entry, `restart of ${found.session.id} failed: ${errText(err)}`, decided)
      }
      if (!stillQueued(approvalId)) return
    }
    const desc = registry.get(to)
    const text = approvalNoticeText(record, true, { ...opts.notice, deliveryId: entry.deliveryId })
    if (desc && alreadyParked(desc, entry, text)) {
      const cur = stillQueued(approvalId)
      if (!cur) return
      const next: DeliveryEntry = { ...cur, state: "delivered", deliveredTo: to, deliveredAt: nowIso(), via: "already-queued" }
      if (save(next)) {
        awaiting.set(entry.messageId, approvalId)
        setResumption(next, { state: "delivered" })
      }
      return
    }
    const provenance = `approval:${approvalId}`
    const message: SessionMessage = {
      ...createSessionMessage({ to, from: { relation: "system" }, text, kind: "notice", urgency: "next-turn", data: { deliveryId: entry.deliveryId } }),
      id: entry.messageId,
    }
    awaiting.set(entry.messageId, approvalId) // before the send: the turn event can come first
    let result: unknown
    try {
      result = await registry.sendMessage(message, { source: provenance, origin: provenance })
    } catch (err) {
      return failed(entry, `send to ${to} failed: ${errText(err)}`, decided)
    }
    const r = (result ?? {}) as { delivered?: { via?: string } | null; queued?: boolean; refused?: unknown }
    if (r.refused !== undefined) return failed(entry, `send to ${to} refused: ${String(r.refused)}`, decided)
    if (!r.delivered && r.queued !== true) return failed(entry, `send to ${to} was not accepted by the transport`, decided)
    const via = r.delivered?.via ?? "queue"
    // The send went out; an answer read back meanwhile already moved the entry on: never move it back. This
    // write is kept after `dispose` on purpose: a send that was accepted and not recorded is a duplicate at restart.
    const cur = queuedOnDisk(approvalId)
    if (!cur) return
    const delivered: DeliveryEntry = { ...cur, state: "delivered", deliveredTo: to, deliveredAt: nowIso(), via }
    if (!save(delivered)) return // the message went out and the file did not say so: a replay re-sends the same message
    setResumption(delivered, { state: "delivered" })
    if (RESUMING_VIA.has(via) || turnSeen.has(entry.messageId)) markResumed(delivered, via)
  }

  const failed = (entry: DeliveryEntry, error: string, decided: boolean): void => {
    const cur = stillQueued(entry.approvalId)
    if (!cur) return // already resumed, resolved elsewhere, or the delivery was disposed: no retry, no write
    entry = cur
    const next: DeliveryEntry = { ...entry, attempts: entry.attempts + 1, lastError: error }
    log(`[approval-delivery] ${entry.approvalId}: ${error} (attempt ${next.attempts})`)
    awaiting.delete(entry.messageId)
    if (next.attempts >= retry.maxAttempts) {
      const why = `${error}; gave up after ${next.attempts} attempts`
      return decided ? markManual(next, why) : markSkipped(next, why)
    }
    if (!save(next)) return
    later(Math.min(retry.maxMs, retry.baseMs * 2 ** (next.attempts - 1)), () => enqueue(() => run(entry.approvalId)))
  }

  const open = (record: ApprovalRecord): DeliveryEntry | undefined => {
    const resume = record.resume
    if (!resume) return undefined
    const existing = readDelivery(homeDir, record.id)
    if (existing) return existing
    const entry: DeliveryEntry = {
      approvalId: record.id,
      deliveryId: resume.deliveryId,
      messageId: stableMessageId(resume.deliveryId),
      origin: resume.origin.sessionId,
      state: "queued",
      attempts: 0,
      queuedAt: nowIso(),
    }
    if (!save(entry)) return undefined
    engine.recordResumption(record.id, { state: "decided", deliveryId: entry.deliveryId })
    return entry
  }

  /** Whether the origin has nothing to be told: its own cancel, or an answer it learns by its own path. */
  const silent = (record: ApprovalRecord): boolean =>
    isDelegatedCancel(record) || (record.cancelledBySession !== undefined && record.cancelledBySession === record.resume?.origin.sessionId)

  const deliver = (record: ApprovalRecord): boolean => {
    if (!record.resume || record.status === "pending") return false
    if (silent(record)) return true
    const entry = open(record)
    if (!entry || entry.state !== "queued") return true
    handled.add(record.id)
    if (earlyReturn.delete(record.id)) {
      markResumed(entry, "approval_wait")
      return true
    }
    if ([...(blocking.get(record.id) ?? [])].some(s => same(s, entry.origin))) {
      // The origin is blocked in approval_wait and gets the answer from that call. If the call does not
      // return it (a dropped client), the message goes out after the grace.
      later(holdMs, () => enqueue(() => run(record.id)))
      return true
    }
    enqueue(() => run(record.id))
    return true
  }

  const settledByJob = (record: ApprovalRecord): boolean => {
    if (!record.resume || record.status === "pending") return false
    const entry = open(record)
    if (!entry || entry.state !== "queued") return true
    const delivered: DeliveryEntry = { ...entry, state: "delivered", deliveredTo: entry.origin, deliveredAt: nowIso(), via: "job" }
    if (save(delivered)) setResumption(delivered, { state: "delivered" })
    return true
  }

  const offMessage = opts.sessionEvents.on("session:message", ev => {
    const approvalId = awaiting.get(ev.messageId)
    if (approvalId === undefined || !ev.delivered || !RESUMING_VIA.has(ev.delivered.via)) return
    const entry = readDelivery(homeDir, approvalId)
    if (entry && (entry.state === "delivered" || entry.state === "queued")) {
      if (entry.state === "queued") remember(turnSeen, ev.messageId)
      else markResumed(entry, ev.delivered.via)
    } else remember(turnSeen, ev.messageId)
  })

  const acknowledge = (approvalId: string, sessionId: string | undefined): boolean => {
    if (sessionId === undefined) return false
    const entry = readDelivery(homeDir, approvalId)
    if (!entry || entry.state !== "delivered") return false
    if (!same(sessionId, entry.origin) && !(entry.deliveredTo !== undefined && same(sessionId, entry.deliveredTo))) return false
    markResumed(entry, "approval_get")
    return true
  }

  const waitReturned = (approvalId: string, sessionId: string, how?: { interrupted?: boolean }): boolean => {
    // A client that left before the answer reached it has not been told: the message goes out after the grace.
    if (how?.interrupted) return false
    const record = engine.get(approvalId)
    if (!record?.resume || record.status === "pending" || !same(record.resume.origin.sessionId, sessionId)) return false
    const entry = readDelivery(homeDir, approvalId)
    if (!entry) {
      remember(earlyReturn, approvalId)
      return true
    }
    if (entry.state === "queued" || entry.state === "delivered") markResumed(entry, "approval_wait")
    return true
  }

  const beginBlockingWait = (approvalId: string, sessionId: string): (() => void) => {
    const set = blocking.get(approvalId) ?? new Set<string>()
    set.add(sessionId)
    blocking.set(approvalId, set)
    return () => {
      set.delete(sessionId)
      if (set.size === 0) blocking.delete(approvalId)
    }
  }

  const sweep = async (): Promise<void> => {
    const ids: string[] = []
    for (const record of engine.list()) {
      if (!record.resume || record.status === "pending" || silent(record) || handled.has(record.id)) continue
      const entry = readDelivery(homeDir, record.id)
      if (!entry) {
        const opened = open(record)
        if (!opened) continue
        if (earlyReturn.delete(record.id)) markResumed(opened, "approval_wait")
        else ids.push(record.id)
      } else if (entry.state === "queued") ids.push(record.id)
      else if (entry.state === "delivered") awaiting.set(entry.messageId, record.id)
    }
    for (const id of ids) {
      if (disposed) return
      enqueue(async () => {
        await run(id)
        if (sweepGapMs > 0 && !disposed) {
          await new Promise<void>(r => {
            const release = (): void => r()
            gaps.add(release)
            later(sweepGapMs, () => { gaps.delete(release); r() })
          })
        }
      })
    }
    await chain
  }

  return {
    deliver,
    settledByJob,
    sweep,
    acknowledge,
    beginBlockingWait,
    waitReturned,
    dispose: () => {
      disposed = true
      for (const release of gaps) release()
      gaps.clear()
      offMessage()
      for (const t of timers) clearTimeout(t)
      timers.clear()
    },
  }
}
