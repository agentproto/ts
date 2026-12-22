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
    bus.emit({ type: "session:turn-start", sessionId: "s1", ts })
    bus.emit({ type: "session:turn-end", sessionId: "s1", awaitingInput: true, ts })
    bus.emit({ type: "session:exited", sessionId: "s1", status: "exited", exitCode: 0, ts })
    expect(seen).toEqual([
      { type: "session.created", at: ts, sessionId: "s1", parentSessionId: "p", label: "L" },
      { type: "session.state", at: ts, sessionId: "s1", busy: true },
      { type: "session.state", at: ts, sessionId: "s1", busy: false, awaitingInput: true },
      { type: "session.ended", at: ts, sessionId: "s1", status: "exited", exitCode: 0 },
    ])
  })

  it("maps renamed sessions to a session.updated frame, with null for cleared fields", () => {
    const { bus, seen } = setup()
    bus.emit({
      type: "session:renamed",
      sessionId: "s1",
      title: "Title",
      label: "Label",
      slug: "title",
      renamedByUser: true,
      ts,
    })
    bus.emit({ type: "session:renamed", sessionId: "s1", title: "Renamed", ts })
    bus.emit({ type: "session:renamed", sessionId: "s1", ts })
    expect(seen).toEqual([
      {
        type: "session.updated",
        at: ts,
        sessionId: "s1",
        patch: { title: "Title", label: "Label", slug: "title", renamedByUser: true },
      },
      {
        type: "session.updated",
        at: ts,
        sessionId: "s1",
        patch: { title: "Renamed", label: null, slug: null },
      },
      {
        type: "session.updated",
        at: ts,
        sessionId: "s1",
        patch: { title: null, label: null, slug: null },
      },
    ])
  })

  it("maps pin, wait and resume events to session.updated patches for the list row", () => {
    const { bus, seen } = setup()
    bus.emit({ type: "session:pinned-changed", sessionId: "s1", pinned: true, ts })
    bus.emit({
      type: "session:awaiting-input",
      sessionId: "s1",
      label: "L",
      question: { text: "Continue?", source: "heuristic" },
      ts,
    })
    bus.emit({
      type: "session:awaiting-input-flagged",
      sessionId: "s1",
      awaitingInput: false,
      reason: "operator cleared it",
      label: "L",
      question: { text: "Done?", source: "structured" },
      ts,
    })
    bus.emit({
      type: "session:resumed",
      sessionId: "s1",
      interrupted: true,
      resumedFrom: "daemon-restart",
      ts,
    })
    expect(seen).toEqual([
      { type: "session.updated", at: ts, sessionId: "s1", patch: { pinned: true } },
      { type: "session.updated", at: ts, sessionId: "s1", patch: { awaitingInput: true } },
      { type: "session.updated", at: ts, sessionId: "s1", patch: { awaitingInput: false } },
      { type: "session.updated", at: ts, sessionId: "s1", patch: {} },
    ])
    expect(seen[1]).not.toHaveProperty("label")
    expect(seen[2]?.type === "session.updated" && seen[2].patch).not.toHaveProperty("reason")
    expect(seen[2]?.type === "session.updated" && seen[2].patch).not.toHaveProperty("question")
  })

  it("clears awaitingInput when a structured question is answered, without copying the answer", () => {
    const { bus, seen } = setup()
    bus.emit({
      type: "session:awaiting-question-answered",
      sessionId: "s1",
      answer: "keep-going",
      question: { text: "Continue?", source: "structured", options: ["keep-going", "stop"] },
      label: "L",
      ts,
    })
    expect(seen).toEqual([
      { type: "session.updated", at: ts, sessionId: "s1", patch: { awaitingInput: false } },
    ])
    expect(seen[0]).not.toHaveProperty("answer")
    expect(seen[0]).not.toHaveProperty("question")
    expect(seen[0]?.type === "session.updated" && seen[0].patch).not.toHaveProperty("answer")
  })

  it("maps pinned reorder to a separate session.reordered frame", () => {
    const { bus, seen } = setup()
    bus.emit({ type: "session:pinned-reordered", ids: ["s2", "s1"], ts })
    expect(seen).toEqual([{ type: "session.reordered", at: ts, ids: ["s2", "s1"] }])
  })

  it("does not derive busy from the MCP-only prompt marker", () => {
    const { bus, seen } = setup()
    bus.emit({ type: "session:prompt", sessionId: "s1", caller: "operator", queued: false, ts })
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

  it("maps permission request and resolve to minimal permission.* frames, without the request text", () => {
    const { bus, seen } = setup()
    bus.emit({
      type: "session:permission-request",
      sessionId: "s1",
      permissionId: "perm-1",
      toolName: "Bash",
      text: "Run `rm -rf build`?",
      label: "L",
      ts,
    })
    bus.emit({
      type: "session:permission-resolved",
      sessionId: "s1",
      permissionId: "perm-1",
      decision: "approve",
      optionId: "allow_once",
      label: "L",
      ts,
    })
    bus.emit({
      type: "session:permission-resolved",
      sessionId: "s1",
      permissionId: "perm-2",
      decision: "deny",
      ts,
    })
    expect(seen).toEqual([
      { type: "permission.requested", at: ts, permissionId: "perm-1", sessionId: "s1", toolName: "Bash" },
      { type: "permission.resolved", at: ts, permissionId: "perm-1", sessionId: "s1", decision: "approve" },
      { type: "session.updated", at: ts, sessionId: "s1", patch: { awaitingInput: false } },
      { type: "permission.resolved", at: ts, permissionId: "perm-2", sessionId: "s1", decision: "deny" },
      { type: "session.updated", at: ts, sessionId: "s1", patch: { awaitingInput: false } },
    ])
    expect(seen[0]).not.toHaveProperty("text")
    expect(seen[0]).not.toHaveProperty("label")
    expect(seen[1]).not.toHaveProperty("optionId")
  })

  it("emits session.updated clearing awaitingInput after permission.resolved on an approval", () => {
    const { bus, seen } = setup()
    bus.emit({
      type: "session:permission-resolved",
      sessionId: "s1",
      permissionId: "perm-1",
      decision: "approve",
      optionId: "allow_once",
      ts,
    })
    expect(seen).toEqual([
      { type: "permission.resolved", at: ts, permissionId: "perm-1", sessionId: "s1", decision: "approve" },
      { type: "session.updated", at: ts, sessionId: "s1", patch: { awaitingInput: false } },
    ])
  })

  it("maps a teardown cancellation to permission.resolved with decision cancelled", () => {
    const { bus, seen } = setup()
    bus.emit({
      type: "session:permission-request",
      sessionId: "s1",
      permissionId: "perm-teardown",
      toolName: "Write",
      text: "Write to config.json?",
      ts,
    })
    bus.emit({
      type: "session:permission-resolved",
      sessionId: "s1",
      permissionId: "perm-teardown",
      decision: "cancelled",
      label: "L",
      ts,
    })
    expect(seen).toEqual([
      { type: "permission.requested", at: ts, permissionId: "perm-teardown", sessionId: "s1", toolName: "Write" },
      { type: "permission.resolved", at: ts, permissionId: "perm-teardown", sessionId: "s1", decision: "cancelled" },
    ])
  })

  it("maps a parked multi-field question (no toolName) to the same permission.* frames", () => {
    const { bus, seen } = setup()
    bus.emit({
      type: "session:permission-request",
      sessionId: "s1",
      permissionId: "perm-q",
      text: "Please answer the following questions.",
      label: "L",
      ts,
    })
    bus.emit({
      type: "session:permission-resolved",
      sessionId: "s1",
      permissionId: "perm-q",
      decision: "approve",
      optionId: "submit",
      ts,
    })
    expect(seen).toEqual([
      { type: "permission.requested", at: ts, permissionId: "perm-q", sessionId: "s1" },
      { type: "permission.resolved", at: ts, permissionId: "perm-q", sessionId: "s1", decision: "approve" },
      { type: "session.updated", at: ts, sessionId: "s1", patch: { awaitingInput: false } },
    ])
    expect(seen[0]).not.toHaveProperty("toolName")
  })

  it("stops forwarding after the returned unsubscribe", () => {
    const { bus, seen, off } = setup()
    off()
    bus.emit({ type: "session:exited", sessionId: "s1", status: "killed", ts })
    expect(seen).toEqual([])
  })
})
