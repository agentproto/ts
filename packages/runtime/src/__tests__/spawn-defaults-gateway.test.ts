import { describe, expect, it } from "vitest"
import { resolveAuthSpec, type AdapterAuthDescriptor, inferAnthropicCompatibleGatewayProvider } from "../config/spawn-defaults.js"

describe("resolveAuthSpec gateway inference (issue #326)", () => {
  const descriptor: AdapterAuthDescriptor = {
    provider: "anthropic",
    authEnforce: "always",
    gatewayAuth: {
      setEnv: "ANTHROPIC_AUTH_TOKEN",
    },
  }

  it("resolves moonshot gateway base URL + key env for model-derived gateway without explicit route", () => {
    const resolved = resolveAuthSpec({
      descriptor,
      model: "kimi-k2.7-code",
      explicit: false,
      apiKeyStoreCredential: "ms-secret",
    })
    expect(resolved?.spec.mode).toBe("api-key")
    expect(resolved?.spec.baseUrl).toBe("https://api.moonshot.ai/anthropic")
    expect(resolved?.spec.setEnv).toBe("ANTHROPIC_AUTH_TOKEN")
    expect(resolved?.spec.credential).toBe("ms-secret")
    expect(resolved?.spec.unsetEnv).toContain("ANTHROPIC_API_KEY")
    expect(resolved?.echo.provider).toBe("moonshot")
    expect(resolved?.echo.credentialSource).toBe("providers-store")
    // no plaintext credential leak in echo
    expect(JSON.stringify(resolved?.echo)).not.toContain("ms-secret")
  })

  it("keeps native anthropic models on native path when no gateway is named", () => {
    const resolved = resolveAuthSpec({
      descriptor,
      model: "claude-sonnet-4-6",
      explicit: false,
      apiKeyStoreCredential: "sk-ant",
    })
    expect(resolved?.spec.baseUrl).toBeUndefined()
    expect(resolved?.spec.setEnv).toBe("ANTHROPIC_API_KEY")
    expect(resolved?.echo.provider).toBe("anthropic")
  })

  it("uses modelProviders precedence (adapter-declared route) over catalog prefix", () => {
    // `moonshotai/kimi-k2.7-code` is routed to openrouter by the catalog, but
    // this adapter declares it bills through moonshot: the descriptor wins.
    const piLike: AdapterAuthDescriptor = {
      provider: "anthropic",
      authEnforce: "when-configured",
      modelDerivedApiKey: true,
      modelProviders: { "moonshotai/kimi-k2.7-code": "moonshot" },
    }
    expect(
      inferAnthropicCompatibleGatewayProvider({
        model: "moonshotai/kimi-k2.7-code",
        descriptor: piLike,
      }),
    ).toBe("moonshot")
    // A per-spawn provider PIN outranks even that declaration.
    expect(
      inferAnthropicCompatibleGatewayProvider({
        model: "moonshotai/kimi-k2.7-code",
        descriptor: piLike,
        requestedProvider: "openrouter",
      }),
    ).toBe("openrouter")
  })

  it("never infers a gateway for an explicitly requested subscription wallet", () => {
    expect(
      inferAnthropicCompatibleGatewayProvider({
        model: "kimi-k2.7-code",
        descriptor,
        requestedMode: "subscription",
      }),
    ).toBeUndefined()
    // ...the same model on an api-key wallet still infers moonshot.
    expect(
      inferAnthropicCompatibleGatewayProvider({
        model: "kimi-k2.7-code",
        descriptor,
        requestedMode: "api-key",
      }),
    ).toBe("moonshot")
  })

  it("does not infer gateway for provider-less router adapters", () => {
    const router: AdapterAuthDescriptor = {
      authEnforce: "when-configured",
      modelDerivedApiKey: true,
    }
    expect(
      inferAnthropicCompatibleGatewayProvider({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
        descriptor: router,
      }),
    ).toBeUndefined()
  })
})
