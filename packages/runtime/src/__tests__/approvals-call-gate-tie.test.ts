/**
 * The real door (`createCallGate().check`) for a harness prompt: a rule written by a launcher is not lost
 * to the implied default of the agent's own layer. A call nothing names stays on the path.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createCallGate, type CallGate } from "../approvals/call-gate/gate.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { GateCall } from "../approvals/call-gate/types.js"
import type { RulesInput } from "../approvals/rules/types.js"

const BASH = "harness:claude-code/Bash"
const READ = "harness:claude-code/Read"
let home: string
let engine: ApprovalsEngine

const rulesOf = (block: unknown, copy: "sealed" | "unsealed"): RulesInput =>
  copy === "sealed" ? { sealed: parseRulesBlock(block), unsealed: { state: "absent" } } : { sealed: { state: "absent" }, unsealed: parseRulesBlock(block) }

const gateFor = (rules: RulesInput): CallGate => createCallGate({
  loadRules: async () => ({ input: rules, sealMissing: false }),
  chainOf: () => ({ agent: { operator: "operator:worker" }, launchers: [{ operator: "operator:boss" }] }),
  attestedOperatorOf: () => "operator:worker",
  findApprovalForCall: q => engine.findApprovalForCall(q),
  consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
})

const harnessCall = (target: string): GateCall => ({ site: "harness", target, payload: {}, sessionId: "sess_w", pathWithoutRule: true })

const block = (rule: "ask" | "deny" | "star-ask", ownLayer: boolean, withRule: boolean) => ({
  ...(rule === "star-ask" ? { defaults: { "*": "ask" } } : {}),
  agents: {
    boss: rule === "star-ask" || !withRule ? {} : { rules: { [BASH]: rule } },
    ...(ownLayer ? { worker: { rules: { [READ]: "allow" } } } : {}),
  },
})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "call-gate-tie-"))
  engine = createApprovalsEngine({
    homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
    operatorOfSession: () => "operator:worker",
  })
})
afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

describe("a launcher's written rule at the harness door, with or without a layer for the agent", () => {
  for (const copy of ["sealed", "unsealed"] as const) {
    for (const ownLayer of [false, true]) {
      const where = `${copy}, agent ${ownLayer ? "with" : "without"} a layer of its own`
      it(`launcher ask: ${where}`, async () => {
        expect((await gateFor(rulesOf(block("ask", ownLayer, true), copy)).check(harnessCall(BASH))).kind).toBe("ask")
      })
      it(`launcher deny: ${where}`, async () => {
        expect((await gateFor(rulesOf(block("deny", ownLayer, true), copy)).check(harnessCall(BASH))).kind).toBe("refuse")
      })
      it(`a call the launcher's rule does not name stays on the path: ${where}`, async () => {
        expect((await gateFor(rulesOf(block("ask", ownLayer, true), copy)).check(harnessCall("harness:claude-code/Write"))).kind).toBe("path")
        expect((await gateFor(rulesOf(block("ask", ownLayer, false), copy)).check(harnessCall(BASH))).kind).toBe("path")
      })
    }
  }
  for (const ownLayer of [false, true]) {
    it(`a written star ask asks what nothing else names (sealed, ${ownLayer ? "with" : "without"} a layer)`, async () => {
      expect((await gateFor(rulesOf(block("star-ask", ownLayer, true), "sealed")).check(harnessCall("harness:claude-code/Write"))).kind).toBe("ask")
    })
  }
})
