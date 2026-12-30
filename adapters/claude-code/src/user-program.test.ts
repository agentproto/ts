import { describe, expect, it } from "vitest"
import { claudeCode } from "./index.js"

describe("claude-code runs the user's own `claude` on their login", () => {
  it("declares it through the variable the wrapper reads, with the wrapper's floor", () => {
    expect(claudeCode.userProgram).toMatchObject({ bin: "claude", env: "CLAUDE_CODE_EXECUTABLE", minVersion: "2.1.327" })
    // Without built-in tools only the shipped copy is proven: the same variable is refused there.
    expect(claudeCode.capabilities?.nativeToolsOff?.binaryEnv).toContain(claudeCode.userProgram?.env)
  })
})
