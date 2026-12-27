/**
 * A per-session observer — the pluggable seam behind the runtime's transcript
 * tap. `sessions.ts` drives one observer per turn (prompt in, each stream event,
 * the turn-boundary usage snapshot, close). The transcript writer is the first
 * and, today, only member; additional observers (e.g. a Langfuse session tracer)
 * attach without touching the turn loop.
 *
 * The method set is exactly the subset of `TranscriptWriter` the session loop
 * calls, so `TranscriptWriter` IS a `SessionObserver` (see transcript-writer.ts).
 */

import type { AgentStreamEvent } from "./types.js"
import type {
  GenerationUsage,
  SessionUsage,
} from "../accounts/usage.js"
import type { SessionDescriptor } from "./descriptor.js"
import type { MessageKind, MessageUrgency, SessionMessage } from "../messaging/session-message.js"

/** The sender-side trace of a typed message (`session-message-sent`). */
export interface SessionMessageSentRecord {
  messageId: string
  to: string
  kind: MessageKind
  urgency: MessageUrgency
  /** The declared reply address the sender attached, when any. */
  replyAddress?: string
  /** The message body the sender wrote, so a viewer can show what was sent
   *  without reading the recipient's transcript (which a recipient that is
   *  not a daemon session, or a scoped link, cannot offer). The transcript
   *  writer bounds it (`SENT_MESSAGE_TEXT_MAX` in transcript-writer.ts). */
  text?: string
}

/** Descriptive metadata attached to a session's observability trace. Every
 *  field is optional; absent fields are omitted downstream, never synthesized
 *  as `"unknown"`. */
export interface SessionTraceMetadata {
  /** Raw source label as written on the descriptor (`"ci:pr-review"`,
   *  `"sandbox:..."`, `"review"`, …). Convention, not a persisted new field. */
  readonly origin?: string
  readonly harness?: string
  readonly model?: string
  /** Billing account (`SessionDescriptor.accessProfile.profileRef`). */
  readonly profileRef?: string
  readonly parentSessionId?: string
}

export interface SessionObserver {
  /** Record the outgoing message that opens a new turn. `opts.source`, when
   *  set, is the prompt's provenance — `agent:<sessionId>` for a prompt
   *  injected by another session (`agent_prompt` from a supervisor), absent
   *  for a human operator — so a transcript view can attribute the turn to
   *  its real author instead of "you". `opts.messages`, when set, marks a
   *  typed-message turn: the writer records one `session-message` per
   *  message instead of a `user-prompt`. */
  recordPrompt(
    sessionId: string,
    message: unknown,
    opts?: { source?: string; system?: string; messages?: readonly SessionMessage[] },
  ): void
  /** Record, in the SENDER's transcript, that it sent a typed message.
   *  Optional — observers without a transcript of their own skip it. */
  recordSessionMessageSent?(sessionId: string, record: SessionMessageSentRecord): void
  /** Record a typed message delivered into `sessionId`'s context OUTSIDE a
   *  turn prompt (e.g. as an `inbox_wait` result) — a standalone
   *  `session-message` record. Optional, like `recordSessionMessageSent`. */
  recordSessionMessage?(sessionId: string, message: SessionMessage): void
  /** Record one structured stream event (text-delta, tool-call, usage_update, …). */
  recordEvent(sessionId: string, evt: AgentStreamEvent): void
  /** Record the durable turn-boundary / exit usage snapshot. */
  recordUsageSnapshot(sessionId: string, usage: SessionUsage, descriptor?: SessionDescriptor): void
  /** Record the model generations the harness reported, one
   *  `kind: "usage_generation"` record per native id (`id` is the dedupe
   *  key, so a reader that re-reports its journal every few seconds writes
   *  nothing twice). Optional — an observer with no per-generation view
   *  skips it. */
  recordUsageGeneration?(sessionId: string, generations: readonly GenerationUsage[]): void
  /** Attach descriptive metadata (origin, harness, model, account, parent
   *  session) to this session's trace. Optional — observers without a trace
   *  skip it. Called before the session's first prompt. */
  setSessionMetadata?(sessionId: string, meta: SessionTraceMetadata): void
  /** Resolve once everything recorded so far for `sessionId` is readable
   *  from the observer's durable store — without closing the stream. Lets a
   *  reader (a checkpoint) see the turn that just ended. Optional: an
   *  observer with no read-back store has nothing to flush. */
  drain?(sessionId: string): Promise<void>
  /** Flush and close this session's stream. Idempotent, fire-and-forget. */
  close(sessionId: string): Promise<void>
  /** Close every open session stream (synchronous shutdown path). */
  closeAll(): Promise<void>
}

/**
 * Fan a `SessionObserver` out over many. Each `record*` call is forwarded to
 * every member in order; `close`/`closeAll` await all members.
 *
 * Every individual member call is isolated in try/catch so one throwing observer
 * can neither break its siblings nor propagate into the turn loop — the
 * transcript writer is effectively infallible today, but a future network-backed
 * observer (a Langfuse sink) must never be able to throw a turn. Failures are
 * swallowed here (no logging dependency at this layer); observers that need
 * visibility into their own failures own that internally.
 */
