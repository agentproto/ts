/**
 * Shared child-exit outcome helper: signals must never be folded into exit 0,
 * and a SIGKILL / status 137 gets the OOM diagnosis with free-memory context.
 */

import { describe, expect, it } from "vitest"
import {
  exitOutcome,
  exitStatus,
  killedBySignal,
  killedChildMessage,
  spawnInheritOutcome,
} from "../spawn-outcome.js"

describe("spawn-outcome", () => {
  it("keeps the terminating signal instead of calling it exit 0", () => {
    const outcome = exitOutcome(null, "SIGKILL")
    expect(outcome).toEqual({ code: null, signal: "SIGKILL" })
    expect(exitStatus(outcome)).toBe(137)
    expect(killedBySignal(outcome)).toEqual({ signal: "SIGKILL", status: 137, likelyOom: true })
  })

  it("treats status 137 with no signal as SIGKILL too", () => {
    const outcome = exitOutcome(137, null)
    expect(exitStatus(outcome)).toBe(137)
    expect(killedBySignal(outcome)).toEqual({ signal: "SIGKILL", status: 137, likelyOom: true })
  })

  it("formats the KILL signal as likely OOM with machine free memory and next steps", () => {
    const msg = killedChildMessage({
      label: "npm",
      outcome: exitOutcome(null, "SIGKILL"),
      command: "npm i -g @openai/codex",
      freeMemoryMb: 256,
    })
    expect(msg).toContain("npm was killed (signal SIGKILL), most likely out of memory")
    expect(msg).toContain("this machine has 256 MB free")
    expect(msg).toContain("Stop the daemon or use a larger machine, then run: npm i -g @openai/codex")
  })

  it("reports another signal without the OOM diagnosis", () => {
    const msg = killedChildMessage({
      label: "npm",
      outcome: exitOutcome(null, "SIGTERM"),
      command: "npm i -g @openai/codex",
      freeMemoryMb: 256,
    })
    expect(msg).toContain("npm was killed (signal SIGTERM); this machine has 256 MB free. Re-run: npm i -g @openai/codex")
    expect(msg).not.toContain("out of memory")
  })

  it("returns null for an ordinary non-zero exit", () => {
    expect(killedChildMessage({
      label: "npm",
      outcome: exitOutcome(1, null),
      command: "npm i -g x",
      freeMemoryMb: 256,
    })).toBeNull()
  })

  it.skipIf(process.platform === "win32")("reports a real child killed by SIGKILL as a signal", async () => {
    const outcome = await spawnInheritOutcome(
      process.execPath,
      ["-e", "process.kill(process.pid, 'SIGKILL')"],
      { stdio: "ignore" },
    )
    expect(outcome).toEqual({ code: null, signal: "SIGKILL" })
    expect(exitStatus(outcome)).toBe(137)
  })
})
