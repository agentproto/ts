import { describe, it, expect } from "vitest"
import { buildRouteAwareLaunchConfig } from "../launch-config.js"
import type { ResolvedAuthSpec } from "../spawn-defaults.js"

describe("buildRouteAwareLaunchConfig: a short model name on a model-derived adapter", () => {
  const wire = (model: string, over: Partial<Parameters<typeof buildRouteAwareLaunchConfig>[0]> = {}) =>
    buildRouteAwareLaunchConfig({
      adapter: "mastracode",
      model,
      routeSelection: "derived-from-model",
      modelDerivedApiKey: true,
      modelProviders: {
        "anthropic/claude-sonnet-5-5": "anthropic",
        "openai/gpt-6.2-sol": "openai",
      },
      ...over,
    }).wireModel

  it("completes it into the id the adapter declares", () => {
    expect(wire("claude-sonnet-5-5")).toBe("anthropic/claude-sonnet-5-5")
  })

  it("leaves a full id, and a name the adapter does not declare, as given", () => {
    expect(wire("openai/gpt-6.2-sol")).toBe("openai/gpt-6.2-sol")
    expect(wire("some-private-model")).toBe("some-private-model")
  })

  it("leaves a short name the adapter declares as is", () => {
    expect(wire("claude-sonnet-5-5", { modelProviders: { "claude-sonnet-5-5": "anthropic" } })).toBe(
      "claude-sonnet-5-5",
    )
  })

  it("finds the declared id when its prefix is not the provider's name (pi: moonshotai)", () => {
    const modelProviders = { "moonshotai/kimi-k2.7-code": "moonshot" }
    expect(wire("kimi-k2.7-code", { adapter: "pi", modelProviders })).toBe("moonshotai/kimi-k2.7-code")
    expect(wire("kimi-k2.7-code", { adapter: "pi", modelProviders, route: { gateway: "moonshot" } })).toBe(
      "moonshotai/kimi-k2.7-code",
    )
  })

  it("keeps the vendor segment a router declares", () => {
    const modelProviders = {
      "anthropic/claude-sonnet-5-5": "anthropic",
      "openrouter/anthropic/claude-sonnet-5-5": "openrouter",
    }
    expect(wire("claude-sonnet-5-5", { modelProviders, route: { gateway: "openrouter" } })).toBe(
      "openrouter/anthropic/claude-sonnet-5-5",
    )
  })

  it("does not choose between two declared ids", () => {
    const modelProviders = { "a/claude-sonnet-5-5": "anthropic", "b/claude-sonnet-5-5": "anthropic" }
    expect(wire("claude-sonnet-5-5", { modelProviders })).toBe("claude-sonnet-5-5")
  })

  it("follows the chosen gateway, never another provider of the same model", () => {
    const modelProviders = { "anthropic/claude-sonnet-5-5": "anthropic", "zen/claude-sonnet-5-5": "zen" }
    expect(wire("claude-sonnet-5-5", { modelProviders, route: { gateway: "zen" } })).toBe("zen/claude-sonnet-5-5")
    expect(wire("claude-sonnet-5-5", { modelProviders, route: { gateway: "other" } })).toBe("claude-sonnet-5-5")
  })
})