export function composeSessionObservers(
  observers: readonly SessionObserver[],
): SessionObserver {
  const forEachSafe = (fn: (o: SessionObserver) => void): void => {
    for (const o of observers) {
      try {
        fn(o)
      } catch {
        // isolate: a failing observer must not break siblings or the turn loop
      }
    }
  }

  const closeSafe = async (fn: (o: SessionObserver) => Promise<void>): Promise<void> => {
    await Promise.all(
      observers.map(async (o) => {
        try {
          await fn(o)
        } catch {
          // isolate close failures too — shutdown must not hang or throw
        }
      }),
    )
  }

  return {
    recordPrompt(sessionId, message, opts) {
      forEachSafe((o) => o.recordPrompt(sessionId, message, opts))
    },
    recordEvent(sessionId, evt) {
      forEachSafe((o) => o.recordEvent(sessionId, evt))
    },
    recordSessionMessageSent(sessionId, record) {
      forEachSafe((o) => o.recordSessionMessageSent?.(sessionId, record))
    },
    recordSessionMessage(sessionId, message) {
      forEachSafe((o) => o.recordSessionMessage?.(sessionId, message))
    },
    recordUsageSnapshot(sessionId, usage, descriptor) {
      forEachSafe((o) => o.recordUsageSnapshot(sessionId, usage, descriptor))
    },
    recordUsageGeneration(sessionId, generations) {
      forEachSafe((o) => o.recordUsageGeneration?.(sessionId, generations))
    },
    setSessionMetadata(sessionId, meta) {
      forEachSafe((o) => o.setSessionMetadata?.(sessionId, meta))
    },
    async drain(sessionId) {
      await closeSafe(async (o) => {
        await o.drain?.(sessionId)
      })
    },
    async close(sessionId) {
      await closeSafe((o) => o.close(sessionId))
    },
    async closeAll() {
      await closeSafe((o) => o.closeAll())
    },
  }
}

/**
 * Wrap a `SessionObserver` so `record*` calls only reach `inner` for session
 * ids `shouldObserve` accepts — e.g. an opt-in Langfuse tracer that should
 * only see sessions that asked to be traced. `close`/`closeAll` always
 * forward: cleanup is idempotent and must run regardless of opt-in state so
 * the inner observer never leaks a per-session resource.
 *
 * Each forwarded call is isolated in try/catch, same as
 * `composeSessionObservers` — a throwing inner observer must not break the
 * turn loop.
 */
export function filterSessionObserver(
  inner: SessionObserver,
  shouldObserve: (sessionId: string) => boolean,
): SessionObserver {
  return {
    recordPrompt(sessionId, message, opts) {
      if (!shouldObserve(sessionId)) return
      try {
        inner.recordPrompt(sessionId, message, opts)
      } catch {
        // isolate: a failing observer must not break the turn loop
      }
    },
    recordEvent(sessionId, evt) {
      if (!shouldObserve(sessionId)) return
      try {
        inner.recordEvent(sessionId, evt)
      } catch {
        // isolate: a failing observer must not break the turn loop
      }
    },
    recordSessionMessageSent(sessionId, record) {
      if (!shouldObserve(sessionId)) return
      try {
        inner.recordSessionMessageSent?.(sessionId, record)
      } catch {
        // isolate: a failing observer must not break the turn loop
      }
    },
    recordSessionMessage(sessionId, message) {
      if (!shouldObserve(sessionId)) return
      try {
        inner.recordSessionMessage?.(sessionId, message)
      } catch {
        // isolate: a failing observer must not break the turn loop
      }
    },
    recordUsageSnapshot(sessionId, usage, descriptor) {
      if (!shouldObserve(sessionId)) return
      try {
        inner.recordUsageSnapshot(sessionId, usage, descriptor)
      } catch {
        // isolate: a failing observer must not break the turn loop
      }
    },
    recordUsageGeneration(sessionId, generations) {
      if (!shouldObserve(sessionId)) return
      try {
        inner.recordUsageGeneration?.(sessionId, generations)
      } catch {
        // isolate: a failing observer must not break the turn loop
      }
    },
    setSessionMetadata(sessionId, meta) {
      if (!shouldObserve(sessionId)) return
      try {
        inner.setSessionMetadata?.(sessionId, meta)
      } catch {
        // isolate: a failing observer must not break the turn loop
      }
    },
    async drain(sessionId) {
      if (!shouldObserve(sessionId)) return
      try {
        await inner.drain?.(sessionId)
      } catch {
        // isolate: a failing observer must not break the checkpoint
      }
    },
    async close(sessionId) {
      try {
        await inner.close(sessionId)
      } catch {
        // isolate close failures too — shutdown must not hang or throw
      }
    },
    async closeAll() {
      try {
        await inner.closeAll()
      } catch {
        // isolate close failures too — shutdown must not hang or throw
      }
    },
  }
}
