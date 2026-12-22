/**
 * The real {@link ReportDeliveryPort}: report delivery over the sessions
 * registry (docs/design/tool-call-detach.md, section 2.5).
 *
 * `deliver` goes through `enqueuePrompt` (never `sendMessage`), so a dead or
 * idle-reaped session is resumed. The pending-question hooks read the live
 * descriptor and the session event bus; the report module holds a batch while
 * `hasPendingQuestion` is true and flushes it on `onQuestionResolved`.
 */

import type { QueuedPrompt } from "../sessions/prompt-queue.js"
import type { ReportDeliverOptions, ReportDeliveryPort } from "./types.js"

/** The slice of the sessions registry the port reads. */
export interface DeliveryPortRegistry {
  enqueuePrompt(
    id: string,
    message: unknown,
    opts?: {
      source?: string
      queue?: boolean
      coalesceKey?: string
      merge?: (existing: QueuedPrompt) => {
        message: string
        digest: { entries: never[]; omitted: number }
      }
    },
  ): Promise<unknown>
  get(id: string): { status?: string; awaitingInput?: boolean; awaitingQuestion?: unknown } | undefined
}

/** The slice of the session event bus the port subscribes to. */
export interface DeliveryPortEvents {
  onAny(handler: (ev: { type: string; sessionId?: string; awaitingInput?: boolean }) => void): () => void
}

const isLive = (status: string | undefined): boolean => status === "running" || status === "starting"

export function createReportDeliveryPort(
  registry: DeliveryPortRegistry,
  events: DeliveryPortEvents,
): ReportDeliveryPort {
  const hasPendingQuestion = (sessionId: string): boolean => {
    const d = registry.get(sessionId)
    return d !== undefined && isLive(d.status) && d.awaitingInput === true && d.awaitingQuestion !== undefined
  }
  return {
    async deliver(sessionId: string, text: string, opts: ReportDeliverOptions): Promise<void> {
      await registry.enqueuePrompt(sessionId, text, {
        source: opts.source,
        queue: opts.queue,
        coalesceKey: opts.coalesceKey,
        merge: existing => ({
          message: opts.merge(typeof existing.message === "string" ? existing.message : undefined, text),
          digest: { entries: [], omitted: 0 },
        }),
      })
    },
    hasPendingQuestion,
    onQuestionResolved(listener) {
      return events.onAny(ev => {
        if (ev.sessionId === undefined) return
        switch (ev.type) {
          case "session:awaiting-question-answered":
          case "session:turn-start":
          case "session:exited":
          case "session:reaped":
            break
          case "session:awaiting-input-flagged":
            if (ev.awaitingInput !== false) return
            break
          default:
            return
        }
        // Only a real resolution: the question is gone (or the session is).
        if (!hasPendingQuestion(ev.sessionId)) listener(ev.sessionId)
      })
    },
  }
}
