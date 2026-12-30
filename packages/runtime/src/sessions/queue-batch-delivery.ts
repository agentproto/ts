/**
 * The registry side of a grouped deliver-now (`queue-batch.ts` holds the pure
 * part): the refusals shared with the single-item verb, the one interrupt and
 * the one turn. The registry hands in its own turn primitives.
 */

import { MESSAGE_PREAMBLE, type SessionMessage } from "../messaging/session-message.js"
import {
  buildQueueBatchTurn,
  isHarnessCompacting,
  planQueueBatch,
  queueBatchOrigin,
  type QueueBatchResult,
  type QueueBatchTurn,
} from "./queue-batch.js"
import type { QueuedPrompt } from "./prompt-queue.js"
import type { SessionDescriptor } from "./types.js"

export interface BatchRuntime {
  desc: SessionDescriptor
  busy: boolean
  steerInFlight?: unknown
  activeToolCalls?: Map<string, string>
  pendingInterruptNotice?: string
  /** A grouped deliver-now waiting to drain: the ids it takes, and those it took. */
  deliverBatch?: { ids: string[]; taken: string[] }
}

export interface BatchTurnOpts {
  queueBatch: QueueBatchTurn
  messages: readonly SessionMessage[]
  promptSource?: string
  promptId?: string
  mergedPromptIds?: readonly string[]
}

export interface BatchDeps<R extends BatchRuntime> {
  holdsPrompts: (rt: R) => boolean
  interrupt: (rt: R, firstId: string, origin: string) => Promise<void>
  dispatch: (rt: R) => void
  runTurn: (rt: R, content: unknown, opts: BatchTurnOpts) => Promise<void>
  emitMessage: (message: SessionMessage) => void
  removeFromInbox: (rt: R, ids: Set<string>) => void
}

export function createQueueBatchDelivery<R extends BatchRuntime>(deps: BatchDeps<R>) {
  /** Both deliver-now verbs refuse here, leaving the queue as it is. */
  const assertDeliverable = (rt: R): void => {
    if (deps.holdsPrompts(rt) || isHarnessCompacting(rt.busy, rt.activeToolCalls)) {
      throw new Error("Session is compacting or dispatching a prompt. The item remains queued.")
    }
    if (rt.deliverBatch || rt.steerInFlight) {
      throw new Error("Session is already delivering a prompt. The item remains queued.")
    }
  }

  const runTurn = async (rt: R, items: readonly QueuedPrompt[]): Promise<void> => {
    const at = new Date().toISOString()
    const turn = buildQueueBatchTurn(items, { via: "turn", at, turnSeq: (rt.desc.turnsCompleted ?? 0) + 1 })
    for (const m of turn.envelopes) deps.emitMessage(m)
    deps.removeFromInbox(rt, new Set(turn.envelopes.map(m => m.id)))
    let content = turn.content
    // Blocks have no text slot for the string-only decorations: lead with them.
    if (Array.isArray(content)) {
      const teach = turn.envelopes.length > 0 && !rt.desc.messagePreambleSent
      const lead = [rt.pendingInterruptNotice, teach ? MESSAGE_PREAMBLE : undefined].filter(Boolean)
      rt.pendingInterruptNotice = undefined
      if (teach) rt.desc.messagePreambleSent = true
      if (lead.length) content = [{ type: "text", text: lead.join("\n\n") }, ...content]
    }
    const [promptId, ...mergedPromptIds] = items.filter(p => !p.envelope).map(p => p.id)
    await deps.runTurn(rt, content, {
      queueBatch: turn,
      messages: turn.envelopes,
      ...(turn.source ? { promptSource: turn.source } : {}),
      ...(promptId ? { promptId, mergedPromptIds } : {}),
    })
  }

  const deliver = async (rt: R, queueIds: readonly string[]): Promise<QueueBatchResult> => {
    assertDeliverable(rt)
    const plan = planQueueBatch(rt.desc.promptQueue ?? [], queueIds)
    const { remaining, gone } = plan
    if (!plan.batch.length) return { delivered: [], remaining, gone, interrupted: false }
    const forced = (rt.deliverBatch = { ids: plan.batch.map(p => p.id), taken: [] as string[] })
    const wasBusy = rt.busy
    try {
      if (wasBusy) await deps.interrupt(rt, forced.ids[0]!, queueBatchOrigin(plan.batch))
      // Idle, or an autonomous turn whose cancel drains nothing by itself.
      if (!rt.busy && rt.deliverBatch) deps.dispatch(rt)
    } finally {
      rt.deliverBatch = undefined
    }
    const left = forced.ids.filter(q => !forced.taken.includes(q) && rt.desc.promptQueue?.some(p => p.id === q))
    return {
      delivered: forced.taken,
      remaining: [...remaining, ...left.map(id => ({ id, reason: "not_dispatched" as const }))],
      gone,
      interrupted: wasBusy,
    }
  }

  return { assertDeliverable, runTurn, deliver }
}
