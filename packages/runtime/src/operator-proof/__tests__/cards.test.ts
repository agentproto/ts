import { mkdtempSync, rmSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { buildApprovalCardsServer } from "../../approvals/card-surface.js"
import { UI_CARD_CHANNEL } from "../../approvals/registry.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { runWithRequestProof } from "../context.js"
import { reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

let home: string
let engine: ApprovalsEngine
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "op-cards-"))
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL], ticketChannel: UI_CARD_CHANNEL })
  resetReservedActCounts()
})
afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

describe("approval-cards surface", () => {
  it("counts a card decision by caller proof and still reaches the handler", async () => {
    const server = buildApprovalCardsServer(engine, { surface: "approval-cards", callerSessionId: undefined }, { name: "t", version: "0" })!
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> })._registeredTools
    const req = { headers: {}, url: "/mcp?surface=approval-cards", socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage
    await runWithRequestProof(req, async () => {
      await tools.approval_card_decide!.handler({ id: "none", decision: "deny", ticket: "x" }, {}).catch(() => {})
    })
    const act = reservedActsReport().reservedActs.approval_card_decision!
    expect(act.calls).toBe(1)
    expect(act.wouldBeRefused).toBe(1)
  })
})
