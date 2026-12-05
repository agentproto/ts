import { describe, expect, it } from "vitest"
import { NEW_HERE_BLOCK, unrecognisedArgumentsMessage } from "../top-level-messages.js"

describe("top-level messages", () => {
  it("the usage opens with where to start: setup and doctor", () => {
    expect(NEW_HERE_BLOCK).toMatch(/^New here\?/)
    expect(NEW_HERE_BLOCK).toContain("agentproto setup ")
    expect(NEW_HERE_BLOCK).toContain("agentproto doctor ")
    expect(NEW_HERE_BLOCK.trim().split("\n")).toHaveLength(3)
  })

  it("an unknown argument prints the error and a pointer to --help, not the whole usage", () => {
    const msg = unrecognisedArgumentsMessage(["nimporte"])
    expect(msg).toBe(
      "agentproto: unrecognised argument(s): nimporte\n" +
        "  Run `agentproto --help` for the list of commands.\n",
    )
    expect(msg.split("\n").length).toBeLessThanOrEqual(3)
  })
})
