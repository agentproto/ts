/**
 * `sessions mirror` and the interactive attach live in
 * `commands/sessions/attach.ts` (moved out of `commands/sessions.ts`).
 * Direct tests of the paths that need no daemon; expected output is read
 * off the code.
 */
import { afterEach, describe, it, expect, vi } from "vitest"
import type { SessionDescriptor } from "@agentproto/runtime"
import { printDeadSessionHint, runMirror } from "../commands/sessions/attach.js"

function captureStderr(): { chunks: string[] } {
  const chunks: string[] = []
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
    chunks.push(String(c))
    return true
  })
  return { chunks }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("commands/sessions/attach.ts", () => {
  it("runMirror without an id prints usage and exits 2", async () => {
    const err = captureStderr()
    expect(await runMirror([])).toBe(2)
    expect(err.chunks.join("")).toBe(
      "agentproto sessions mirror: missing session id or name.\n" +
        "  Try: agentproto sessions mirror claude-tui\n",
    )
  })

  it("printDeadSessionHint names the session and the restart command", () => {
    const err = captureStderr()
    printDeadSessionHint("agentproto sessions attach", {
      id: "sess_1",
      name: "worker",
      status: "exited",
      exitCode: 0,
    } as unknown as SessionDescriptor)
    const out = err.chunks.join("")
    expect(out).toContain("agentproto sessions attach: session sess_1 (worker) is \x1b[31mexited\x1b[0m (previously exit 0).\n")
    expect(out).toContain("    agentproto sessions restart worker\n")
  })
})
