import { describe, expect, it } from "vitest"
import { bootFailureText, bootNotice, secretValuesOf } from "../spawn/session-spawn/boot-notice.js"

const HEX = "0123456789abcdef".repeat(2)

describe("boot notice masking", () => {
  it.each([
    ["a GitLab token", "refused glpat-FAKEfake0123456789", "glpat-FAKE"],
    ["a JSON field", 'body {"apiKey":"plainvalue123"}', "plainvalue123"],
    ["a spaced JSON field", 'body { "auth_token": "plainvalue123" }', "plainvalue123"],
    ["a command flag", "agentproto serve --auth-token plainvalue123", "plainvalue123"],
    ["a quoted flag", "run --api-key='plainvalue123'", "plainvalue123"],
    ["a gaara key", "key gaara_FAKEfake0123456789", "gaara_FAKE"],
    ["an e2b key", "key e2b_FAKEfake0123456789", "e2b_FAKE"],
    ["a bare hex value", `got ${HEX}`, HEX],
  ])("hides %s", (_name, line, secret) => {
    expect(bootNotice(line, [])).not.toContain(secret)
    expect(bootFailureText(line)).not.toContain(secret)
  })

  it("hides a known value from a nested config object, also URL-encoded", () => {
    const known = secretValuesOf({ auth: { token: "nested/value+1" }, headers: [{ apiKey: "listed-value" }] })
    const shown = bootNotice("saw nested/value+1 nested%2Fvalue%2B1 listed-value", known)
    expect(shown).not.toMatch(/nested|listed-value/)
  })

  it("leaves ordinary lines and box ids readable", () => {
    for (const line of [
      "computer 4af4d7df-9118-4a0f-97b6-08bb990050ef running",
      "the box is starting, its address is not reachable yet (HTTP 404, 30s)",
      "installing the agentproto CLI",
    ]) {
      expect(bootNotice(line, [])).toBe(line)
    }
  })
})
