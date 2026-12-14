/**
 * `denyUndelivered`: the delivery routing's `onUndelivered: "deny"` policy.
 * The one rule that makes it safe to run from the watchdog while a human or
 * a delegate may decide at any moment: the deny never clobbers a decision.
 * The audit event is appended first, the record is re-checked afterwards,
 * and from that re-check to the write there is no await — a human decide
 * that lands during the audit await wins, and the resumed deny abandons.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApprovalsEngine, type ApprovalsEngine } from "../engine.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../registry.js"
import { UNDELIVERED_CHANNEL } from "../types.js"
import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"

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

describe("denyUndelivered: never clobbers a decision", () => {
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

  it("a human decide during the audit await wins, and the resumed deny abandons", async () => {
    const record = engine.request(
      { kind: "app-tool:@test/app/entry", title: "t", preview: {}, payload: { n: 1 } },
      { operator: true },
    )
    const denyPromise = engine.denyUndelivered(record.id, "no channel acknowledged")
    for (let i = 0; i < 200 && auditCalls === 0; i++) await new Promise(r => setTimeout(r, 5))
    expect(auditCalls).toBe(1)

    // A human denies while the routing deny is still awaiting its audit
    // event: the decide's synchronous write lands first.
    const humanDecide = engine.decideByChannel(record.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "t", userAgent: "t" })
    for (let i = 0; i < 200 && engine.get(record.id)!.status !== "denied"; i++) await new Promise(r => setTimeout(r, 5))
    expect(engine.get(record.id)!.decision?.channel).toBe(WEB_CLICK_CHANNEL)
    expect(auditCalls).toBe(2)

    releaseAudits()
    expect(await denyPromise).toBeUndefined()
    await humanDecide

    // The human decision stands, un-clobbered; exactly one decided event.
    const final = engine.get(record.id)!
    expect(final.status).toBe("denied")
    expect(final.decision?.channel).toBe(WEB_CLICK_CHANNEL)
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
