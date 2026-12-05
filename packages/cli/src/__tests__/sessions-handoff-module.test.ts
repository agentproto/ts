/**
 * `agentproto sessions checkpoint | handoff | migrate` live in
 * `commands/sessions/handoff.ts` (moved out of `commands/sessions.ts`).
 * Direct tests of the paths that need no daemon; expected output is read
 * off the code.
 */
import { afterEach, describe, it, expect, vi } from "vitest"
import {
  CHECKPOINT_USAGE,
  HANDOFF_USAGE,
  MIGRATE_USAGE,
  runCheckpoint,
  runHandoff,
} from "../commands/sessions/handoff.js"
import { runSessions } from "../commands/sessions.js"

function capture(stream: NodeJS.WriteStream): { chunks: string[] } {
  const chunks: string[] = []
  vi.spyOn(stream, "write").mockImplementation((c: unknown) => {
    chunks.push(String(c))
    return true
  })
  return { chunks }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("commands/sessions/handoff.ts", () => {
  it("runSessions --help still prints each verb's usage", async () => {
    const out = capture(process.stdout)
    expect(await runSessions(["handoff", "--help"])).toBe(0)
    expect(await runSessions(["checkpoint", "--help"])).toBe(0)
    expect(await runSessions(["migrate", "--help"])).toBe(0)
    expect(out.chunks).toEqual([HANDOFF_USAGE, CHECKPOINT_USAGE, MIGRATE_USAGE])
    expect(HANDOFF_USAGE).toContain("agentproto sessions handoff <id-or-name> --to <harness>")
  })

  it("runCheckpoint without an id exits 2 with a hint", async () => {
    const err = capture(process.stderr)
    expect(await runCheckpoint([])).toBe(2)
    expect(err.chunks.join("")).toBe(
      "agentproto sessions checkpoint: expected exactly one session id.\n" +
        '  Try: agentproto sessions checkpoint <id-or-name> [--note "<text>"]\n',
    )
  })

  it("runHandoff rejects two ids", async () => {
    const err = capture(process.stderr)
    expect(await runHandoff(["a", "b"])).toBe(2)
    expect(err.chunks.join("")).toContain("agentproto sessions handoff: expected exactly one session id.\n")
  })
})
