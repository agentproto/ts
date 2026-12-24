import type { RuntimeEvents } from "../events.js"
import type { SessionEventBus } from "./event-bus.js"

/**
 * Forward the session and approval lifecycle from the internal session event
 * bus onto the runtime bus that backs `GET /events`, as `session.created`,
 * `session.state`, `session.ended`, `session.updated`, `session.reordered`,
 * `approval.requested`, `approval.resolved`, `permission.requested` and
 * `permission.resolved` frames (see `events.ts`). The session bus stays the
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
    // Sourced from the turn itself, so every route that starts one is covered.
    bus.on("session:turn-start", ev => {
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
    // The event only carries fields now set on the descriptor, so an absent
    // title/label/slug is sent as null (cleared) to drop the old value.
    bus.on("session:renamed", ev => {
      events.emit({
        type: "session.updated",
        at: ev.ts,
        sessionId: ev.sessionId,
        patch: {
          title: ev.title ?? null,
          label: ev.label ?? null,
          slug: ev.slug ?? null,
          ...(ev.renamedByUser !== undefined ? { renamedByUser: ev.renamedByUser } : {}),
        },
      })
    }),
    bus.on("session:pinned-changed", ev => {
      events.emit({
        type: "session.updated",
        at: ev.ts,
        sessionId: ev.sessionId,
        patch: { pinned: ev.pinned },
      })
    }),
    // No boolean on this event: it only fires when the session starts waiting.
    bus.on("session:awaiting-input", ev => {
      events.emit({
        type: "session.updated",
        at: ev.ts,
        sessionId: ev.sessionId,
        patch: { awaitingInput: true },
      })
    }),
    // Never copy `reason` or `question`: only the flag is a list row field.
    bus.on("session:awaiting-input-flagged", ev => {
      events.emit({
        type: "session.updated",
        at: ev.ts,
        sessionId: ev.sessionId,
        patch: { awaitingInput: ev.awaitingInput },
      })
    }),
    // Answering a structured question clears the flag with no turn start, so
    // the row changes without a later session.state frame. Copy no answer text.
    bus.on("session:awaiting-question-answered", ev => {
      events.emit({
        type: "session.updated",
        at: ev.ts,
        sessionId: ev.sessionId,
        patch: { awaitingInput: false },
      })
    }),
    // No row field of the list patch changes here; an empty patch tells the
    // client to read that one row.
    bus.on("session:resumed", ev => {
      events.emit({
        type: "session.updated",
        at: ev.ts,
        sessionId: ev.sessionId,
        patch: {},
      })
    }),
    // `ev.ids` is the requested order, possibly a subset: pinned sessions not
    // listed keep their relative order after the listed ones. Re-read
    // `GET /sessions` for the full pinned order.
    bus.on("session:pinned-reordered", ev => {
      events.emit({ type: "session.reordered", at: ev.ts, ids: ev.ids })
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
    // No request text or raw tool input: the client reads
    // `GET /permissions?sessionId=` once for the pending rows.
    bus.on("session:permission-request", ev => {
      events.emit({
        type: "permission.requested",
        at: ev.ts,
        permissionId: ev.permissionId,
        sessionId: ev.sessionId,
        ...(ev.toolName ? { toolName: ev.toolName } : {}),
        ...(ev.resolvedToolName ? { resolvedToolName: ev.resolvedToolName } : {}),
        ...(ev.declaredToolName ? { declaredToolName: ev.declaredToolName } : {}),
      })
    }),
    bus.on("session:permission-resolved", ev => {
      events.emit({
        type: "permission.resolved",
        at: ev.ts,
        permissionId: ev.permissionId,
        sessionId: ev.sessionId,
        decision: ev.decision,
      })
      // Approve/deny of a parked permission (and an answered multi-field
      // question) deletes `awaitingInput`. A teardown cancellation only clears
      // `awaitingPermission`, so it gets no row patch.
      if (ev.decision !== "cancelled") {
        events.emit({
          type: "session.updated",
          at: ev.ts,
          sessionId: ev.sessionId,
          patch: { awaitingInput: false },
        })
      }
    }),
  ]
  return () => {
    for (const off of offs) off()
  }
}
