import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions.js"

/** Like the print arm: no conversation id until the CLI prints one. */
function lateIdSession(ids: string[]): AgentSessionLike {
  let current = ""
  return {
    get sessionId() {
      return current
    },
    async *send() {
      yield { kind: "text-delta", text: "OK" }
      yield { kind: "turn-end", reason: "completed" }
      current = ids.shift() ?? current
    },
    async cancel() {},
    async close() {},
  }
}

describe("a CLI that names its conversation during the turn", () => {
  let tmp: string
  let reg: ReturnType<typeof createSessionsRegistry>

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "late-id-"))
    reg = createSessionsRegistry({ persistPath: join(tmp, "sessions.json") })
  })
  afterEach(() => {
    reg.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  const start = (ids: string[]): string =>
    reg.spawnAgent({ workspaceSlug: "default", cwd: tmp, adapterSlug: "mastracode", agentSession: lateIdSession(ids) }).id

  it("has its id on the session row once the turn ends", async () => {
    const id = start(["thread-1"])
    expect(reg.get(id)?.adapterSessionId).toBe("")
    await reg.sendPrompt(id, "hi")
    expect(reg.get(id)?.adapterSessionId).toBe("thread-1")
  })

  it("follows the CLI when a later turn reports another id", async () => {
    const id = start(["thread-1", "thread-2"])
    await reg.sendPrompt(id, "hi")
    await reg.sendPrompt(id, "again")
    expect(reg.get(id)?.adapterSessionId).toBe("thread-2")
  })
})
