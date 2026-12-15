import { describe, expect, it } from "vitest"
import { resolveAuthSpec, type AdapterAuthDescriptor } from "../config/spawn-defaults.js"

describe("resolveAuthSpec gateway inference (issue #326)", () => {
  const descriptor: AdapterAuthDescriptor = {
    provider: "anthropic",
    authEnforce: "always",
    apiKey: { setEnv: "ANTHROPIC_API_KEY", unsetEnv: ["ANTHROPIC_API_KEY"] },
    gatewayAuth: {
      setEnv: "ANTHROPIC_AUTH_TOKEN",
      unsetEnv: ["ANTHROPIC_API_KEY"],
      baseUrlEnv: "ANTHROPIC_BASE_URL",
    },
  }

  it("resolves moonshot gateway base URL + key env for model-derived gateway without explicit route", () => {
    const resolved = resolveAuthSpec({
      descriptor,
      model: "kimi-k2.7-code",
      explicit: false,
      apiKeyStoreCredential: "ms-secret",
    })
    expect(resolved?.spec.enforce).toBe("always")
    expect(resolved?.spec.provider).toBe("moonshot")
    expect(resolved?.spec.mode).toBe("gateway")
    expect(resolved?.spec.baseUrl).toBe("https://api.moonshot.ai/anthropic")
    expect(resolved?.spec.setEnv).toBe("ANTHROPIC_AUTH_TOKEN")
    expect(resolved?.spec.credential).toBe("ms-secret")
    // no plaintext credential leak in echo
    expect(JSON.stringify(resolved?.echo)).not.toContain("ms-secret")
  })

  it("keeps native anthropic models on native path when no gateway is named", () => {
    const resolved = resolveAuthSpec({
      descriptor,
      model: "claude-sonnet-4-6",
      explicit: false,
    })
    expect(resolved?.spec.mode === "gateway").toBe(false)
    expect(resolved?.spec.baseUrl).toBeUndefined()
  })
})
