/**
 * Supervisor notification (crash-detect PR-4, generalized by `notifyParent`).
 *
 * A crashed agent-cli session already gets discovered and marked by the
 * crash-detect sweep (`crash-reaper.ts`, PR-1) — `markCrashed` flips the row
 * to `status:"error"`/`endedReason:"crashed"` and emits `session:exited`.
 * But nothing tells the SUPERVISOR (the session that spawned it, if any):
 * the parent's own transcript never mentions the death, and it has no
 * reason to poll for it.
 *
 * This module hangs a small subscriber off the session event bus and, for the
 * events a child opted into via `notifyParent` (`turn-end`, `awaiting-input`,
 * `exited`; `exited` is the unexpected-death set and stays implied whenever
 * the list is non-empty), delivers a compact in-band notice to the child's
 * parent. `notifyParentOnCrash` remains the legacy crash-only spelling.
 *
 * A child stopped by its cost cap (`cost-cap-exceeded`) is always reported,
 * opted in or not, with the total spent and how to raise the cap.
 *
 * The delivery itself never interrupts a busy parent: `enqueuePrompt`/
 * `sendPrompt` reject a busy session unless `interrupt:true`, and
 * `interrupt` cancels the parent's in-flight turn — an automatic notice earns
 * neither. So the notice travels as a daemon-attested typed message
 * (`relation:"system"`, `urgency:"next-turn"`) through
 * `registry.sendMessage`:
 *   - parent alive (`running`/`starting`) AND idle (`!busy`) → delivered as
 *     its own turn now (no `interrupt`).
 *   - parent alive AND busy → the notice is parked as its own item in the
 *     parent's prompt queue (`enqueuePrompt({queue:true})`) and drained as a
 *     SEPARATE turn when the current one ends.
 *   - parent missing/dead, no `parentSessionId`, or the child didn't opt in
 *     → no-op. The external webhook path (`notifyUrl`) is independent.
 */

import type { SessionDescriptor } from "../sessions/types.js"
import type { NotifyParentEvent } from "../sessions/notify-parent.js"
import { formatCostCapNotice } from "../sessions/cost-cap.js"
import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import {
  buildSessionErrorDetail,
  formatSessionErrorDetail,
  HARNESS_GAVE_NO_REASON,
  redactErrorText,
} from "../lifecycle/error-detail.js"
import type {
  SessionAwaitingInputEvent,
  SessionEventBus,
  SessionExitedEvent,
  SessionTurnEndEvent,
} from "../sessions/event-bus.js"

/** The slice of the sessions registry this subscriber needs. Structural so
 *  the wiring is a pure, unit-testable function decoupled from the full
 *  registry surface — same shape as `crash-reaper.ts`'s `CrashReaperRegistry`. */
export interface SupervisorNotifyRegistry {
  get(id: string): SessionDescriptor | undefined
  // Return is ignored here (delivery is fire-and-forget) — kept as
  // `Promise<unknown>` so the full `SessionsRegistry` (whose `sendMessage`
  // resolves a `SendMessageResult`) satisfies this structural slice.
  sendMessage(
    msg: SessionMessage,
    opts?: { source?: string; origin?: string },
  ): Promise<unknown>
}

/** The events this child opted into. `notifyParentOnCrash` is the legacy
 *  crash-only spelling; `notifyParent` is authoritative when present. */
function subscribedEvents(child: SessionDescriptor): ReadonlySet<NotifyParentEvent> {
  if (child.notifyParent) return new Set(child.notifyParent)
  return new Set<NotifyParentEvent>(child.notifyParentOnCrash ? ["exited"] : [])
}

/** True iff this exit is the unexpected-death set this module reacts to —
 *  a genuine crash, not an operator kill / natural exit / idle-reap. */
function isUnexpectedDeath(ev: SessionExitedEvent): boolean {
  return ev.status === "error" || ev.reason === "crashed"
}

const HEADING_OR_FENCE = /^(#{1,6}(\s|$)|```|~~~)/

const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx)$/i

/** Sentences of one line. A sentence ends at . ! or ? (then any closing
 *  quotes, brackets, backticks or asterisks) followed by white space or the
 *  end, so "src/a.ts" and "v1.2.3" never split it. The dot of a common
 *  abbreviation (e.g., i.e., etc., vs., cf., approx.) ends one only when the
 *  next word starts with a capital. */
