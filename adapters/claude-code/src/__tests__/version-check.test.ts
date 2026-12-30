import { describe, expect, it } from "vitest"
import { claudeCode } from "../index.js"

describe("claude-code version_check", () => {
  it("falls back to the system npm prefix and anchors the version on the package", () => {
    const check = claudeCode.version_check
    expect(check.cmd).toBe(
      "npm ls -g @agentclientprotocol/claude-agent-acp --depth=0 " +
        "|| npm ls -g --prefix /usr @agentclientprotocol/claude-agent-acp --depth=0",
    )
    expect(check.cmd).not.toContain("/dev/null")
    const output =
      "/home/u/.nvm/versions/node/v22.11.0/lib\n" +
      "└── @agentclientprotocol/claude-agent-acp@0.120.1\n"
    expect(new RegExp(check.parse).exec(output)?.[1]).toBe("0.120.1")
  })
})
