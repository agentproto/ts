/**
 * `agentproto sessions restart` lives in `commands/sessions/restart.ts`
 * (moved out of `commands/sessions.ts`). Direct tests of the pure flag
 * parser; restart routing and failure paths are covered by the
 * `sessions-restart-*.test.ts` suites through `runSessions`.
 */
import { describe, it, expect } from "vitest"
import { parseAutoCompactTokens } from "../commands/sessions/restart.js"

describe("parseAutoCompactTokens", () => {
  it("passes undefined through and rounds numbers", () => {
    expect(parseAutoCompactTokens(undefined)).toBeUndefined()
    expect(parseAutoCompactTokens("0")).toBe(0)
    expect(parseAutoCompactTokens("1500.6")).toBe(1501)
  })

  it("refuses non-numeric or negative input", () => {
    expect(() => parseAutoCompactTokens("lots")).toThrow(
      '--auto-compact-at-tokens must be a number >= 0, got "lots"',
    )
    expect(() => parseAutoCompactTokens("-1")).toThrow("--auto-compact-at-tokens must be a number >= 0")
  })
})
