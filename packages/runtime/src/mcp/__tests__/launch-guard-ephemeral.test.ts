/**
 * A gateway that keeps nothing cannot ask anybody: its card would outlive the
 * process, and the request behind it would not. An unrecorded start is refused
 * outright, with a message that says why, and the call gate is never asked.
 */

import { describe, expect, it } from "vitest"

import type { CallGate } from "../../approvals/call-gate/gate.js"
import { createLaunchGuard } from "../launch-guard.js"

const neverAsked = {
  check: () => {
    throw new Error("the gate must not be asked: nothing here could answer")
  },
  hold: () => {
    throw new Error("the gate must not be asked: nothing here could answer")
  },
} as unknown as CallGate

describe("a start in a gateway that keeps nothing", () => {
  it("is refused, not left waiting on a card nobody can answer", async () => {
    const guard = createLaunchGuard({ gate: neverAsked, ephemeral: true, stateDir: process.env.AGENTPROTO_HOME })
    await expect(
      guard.admitStart({ type: "stdio", command: process.execPath, args: ["-e", ""] }, 'import "retro-emulator"'),
    ).rejects.toThrow(/keeps nothing, so a start cannot be approved here; nothing was run/)
  })
})
