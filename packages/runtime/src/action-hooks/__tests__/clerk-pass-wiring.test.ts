/**
 * The daemon's clerk pass runner: each arm reaches its dependency.
 */

import { describe, expect, it, vi } from "vitest"

import { CLERK_HOOK_DEFAULTS, type ClerkHookConfig } from "@agentproto/clerk"
import { createDaemonClerkPassRunner } from "../clerk-pass-wiring.js"

const session = { id: "sess", kind: "agent-cli" }
const base: ClerkHookConfig = { ...CLERK_HOOK_DEFAULTS, enabled: true }

describe("createDaemonClerkPassRunner", () => {
  it("fires the routine through the injected trigger", async () => {
    const triggerRoutine = vi.fn().mockResolvedValue("ok")
    const run = createDaemonClerkPassRunner({ triggerRoutine, workspace: "/nonexistent", sessions: { get: () => undefined }, ledger: () => undefined })
    await run({ sessionId: "sess", session, config: { ...base, run: { routine: "r" } } })
    expect(triggerRoutine).toHaveBeenCalledWith("r")
  })

  it("wires the board arm (a missing transcript is reported, not thrown)", async () => {
    const run = createDaemonClerkPassRunner({
      triggerRoutine: vi.fn(),
      workspace: "/nonexistent",
      sessions: { get: () => undefined },
      ledger: () => undefined,
    })
    const out = (await run({ sessionId: "sess", session, config: { ...base, run: { board: {} } } })) as { errors: string[] }
    expect(out.errors).toHaveLength(1)
  })

  it("keeps the command arm default-deny", async () => {
    const run = createDaemonClerkPassRunner({ triggerRoutine: vi.fn(), workspace: "/nonexistent", sessions: { get: () => undefined }, ledger: () => undefined })
    await expect(run({ sessionId: "sess", session, config: { ...base, run: { command: "rm", args: ["x"] } } })).rejects.toThrow(/allowlist/)
  })
})
