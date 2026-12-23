/**
 * Wait adapter of `inbox_wait` (docs/design/tool-call-detach.md, section 5.1).
 *
 * At the detach threshold the blocking `waitForMessages` is released without
 * consuming anything; this adapter takes over. It listens to `session:message`
 * on the session event bus for the CALLER of the job, and settles the job on
 * the first message that matches the tool's filter. The report names the
 * message and does not consume or ack it: the message is delivered by its own
 * path (a turn, a steer, or the inbox).
 *
 * When the bus emits `session:message` (sessions.ts `emitSessionMessage`): at
 * arrival for a message handed to a waiter, parked in an inbox (`fyi`,
 * external rows, terminals) or queued behind a busy turn (`enqueuePrompt`); at
 * delivery for a steer, which is stamped `delivered` and emitted once; and
 * again at delivery for everything else. The adapter reacts to whichever edge
 * comes first; the job settles once.
 *
 * `fyi` never wakes a detached wait, whatever the filter (the blocking wait
 * does take a matching `fyi`).
 */

import type { WaitDetachAdapter, ToolJobHandle } from "../tool-jobs/wait-adapters.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry } from "../sessions/contract.js"
import { matchesMessageFilter, type MessageFilter, type MessageKind, type SessionMessage } from "./session-message.js"

/** `wakeAfterMs` bounds: 1 second to 24 hours. */
export const INBOX_WAKE_AFTER_MIN_MS = 1_000
export const INBOX_WAKE_AFTER_MAX_MS = 86_400_000

/** Max characters of the message text quoted in a report. */
export const INBOX_REPORT_EXCERPT_CHARS = 240

export interface InboxWaitArgs {
  from?: "children" | string[]
  kind?: MessageKind[]
  correlationId?: string
  wakeAfterMs?: number
}

type TextResult = { content: Array<{ type: "text"; text: string }> }

const textResult = (body: Record<string, unknown>): TextResult => ({
  content: [{ type: "text", text: JSON.stringify({ ok: true, ...body }) }],
})

/** The filter of an `inbox_wait` call. */
export function inboxFilterOf(input: Pick<InboxWaitArgs, "from" | "kind" | "correlationId">): MessageFilter {
  return {
    ...(input.from ? { from: input.from } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
  }
}

/** Children of `sessionId` still working, so a supervising loop knows when to stop. */
export function pendingChildrenOf(registry: Pick<SessionsRegistry, "list">, sessionId: string): string[] {
  return registry
    .list()
    .filter(
      d => d.parentSessionId === sessionId && (d.status === "starting" || (d.status === "running" && d.busy === true)),
    )
    .map(d => d.id)
}

function excerptOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > INBOX_REPORT_EXCERPT_CHARS ? `${flat.slice(0, INBOX_REPORT_EXCERPT_CHARS)}...` : flat
}

function reportOf(msg: SessionMessage, pendingChildren: string[]): TextResult {
  return textResult({
    messages: [
      {
        id: msg.id,
        from: msg.from,
        kind: msg.kind,
        ...(msg.correlationId ? { correlationId: msg.correlationId } : {}),
        excerpt: excerptOf(msg.text),
      },
    ],
    timedOut: false,
    pendingChildren,
    note:
      "A message matching your filter arrived. It is NOT consumed or acked by this report: it is delivered " +
      "separately (as a turn, or in your inbox). Do not handle it twice; read it when it is delivered, or with inbox_list.",
  })
}

export interface InboxWaitAdapterDeps {
  registry: Pick<SessionsRegistry, "list" | "findReceivedMessage">
  sessionEvents: Pick<SessionEventBus, "on">
}

/**
 * Process-level dependencies only: the caller is always `job.callerSessionId`
 * (adapters are registered again on each MCP connection, the last wins).
 */
export function createInboxWaitAdapter(deps: InboxWaitAdapterDeps): WaitDetachAdapter<InboxWaitArgs> {
  const { registry, sessionEvents } = deps
  const armed = new Map<string, () => void>()

  const disarm = (jobId: string): void => {
    const off = armed.get(jobId)
    if (!off) return
    armed.delete(jobId)
    off()
  }

  return {
    async subscribe(args, job: ToolJobHandle) {
      // Synchronous from here to the end of the arming: no await before the listener is live.
      disarm(job.jobId)
      const filter = inboxFilterOf(args)
      const offBus = sessionEvents.on("session:message", ev => {
        // The caller is read live: a restart moves the job to the successor row.
        const callerId = job.callerSessionId
        if (ev.sessionId !== callerId || ev.urgency === "fyi") return
        const msg = registry.findReceivedMessage(callerId, ev.messageId)
        if (!msg || msg.urgency === "fyi" || !matchesMessageFilter(msg, filter)) return
        // Settle once: stop listening at the first match, without waiting for `unsubscribe`.
        disarm(job.jobId)
        job.settle(reportOf(msg, pendingChildrenOf(registry, callerId)))
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      if (args.wakeAfterMs !== undefined) {
        timer = setTimeout(() => {
          const pending = pendingChildrenOf(registry, job.callerSessionId)
          job.timeOut(
            pending.length > 0
              ? `inbox_wait: no matching message after ${args.wakeAfterMs} ms. Children still working: ${pending.join(", ")}.`
              : `inbox_wait: no matching message after ${args.wakeAfterMs} ms. No child is still working.`,
          )
        }, args.wakeAfterMs)
        timer.unref?.()
      }
      armed.set(job.jobId, () => {
        offBus()
        if (timer !== undefined) clearTimeout(timer)
      })
    },
    async unsubscribe(job: ToolJobHandle) {
      disarm(job.jobId)
    },
  }
}
