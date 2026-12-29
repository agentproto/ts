import { describe, expect, it } from "vitest"
import { claudeCode } from "./index.js"

describe("claude-code's own login", () => {
  it("is found from an isolated config dir with an EMPTY storage dir: a path would miss the macOS Keychain item", () => {
    const [surface] = [claudeCode.authSubscription ?? []].flat()
    expect(surface?.setEnv).toBe("CLAUDE_CODE_OAUTH_TOKEN")
    expect(surface?.nativeLogin).toEqual({ env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "" } })
  })
})