describe("buildRouteAwareLaunchConfig", () => {
  const baseAuthSpec = (baseUrl: string): ResolvedAuthSpec =>
    ({
      mode: "api-key",
      setEnv: "ANTHROPIC_AUTH_TOKEN",
      unsetEnv: [],
      explicit: true,
      enforce: "when-configured",
      baseUrl,
    }) as ResolvedAuthSpec

  it("injects base_url for an adapter that declares the option", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "claude-code",
      route: { gateway: "moonshot" },
      authSpec: baseAuthSpec("https://api.moonshot.ai/v1"),
      declaredOptions: [{ id: "base_url", type: "string" }],
      routeSelection: "free",
      adapterProvider: "anthropic",
    })
    expect(result.options?.base_url).toBe("https://api.moonshot.ai/v1")
  })

  it("skips base_url for a derived-from-model adapter that does not declare it (hermes)", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "hermes",
      route: { gateway: "moonshot" },
      authSpec: baseAuthSpec("https://api.moonshot.ai/v1"),
      declaredOptions: [
        { id: "skills", type: "string" },
        { id: "model", type: "string" },
        { id: "effort", type: "enum" },
      ],
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
    })
    expect(result.options?.base_url).toBeUndefined()
    expect("base_url" in (result.options ?? {})).toBe(false)
  })

  it("strips a persisted undeclared base_url for a derived-from-model adapter (opencode resume)", () => {
    // A row persisted by an older build (or by the pre-fix lazy resume hook)
    // can carry `options.base_url`. opencode is `derived-from-model` and
    // declares no `base_url` option, so replaying that stale option on resume
    // failed with `unknown_option at config.options.base_url`. The builder
    // must strip it rather than pass it through.
    const result = buildRouteAwareLaunchConfig({
      adapter: "opencode",
      model: "opencode-go/beam-free",
      route: { gateway: "opencode-go" },
      options: { base_url: "https://opencode.ai/zen/go", model: "opencode-go/beam-free" },
      declaredOptions: [
        { id: "model", type: "string" },
        { id: "effort", type: "string" },
        { id: "small_model", type: "string" },
      ],
      routeSelection: "derived-from-model",
      modelDerivedApiKey: true,
      prefix: "resume",
    })
    expect(result.options?.base_url).toBeUndefined()
    expect("base_url" in (result.options ?? {})).toBe(false)
    expect(result.options?.model).toBe("opencode-go/beam-free")
  })

  it("fails loud for a free-route adapter that cannot accept base_url and cannot derive route", () => {
    expect(() =>
      buildRouteAwareLaunchConfig({
        adapter: "hypothetical",
        route: { gateway: "moonshot" },
        authSpec: baseAuthSpec("https://api.moonshot.ai/v1"),
        declaredOptions: [{ id: "model", type: "string" }],
        routeSelection: "free",
        adapterProvider: "anthropic",
      }),
    ).toThrow(/cannot be routed through gateway/)
  })

  it("codex + native openai gateway preset skips base_url injection", () => {
    // resolveAuthSpec drops the base_url for a native fixed-provider gateway
    // preset, so authSpec.baseUrl is undefined here.
    const result = buildRouteAwareLaunchConfig({
      adapter: "codex",
      model: "openai/gpt-5-codex",
      route: { gateway: "openai" },
      authSpec: {
        mode: "api-key",
        setEnv: "OPENAI_API_KEY",
        unsetEnv: [],
        explicit: true,
        enforce: "when-configured",
      } as ResolvedAuthSpec,
      declaredOptions: [{ id: "model", type: "enum" }],
      adapterProvider: "openai",
    })
    expect(result.options?.base_url).toBeUndefined()
    expect("base_url" in (result.options ?? {})).toBe(false)
    expect(result.wireModel).toBe("gpt-5-codex")
  })

  it("codex + non-native gateway preset rejects", () => {
    expect(() =>
      buildRouteAwareLaunchConfig({
        adapter: "codex",
        model: "gpt-5-codex",
        route: { gateway: "openai-direct" },
        authSpec: baseAuthSpec("https://api.openai.com/v1"),
        declaredOptions: [{ id: "model", type: "enum" }],
        adapterProvider: "openai",
      }),
    ).toThrow(/cannot be routed through gateway/)
  })

  it("codex + custom route base_url rejects", () => {
    expect(() =>
      buildRouteAwareLaunchConfig({
        adapter: "codex",
        model: "gpt-5-codex",
        route: { gateway: "custom-openai", baseUrl: "https://api.openai.com/v1" },
        declaredOptions: [{ id: "model", type: "enum" }],
        adapterProvider: "openai",
      }),
    ).toThrow(/cannot be routed through gateway/)
  })

  it("skips a custom route base_url for a derived-from-model adapter that does not declare base_url", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "hermes",
      route: { gateway: "custom", baseUrl: "https://custom.example.com/v1" },
      declaredOptions: [
        { id: "skills", type: "string" },
        { id: "model", type: "string" },
        { id: "effort", type: "enum" },
      ],
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
    })
    // Derived-from-model adapters derive their endpoint from the model prefix;
    // an undeclared base_url option would crash manifest validation, so the
    // custom route base_url is dropped rather than injected.
    expect(result.options?.base_url).toBeUndefined()
    expect("base_url" in (result.options ?? {})).toBe(false)
  })

  it("strips the native vendor prefix from the wire model for fixed-provider adapters", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "claude-code",
      model: "anthropic/claude-sonnet-4-5",
      routeSelection: "free",
      adapterProvider: "anthropic",
    })
    expect(result.wireModel).toBe("claude-sonnet-4-5")
  })

  it("keeps the vendor prefix for derived-from-model adapters", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "hermes",
      model: "openai/gpt-4",
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
    })
    expect(result.wireModel).toBe("openai/gpt-4")
  })

  it("strips catalog @route suffixes from the wire model", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "hermes",
      model: "z-ai/glm-5.2@openrouter",
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
    })
    expect(result.wireModel).toBe("z-ai/glm-5.2")
  })

  // THE BUG, observed in production (daemon.log): `agent_start` on opencode
  // with the bare catalog-native id `z-ai/glm-5.3-flash` — the eligibility
  // guards (`checkModelWalletEligibility`/`checkModelAdapterEligibility`) both
  // pass it (openrouter genuinely bills it, and opencode's own catalog row
  // DOES curate the model+route, just under its `openrouter/z-ai/glm-5.3-flash`
  // literal) — and it 404s at the ACP `session/set_config_option` boundary
  // with "model not found: z-ai/glm-5.3-flash" because opencode parses the wire
  // model's OWN leading segment as the billing provider (`modelDerivedApiKey`)
  // and validates the literal shape against its own live selector.
  it("re-adds the router prefix for a modelDerivedApiKey adapter billed through a gateway (opencode bug)", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "opencode",
      model: "z-ai/glm-5.3-flash",
      route: { gateway: "openrouter" },
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
      modelDerivedApiKey: true,
    })
    expect(result.wireModel).toBe("openrouter/z-ai/glm-5.3-flash")
  })

  it("is idempotent when the caller already passed the router-prefixed shape", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "opencode",
      model: "openrouter/z-ai/glm-5.3-flash",
      route: { gateway: "openrouter" },
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
      modelDerivedApiKey: true,
    })
    expect(result.wireModel).toBe("openrouter/z-ai/glm-5.3-flash")
  })

  it("does NOT add a router prefix for a derived-from-model adapter without modelDerivedApiKey (hermes)", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "hermes",
      model: "z-ai/glm-5.2",
      route: { gateway: "openrouter" },
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
    })
    expect(result.wireModel).toBe("z-ai/glm-5.2")
  })

  it("does NOT add a router prefix on a direct (non-widening) route even with modelDerivedApiKey", () => {
    const result = buildRouteAwareLaunchConfig({
      adapter: "opencode",
      model: "anthropic/claude-sonnet-4-5",
      route: { gateway: "anthropic" },
      routeSelection: "derived-from-model",
      adapterProvider: "anthropic",
      modelDerivedApiKey: true,
    })
    expect(result.wireModel).toBe("anthropic/claude-sonnet-4-5")
  })
})

