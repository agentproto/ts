import { describe, expect, it } from "vitest"

import { createRuntimeEvents, type RuntimeEvent } from "../../events.js"
import { createSessionEventBus } from "../event-bus.js"
import { bridgeSessionEvents } from "../runtime-event-bridge.js"

function setup() {
  const bus = createSessionEventBus()
  const events = createRuntimeEvents()
  const seen: RuntimeEvent[] = []
  events.onAny(ev => seen.push(ev))
  const off = bridgeSessionEvents(bus, events)
  return { bus, seen, off }
}

const ts = "2026-12-21T10:00:00.000Z"

describe("bridgeSessionEvents", () => {
  it("maps spawn, busy/idle and exit to session.* frames with minimal fields", () => {
    const { bus, seen } = setup()
    bus.emit({ type: "session:spawned", sessionId: "s1", parentSessionId: "p", label: "L", depth: 1, ts })
    bus.emit({ type: "session:prompt", sessionId: "s1", caller: "operator", queued: false, ts })
    bus.emit({ type: "session:turn-end", sessionId: "s1", awaitingInput: true, ts })
    bus.emit({ type: "session:exited", sessionId: "s1", status: "exited", exitCode: 0, ts })
    expect(seen).toEqual([
      { type: "session.created", at: ts, sessionId: "s1", parentSessionId: "p", label: "L" },
      { type: "session.state", at: ts, sessionId: "s1", busy: true },
      { type: "session.state", at: ts, sessionId: "s1", busy: false, awaitingInput: true },
      { type: "session.ended", at: ts, sessionId: "s1", status: "exited", exitCode: 0 },
    ])
  })

  it("ignores a queued prompt (no state change yet)", () => {
    const { bus, seen } = setup()
    bus.emit({ type: "session:prompt", sessionId: "s1", caller: "operator", queued: true, ts })
    expect(seen).toEqual([])
  })

  it("maps approval request and every way out of pending to approval.* frames", () => {
    const { bus, seen } = setup()
    bus.emit({ type: "approval:requested", approvalId: "a1", kind: "tool", taskId: "t", ts })
    bus.emit({ type: "approval:decided", approvalId: "a1", decision: "denied", channel: "web_click", ts })
    bus.emit({ type: "approval:expired", approvalId: "a2", ts })
    bus.emit({ type: "approval:cancelled", approvalId: "a3", ts })
    expect(seen).toEqual([
      { type: "approval.requested", at: ts, approvalId: "a1", kind: "tool", taskId: "t" },
      { type: "approval.resolved", at: ts, approvalId: "a1", outcome: "denied" },
      { type: "approval.resolved", at: ts, approvalId: "a2", outcome: "expired" },
      { type: "approval.resolved", at: ts, approvalId: "a3", outcome: "cancelled" },
    ])
  })

  it("stops forwarding after the returned unsubscribe", () => {
    const { bus, seen, off } = setup()
    off()
    bus.emit({ type: "session:exited", sessionId: "s1", status: "killed", ts })
    expect(seen).toEqual([])
  })
})
