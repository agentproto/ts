/**
 * `agentproto sessions wait` lives in `commands/sessions/wait.ts`;
 * `commands/sessions.ts` re-exports its public name. These checks pin that
 * the module can be imported on its own and that both import paths resolve
 * to the same function (behavior is covered by `sessions-wait.test.ts`).
 */
import { describe, it, expect } from "vitest"
import * as wait from "../commands/sessions/wait.js"
import * as sessions from "../commands/sessions.js"

describe("commands/sessions/wait.ts", () => {
  it("is re-exported unchanged from commands/sessions.ts", () => {
    expect(sessions.resolveWaitDefaultTimeout).toBe(wait.resolveWaitDefaultTimeout)
  })

  it("keeps the default --timeout selection", () => {
    expect(wait.resolveWaitDefaultTimeout(true)).toBe(900_000)
    expect(wait.resolveWaitDefaultTimeout(false)).toBe(60_000)
  })

  it("rejects an invalid --until before any daemon work", async () => {
    const chunks: string[] = []
    const orig = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((c: string | Uint8Array) => {
      chunks.push(String(c))
      return true
    }) as typeof process.stderr.write
    try {
      expect(await wait.runWait(["sess_x", "--until", "bogus"])).toBe(2)
    } finally {
      process.stderr.write = orig
    }
    expect(chunks.join("")).toContain('invalid --until "bogus"')
  })
})