function sentencesOf(line: string): string[] {
  const out: string[] = []
  let start = 0
  for (const m of line.matchAll(/[.!?]+[)\]}"'`*\u201d\u2019\u00bb]*(?=\s|$)/g)) {
    const end = m.index + m[0].length
    if (m[0] === "." && ABBREVIATION.test(line.slice(start, m.index))) {
      const next = line.slice(end).trimStart()[0]
      if (next !== undefined && !/\p{Lu}/u.test(next)) continue
    }
    out.push(line.slice(start, end).trim())
    start = end
  }
  const rest = line.slice(start).trim()
  if (rest) out.push(rest)
  return out.length > 0 ? out : [line]
}

/** Cut at a word boundary, ellipsis last, never beyond `max` characters. */
function cutAtWord(text: string, max: number): string {
  const head = text.slice(0, max - 1)
  const at = head.search(/\s\S*$/)
  return `${(at > 0 ? head.slice(0, at) : head).trimEnd()}…`
}

/** The summary line of a message: its first real line (a bare markdown
 *  heading or fence is skipped when a sentence follows), whole when it fits
 *  `max`, else the whole sentences that fit, else the first sentence cut at
 *  a word boundary. */
function firstLine(text: string | undefined, max = 240): string | undefined {
  if (!text) return undefined
  const lines = text.split("\n").map(l => l.trim()).filter(l => l.length > 0)
  const line = lines.find(l => !HEADING_OR_FENCE.test(l)) ?? lines[0]
  if (!line) return undefined
  if (line.length <= max) return line
  const sentences = sentencesOf(line)
  let out = ""
  for (const sentence of sentences) {
    const next = out ? `${out} ${sentence}` : sentence
    if (next.length > max) break
    out = next
  }
  return out || cutAtWord(sentences[0] ?? line, max)
}

/** Plain-words account of what the child was doing when it died, from the
 *  descriptor alone (no transcript read). */
function describeLastStatus(child: SessionDescriptor): string {
  const turns = child.turnsCompleted ?? 0
  const state = child.busy
    ? "it was in the middle of a turn"
    : turns > 0
      ? `it was idle after finishing ${turns === 1 ? "1 turn" : `${turns} turns`}`
      : "it had not finished a turn yet"
  const at = child.lastActivityAt ? `, last activity at ${child.lastActivityAt}` : ""
  return `${state}${at}`
}

/** Compose the `[child-crashed] <label/id>: <reason> — <lastError>` notice
 *  text delivered to the parent. */
function formatCrashNotice(child: SessionDescriptor, ev: SessionExitedEvent): string {
  const who = child.label ?? child.id
  const reason = ev.reason ?? "crashed"
  const lastErrorDetail = child.lastError ? buildSessionErrorDetail(child.lastError) : undefined
  const turnDetail =
    child.lastTurnErrorDetail ??
    (child.lastTurnErrorMessage ? buildSessionErrorDetail(child.lastTurnErrorMessage) : undefined)
  const parts: string[] = []
  if (turnDetail) {
    parts.push(formatSessionErrorDetail(turnDetail))
    if (
      lastErrorDetail &&
      lastErrorDetail.message !== turnDetail.message &&
      !lastErrorDetail.message.includes(turnDetail.message) &&
      !turnDetail.message.includes(lastErrorDetail.message)
    ) {
      parts.push(formatSessionErrorDetail(lastErrorDetail))
    }
  } else if (lastErrorDetail) {
    parts.push(formatSessionErrorDetail(lastErrorDetail))
  }
  if (parts.length === 0) parts.push(HARNESS_GAVE_NO_REASON)
  const detail = ` — ${parts.join("; ")}`
  const named = child.label ? `${child.label} (session ${child.id})` : `session ${child.id}`
  return (
    `[child-crashed] ${who}: ${reason}${detail}. ` +
    `Your child ${named} died unexpectedly; ${describeLastStatus(child)}. ` +
    `It can no longer be messaged: restart it or hand its work to a new session.`
  )
}

