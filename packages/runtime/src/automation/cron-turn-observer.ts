/**
 * Production `CronTurnObserver`: follows a cron-spawned session until its
 * first turn ends, then classifies the real outcome for the run ledger.
 *
 * Reuses the SAME blocking-wait core every other "wait for turn-end" caller
 * uses — `monitorSessionWait` (`orchestration-tools.ts`), the shared service
 * behind `session_monitor`, `GET /sessions/:id/wait`, and
 * `agentproto sessions wait --until turn-end`. No new polling loop.
 *
 * Classification (matches `cron-scheduler.ts`'s outcome vocabulary):
 *   - timedOut                        → "timeout"
 *   - exited before a completed turn  → "errored" (reason "stopped" when the
 *     operator killed the session: deliberate, not a job failure)
 *   - awaiting-input mid-turn         → "errored" (a job stuck on a
 *     permission prompt / question is NOT productive — nobody will answer it)
 *   - turn-end reason "error"         → "errored"
 *   - turn-end `empty` or 0 tokens    → "empty"
 *   - anything else                   → "produced"
 *
 * Output tokens are read off the descriptor (`tokensOut`) once the turn ends;
 * absent when the adapter doesn't report them (honest, not zero-filled).
 */

import { monitorSessionWait } from "../orchestration/orchestration-tools.js"
import type { EventRing } from "../event-ring.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { CronTurnObservation, CronTurnObserver } from "./cron-scheduler.js"
import { DECLARED_FAILURE_REASON, declaredFailureHostOf } from "./declared-failure.js"

export function createSessionTurnObserver(deps: {
  registry: SessionsRegistry
  sessionEvents: SessionEventBus
  eventRing: EventRing
}): CronTurnObserver {
  const { registry, sessionEvents, eventRing } = deps

  const observe: CronTurnObserver = async ({ sessionId, timeoutMs }): Promise<CronTurnObservation> => {
    const startedMs = Date.now()
    // `since: 0` lets the ring replay a turn-end that already fired before
    // this wait subscribed (a very fast first turn); the session id is brand
    // new, so the only matching events are its own.
    const result = await monitorSessionWait({
      registry,
      sessionEvents,
      eventRing,
      sessionIds: [sessionId],
      event: "any",
      timeoutMs,
      since: 0,
    })
    const durationMs = Date.now() - startedMs
    const desc = registry.get(sessionId)
    const tokensOut = typeof desc?.tokensOut === "number" ? desc.tokensOut : undefined
    const tokenField = tokensOut !== undefined ? { tokensOut } : {}

    if (result.timedOut) {
      return { outcome: "timeout", durationMs }
    }
    if (result.event === "exited") {
      // Only the explicit operator reason marks a deliberate stop: many
      // automatic teardowns also end with status "killed" (cost cap, context
      // hard stop, daemon restart, …), and those are real job failures. See
      // `lifecycle/end-reason.ts`.
      const endReason = desc?.endedReason ?? desc?.outcome?.termination?.reason
      const stoppedByOperator = endReason === "operator-stopped"
      return {
        outcome: "errored",
        ...tokenField,
        durationMs,
        ...(stoppedByOperator
          ? { reason: "stopped", error: "stopped by the operator before completing a turn" }
          : { error: `session ${result.status ?? "exited"} before completing a turn` }),
      }
    }
    // A first turn that parked on a permission prompt / question is not
    // productive: nobody is watching a cron-spawned session to answer it, so
    // the run is stuck. Treat it as an error (with the question text when the
    // harness supplied one) rather than a green "produced".
    if (result.event === "awaiting-input") {
      return {
        outcome: "errored",
        ...tokenField,
        durationMs,
        reason: "awaiting-input",
        error: result.question?.text
          ? `blocked awaiting input: ${result.question.text}`
          : "blocked awaiting input",
      }
    }
    if (result.reason === "error") {
      return {
        outcome: "errored",
        ...tokenField,
        durationMs,
        reason: result.reason,
        ...(result.error ? { error: result.error } : {}),
      }
    }
    if (result.empty || tokensOut === 0) {
      return { outcome: "empty", ...tokenField, durationMs }
    }
    return { outcome: "produced", ...tokenField, durationMs }
  }

  // A run whose session declared a failure (`message_parent`, kind "blocker")
  // is an error whatever the turn looked like: a clean turn end must not read
  // as `produced`. An operator stop stays a stop. The text is the declaration
  // itself, never a guess from the agent's output.
  return async input => {
    const obs = await observe(input)
    const declared = declaredFailureHostOf(registry)?.read(input.sessionId)
    if (!declared || obs.reason === "stopped") return obs
    return { ...obs, outcome: "errored", reason: DECLARED_FAILURE_REASON, error: declared.text }
  }
}
