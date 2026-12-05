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

  async function runCapturingStderr(args: string[]): Promise<{ code: number; err: string }> {
    const chunks: string[] = []
    const orig = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((c: string | Uint8Array) => {
      chunks.push(String(c))
      return true
    }) as typeof process.stderr.write
    try {
      const code = await wait.runWait(args)
      return { code, err: chunks.join("") }
    } finally {
      process.stderr.write = orig
    }
  }

  it("missing session and policy id prints the usage hints", async () => {
    const { code, err } = await runCapturingStderr([])
    expect(code).toBe(2)
    expect(err).toBe(
      "agentproto sessions wait: missing session id or policy id.\n" +
        "  Try: agentproto sessions wait <id-or-name>\n" +
        "       agentproto sessions wait <id-or-name> --until turn-end --timeout 30000\n" +
        "       agentproto sessions wait <id1> <id2> [--any]\n" +
        "       agentproto sessions wait --policy <policyId> --timeout 60000\n",
    )
  })

  it("--policy refuses more than one positional", async () => {
    const { code, err } = await runCapturingStderr(["--policy", "pol_1", "a", "b", "c"])
    expect(code).toBe(2)
    expect(err).toBe("agentproto sessions wait: unexpected extra positionals: b c\n")
  })

  it("--since must be a non-negative integer", async () => {
    const { code, err } = await runCapturingStderr(["sess_x", "--since", "abc"])
    expect(code).toBe(2)
    expect(err).toBe(
      'agentproto sessions wait: invalid --since "abc". ' +
        "Expected a non-negative event sequence number (e.g. --since 0).\n",
    )
  })

  it("unknown flags are reported by the parser", async () => {
    const { code, err } = await runCapturingStderr(["sess_x", "--bogus"])
    expect(code).toBe(2)
    expect(err.startsWith("agentproto sessions wait: ")).toBe(true)
  })
})