describe("buildRouteAwareLaunchConfig — hermes on the Hugging Face router", () => {
  const hermes = (model: string, gateway?: string) =>
    buildRouteAwareLaunchConfig({
      adapter: "hermes",
      model,
      ...(gateway ? { route: { gateway } } : {}),
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
    })

  it("selects the provider with the `<provider>:<model>` /model form", () => {
    expect(hermes("Qwen/Qwen3.8-27B@huggingface", "huggingface").wireModel).toBe(
      "huggingface:Qwen/Qwen3.8-27B",
    )
  })

  it("is idempotent when the provider prefix is already there", () => {
    expect(hermes("huggingface:Qwen/Qwen3.8-27B", "huggingface").wireModel).toBe(
      "huggingface:Qwen/Qwen3.8-27B",
    )
  })

  it("leaves OpenRouter spawns untouched", () => {
    expect(hermes("z-ai/glm-5.2@openrouter", "openrouter").wireModel).toBe("z-ai/glm-5.2")
    expect(hermes("z-ai/glm-5.2").wireModel).toBe("z-ai/glm-5.2")
  })

  it("does not touch other adapters on the same route", () => {
    const out = buildRouteAwareLaunchConfig({
      adapter: "pi",
      model: "Qwen/Qwen3.8-27B",
      route: { gateway: "huggingface" },
      routeSelection: "derived-from-model",
    })
    expect(out.wireModel).not.toContain("huggingface:")
  })
})

