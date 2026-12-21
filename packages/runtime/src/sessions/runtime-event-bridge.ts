import type { RuntimeEvents } from "../events.js"
import type { SessionEventBus } from "./event-bus.js"

/**
 * Forward the session and approval lifecycle from the internal session event
 * bus onto the runtime bus that backs `GET /events`, as `session.created`,
 * `session.state`, `session.ended`, `approval.requested` and
 * `approval.resolved` frames (see `events.ts`). The session bus stays the
 * single source: this only maps a handful of its events to minimal frames.
 * Returns the unsubscribe function.
 */
export function bridgeSessionEvents(bus: SessionEventBus, events: RuntimeEvents): () => void {
  const offs = [
    bus.on("session:spawned", ev => {
      events.emit({
        type: "session.created",
        at: ev.ts,
        sessionId: ev.sessionId,
        ...(ev.parentSessionId ? { parentSessionId: ev.parentSessionId } : {}),
        ...(ev.label ? { label: ev.label } : {}),
      })
    }),
    // A queued prompt waits behind the running turn: no state change yet.
    bus.on("session:prompt", ev => {
      if (ev.queued) return
      events.emit({ type: "session.state", at: ev.ts, sessionId: ev.sessionId, busy: true })
    }),
    bus.on("session:turn-end", ev => {
      events.emit({
        type: "session.state",
        at: ev.ts,
        sessionId: ev.sessionId,
        busy: false,
        awaitingInput: ev.awaitingInput,
      })
    }),
    bus.on("session:exited", ev => {
      events.emit({
        type: "session.ended",
        at: ev.ts,
        sessionId: ev.sessionId,
        status: ev.status,
        ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
        ...(ev.reason ? { reason: ev.reason } : {}),
      })
    }),
    bus.on("approval:requested", ev => {
      events.emit({
        type: "approval.requested",
        at: ev.ts,
        approvalId: ev.approvalId,
        kind: ev.kind,
        ...(ev.taskId ? { taskId: ev.taskId } : {}),
      })
    }),
    bus.on("approval:decided", ev => {
      events.emit({
        type: "approval.resolved",
        at: ev.ts,
        approvalId: ev.approvalId,
        outcome: ev.decision,
        ...(ev.taskId ? { taskId: ev.taskId } : {}),
      })
    }),
    bus.on("approval:expired", ev => {
      events.emit({
        type: "approval.resolved",
        at: ev.ts,
        approvalId: ev.approvalId,
        outcome: "expired",
        ...(ev.taskId ? { taskId: ev.taskId } : {}),
      })
    }),
    bus.on("approval:cancelled", ev => {
      events.emit({
        type: "approval.resolved",
        at: ev.ts,
        approvalId: ev.approvalId,
        outcome: "cancelled",
        ...(ev.taskId ? { taskId: ev.taskId } : {}),
      })
    }),
  ]
  return () => {
    for (const off of offs) off()
  }
}
