/**
 * `denyUndelivered`: the delivery routing's `onUndelivered: "deny"` policy.
 * Same order as every other decide path: the `pending` check and the write
 * are one synchronous step, the audit event and the emit come after. So the
 * append-only audit chain never holds a refusal that did not happen, and a
 * human or delegate decide racing the audit await reads the request as
 * already decided instead of being clobbered.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApprovalsEngine, type ApprovalsEngine } from "../engine.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../registry.js"
import { ApprovalNotPendingError, UNDELIVERED_CHANNEL } from "../types.js"
import { createSessionEventBus, type SessionEvent } from "../../sessions/event-bus.js"

/** The audit event is the deny's one await: gated, so a human decide can
 *  land in the middle of it, exactly like the 60 s floor racing a card tap.
 *  Every audit call waits on the same gate, released together. */
let auditCalls = 0
let auditGates: Array<() => void> = []
const releaseAudits = (): void => {
  for (const release of auditGates.splice(0)) release()
}

vi.mock("@agentproto/governance-engine", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/governance-engine")>()
  return {
    ...actual,
    recordAuditEvent: async (...args: Parameters<typeof actual.recordAuditEvent>) => {
      auditCalls++
      await new Promise<void>(resolve => {
        auditGates.push(resolve)
      })
      return actual.recordAuditEvent(...args)
    },
  }
})

describe("denyUndelivered: state first, audit after, never a phantom refusal", () => {
  let home: string
  let engine: ApprovalsEngine
  let events: SessionEvent[]

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "deny-undelivered-"))
    events = []
    const bus = createSessionEventBus()
    bus.onAny(e => events.push(e))
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [WEB_CLICK_CHANNEL] })
    auditCalls = 0
    auditGates = []
  })

  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })

  it("a human decide during the audit await reads the request as already decided, and writes no phantom refusal", async () => {
    const record = engine.request(
      { kind: "app-tool:@test/app/entry", title: "t", preview: {}, payload: { n: 1 } },
      { operator: true },
    )
    const denyPromise = engine.denyUndelivered(record.id, "no channel acknowledged")
    for (let i = 0; i < 200 && auditCalls === 0; i++) await new Promise(r => setTimeout(r, 5))
    expect(auditCalls).toBe(1)
    // The deny is already committed before its audit event: the racing
    // human decide is refused, not overwritten.
    await expect(
      engine.decideByChannel(record.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "t", userAgent: "t" }),
    ).rejects.toBeInstanceOf(ApprovalNotPendingError)
    expect(engine.get(record.id)!.decision?.channel).toBe(UNDELIVERED_CHANNEL)
    // The refused decide appended no audit event of its own: the chain holds
    // exactly one refusal, the one that happened.
    expect(auditCalls).toBe(1)

    releaseAudits()
    const denied = await denyPromise
    expect(denied?.decision?.channel).toBe(UNDELIVERED_CHANNEL)
    expect(events.filter(e => e.type === "approval:decided")).toHaveLength(1)
  })

  it("applies the deny when nothing decided meanwhile, on the undelivered channel", async () => {
    const record = engine.request(
      { kind: "app-tool:@test/app/entry", title: "t", preview: {}, payload: { n: 1 } },
      { operator: true },
    )
    const denyPromise = engine.denyUndelivered(record.id)
    for (let i = 0; i < 200 && auditCalls === 0; i++) await new Promise(r => setTimeout(r, 5))
    releaseAudits()
    const denied = await denyPromise
    expect(denied?.status).toBe("denied")
    expect(denied?.decision).toMatchObject({ decision: "denied", channel: UNDELIVERED_CHANNEL })
    expect(events.filter(e => e.type === "approval:decided")).toHaveLength(1)
  })
})
