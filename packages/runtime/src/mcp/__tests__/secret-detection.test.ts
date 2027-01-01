/** Shared secret-URL detection used by both `/mcps/login` and `agentproto mcp add`. */

import { describe, expect, it } from "vitest"
import { urlHoldsSecret } from "../secret-detection.js"

describe("urlHoldsSecret", () => {
  it("accepts ordinary URLs and unexpanded placeholders", () => {
    expect(urlHoldsSecret(new URL("https://example.com/mcp"))).toBe(false)
    expect(urlHoldsSecret(new URL("https://example.com/mcp?foo=bar"))).toBe(false)
    expect(urlHoldsSecret(new URL("https://example.com/mcp?access_token=${TOKEN}"))).toBe(false)
  })

  it("refuses embedded credentials and secret-looking query parameters", () => {
    expect(urlHoldsSecret(new URL("https://user:pass@example.com/mcp"))).toBe(true)
    expect(urlHoldsSecret(new URL("https://example.com/mcp?token=abc123"))).toBe(true)
    expect(urlHoldsSecret(new URL("https://example.com/mcp?key=sk-live-12345678"))).toBe(true)
  })
})