function formatTurnEndNotice(child: SessionDescriptor, ev: SessionTurnEndEvent): string {
  const who = child.label ?? child.id
  const reason = ev.reason ?? "turn-end"
  const hasError = ev.error !== undefined || ev.errorDetail !== undefined || ev.reason === "error"
  const rawSaid =
    firstLine(ev.lastMessage) ?? (hasError ? undefined : firstLine(child.activitySummary?.text))
  const said = hasError && rawSaid ? redactErrorText(rawSaid) : rawSaid
  const flags = [
    hasError ? "error" : undefined,
    ev.empty ? "empty turn" : undefined,
    ev.silent ? "silent no-op" : undefined,
  ].filter((x): x is string => Boolean(x))
  const suffix = flags.length > 0 ? ` (${flags.join(", ")})` : ""
  const errorText = hasError
    ? ev.errorDetail
      ? formatSessionErrorDetail(ev.errorDetail)
      : ev.error !== undefined
        ? formatSessionErrorDetail(buildSessionErrorDetail(ev.error))
        : HARNESS_GAVE_NO_REASON
    : undefined
  return `[child-done] ${who}: ${reason}${suffix}${errorText ? ` — ${errorText}` : ""}${said ? ` — ${said}` : ""}`
}

function formatBlockedNotice(child: SessionDescriptor, ev: SessionAwaitingInputEvent): string {
  const who = child.label ?? child.id
  const question = firstLine(ev.question?.text)
  return `[child-blocked] ${who}: awaiting-input${question ? ` — "${question}"` : ""}`
}

/** Resolve the parent a notice goes to, or undefined when there is none /
 *  it is not alive. Guards self-parenting defensively. */
function liveParent(
  registry: SupervisorNotifyRegistry,
  child: SessionDescriptor,
): SessionDescriptor | undefined {
  const parentId = child.parentSessionId
  if (!parentId || parentId === child.id) return undefined
  const parent = registry.get(parentId)
  if (!parent) return undefined
  if (parent.status !== "running" && parent.status !== "starting") return undefined
  return parent
}

/** Deliver one notice without ever interrupting the parent. Idempotent
 *  across duplicate events: the exact notice already queued or in the inbox
 *  is never sent twice. */
function deliver(
  registry: SupervisorNotifyRegistry,
  parent: SessionDescriptor,
  child: SessionDescriptor,
  notice: string,
  kind: "report" | "blocker",
): void {
  if (parent.promptQueue?.some(p => p.message === notice)) return
  if (parent.inbox?.some(m => m.text === notice)) return
  const provenance = `child:${child.id}`
  void registry
    .sendMessage(
      createSessionMessage({
        to: parent.id,
        from: { relation: "system" },
        text: notice,
        kind,
        urgency: "next-turn",
      }),
      { source: provenance, origin: provenance },
    )
    .catch(() => {})
}

/** Wire the subscriber onto `sessionEvents`. Returns the unsubscribe fn
 *  (same contract as `SessionEventBus.on`), for symmetry with the gateway's
 *  other bus subscriptions even though nothing tears it down today. */
export function wireSupervisorNotify(opts: {
  registry: SupervisorNotifyRegistry
  sessionEvents: SessionEventBus
}): () => void {
  const { registry, sessionEvents } = opts
  const offTurnEnd = sessionEvents.on("session:turn-end", ev => {
    // A turn that ends awaiting input is covered by the awaiting-input
    // notice that follows; don't send two notices for one stop.
    if (ev.awaitingInput) return
    const child = registry.get(ev.sessionId)
    if (!child || !subscribedEvents(child).has("turn-end")) return
    const parent = liveParent(registry, child)
    if (!parent) return
    deliver(registry, parent, child, formatTurnEndNotice(child, ev), "report")
  })
  const offAwaiting = sessionEvents.on("session:awaiting-input", ev => {
    const child = registry.get(ev.sessionId)
    if (!child || !subscribedEvents(child).has("awaiting-input")) return
    const parent = liveParent(registry, child)
    if (!parent) return
    deliver(registry, parent, child, formatBlockedNotice(child, ev), "blocker")
  })
  const offExited = sessionEvents.on("session:exited", ev => {
    const child = registry.get(ev.sessionId)
    // Always told, without an opt-in: the work stopped halfway and only the
    // owner can decide to spend more.
    if (child?.endedReason === "cost-cap-exceeded") {
      const owner = liveParent(registry, child)
      if (owner) deliver(registry, owner, child, formatCostCapNotice(child), "blocker")
      return
    }
    if (!isUnexpectedDeath(ev)) return
    if (!child || !subscribedEvents(child).has("exited")) return
    const parent = liveParent(registry, child)
    if (!parent) return
    deliver(registry, parent, child, formatCrashNotice(child, ev), "blocker")
  })
  return () => {
    offTurnEnd()
    offAwaiting()
    offExited()
  }
}
