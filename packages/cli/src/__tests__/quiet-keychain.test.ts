import { describe, expect, it } from "vitest"
import { quietKeychainLookup, type KeychainExec } from "../util/quiet-keychain.js"

describe("quietKeychainLookup", () => {
  it("captures security's stderr instead of inheriting the terminal's", () => {
    let seen: Parameters<KeychainExec> | undefined
    const exec: KeychainExec = (...args) => {
      seen = args
      return "  {\"claudeAiOauth\":{}}\n"
    }
    expect(quietKeychainLookup("Claude Code-credentials", exec)).toBe("{\"claudeAiOauth\":{}}")
    expect(seen?.[0]).toBe("security")
    expect(seen?.[1]).toEqual(["find-generic-password", "-w", "-s", "Claude Code-credentials"])
    expect(seen?.[2].stdio).toEqual(["ignore", "pipe", "pipe"])
  })

  it("still throws when the item is absent (the discovery contract)", () => {
    const exec: KeychainExec = () => {
      throw new Error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.")
    }
    expect(() => quietKeychainLookup("missing", exec)).toThrow(/could not be found/)
  })
})
