/**
 * `@agentproto/model-catalog/data-policy` — the versioned data-route registry.
 *
 * What these tests pin down, in the order the plan asks for them:
 *   1. the same model answers differently through an account and through a key
 *      (Claude, Mistral Vibe), and a free variant is its own entry;
 *   2. a plan the sources do not describe resolves as UNKNOWN, never as the
 *      nearest neighbour;
 *   3. an entry past `expiresAt` resolves as `needs-verification` and the
 *      launch preview says so instead of going silent;
 *   4. a loopback endpoint that is not attested as on-device never earns the
 *      local entry;
 *   5. the registry itself: every published fact cites a source, no two
 *      entries claim the same access, and a validity window stays inside the
 *      30-day / 7-day rule.
 *
 * Pure data and pure functions: no I/O, no clock (a `now` is always passed in).
 */

import { describe, expect, it } from "vitest"
import {
  DATA_POLICY_REGISTRY,
  DATA_POLICY_VERSION,
  DataPolicyRegistrySchema,
  assertDataPolicyRegistry,
  dataPolicyQuery,
  daysBetween,
  dueForReview,
  inferAccessKind,
  isLoopbackBaseUrl,
  launchDataPolicyPreview,
  resolveDataPolicy,
  validateDataPolicyRegistry,
  type DataPolicyRegistry,
} from "../data-policy/index.js"

const clone = (): DataPolicyRegistry => structuredClone(DATA_POLICY_REGISTRY)

describe("the committed registry", () => {
  it("passes every cross-field rule", () => {
    expect(validateDataPolicyRegistry(DATA_POLICY_REGISTRY)).toEqual([])
    expect(() => assertDataPolicyRegistry(DATA_POLICY_REGISTRY)).not.toThrow()
  })

  it("carries a version and cites only sources it also publishes", () => {
    expect(DATA_POLICY_REGISTRY.version).toBe(DATA_POLICY_VERSION)
    const sourceIds = new Set(Object.keys(DATA_POLICY_REGISTRY.sources))
    for (const entry of DATA_POLICY_REGISTRY.entries) {
      for (const evidence of entry.evidence) {
        expect(sourceIds.has(evidence.source), `${entry.id} cites ${evidence.source}`).toBe(true)
      }
    }
  })

  it("leaves every fact it cannot source unknown rather than filled in", () => {
    // A `partial` source may not be the only support for a fact: MiniMax is the
    // case in the registry, and both of its unknowns stay unknown.
    const minimax = DATA_POLICY_REGISTRY.entries.find((entry) => entry.id === "minimax-api")
    expect(minimax?.retention.kind).toBe("unknown")
    expect(minimax?.training.kind).toBe("unknown")
  })
})

describe("the same model, two accesses", () => {
  it("answers with the account's terms for an individual Claude plan", () => {
    const preview = launchDataPolicyPreview(
      { model: "anthropic/claude-sonnet-5", route: "anthropic", accessKind: "subscription", tier: "individual" },
      { now: new Date("2027-01-15T00:00:00Z") },
    )
    expect(preview.status).toBe("resolved")
    expect(preview.entryId).toBe("claude-consumer")
    expect(preview.destinations).toEqual(["Anthropic"])
    expect(preview.training?.kind).toBe("configurable")
    expect(preview.retention?.days).toBe(30)
    expect(preview.evidence.length).toBeGreaterThan(0)
    expect(preview.version).toBe(DATA_POLICY_VERSION)
  })

  it("answers with the API terms for the same model on a direct key", () => {
    const preview = launchDataPolicyPreview(
      { model: "anthropic/claude-sonnet-5", route: "anthropic", accessKind: "api-key" },
      { now: new Date("2027-01-15T00:00:00Z") },
    )
    expect(preview.entryId).toBe("anthropic-direct")
    expect(preview.training?.kind).toBe("no")
    expect(preview.training?.byDefault).toBe("no")
    expect(preview.retention?.days).toBe(30)
    // The account entry's configurable training must not leak into the key's.
    expect(preview.training?.detail).not.toMatch(/account's model-improvement setting/)
  })

  it("separates the team plan from the personal one", () => {
    const team = resolveDataPolicy({
      model: "anthropic/claude-sonnet-5",
      route: "anthropic",
      accessKind: "subscription",
      tier: "organization",
    })
    expect(team.entry?.id).toBe("claude-work")
    expect(team.entry?.training.kind).toBe("no")
  })

  it("separates a Mistral Vibe account from a Mistral API key", () => {
    const account = resolveDataPolicy({
      model: "mistral/mistral-large-4",
      route: "mistral",
      accessKind: "subscription",
      tier: "individual",
    })
    expect(account.entry?.id).toBe("mistral-vibe-personal")
    expect(account.entry?.training.kind).toBe("configurable")

    const key = resolveDataPolicy({
      model: "mistral/mistral-large-4",
      route: "mistral",
      accessKind: "api-key",
      tier: "paid",
    })
    expect(key.entry?.id).toBe("mistral-api")
    expect(key.entry?.hops[0]?.inferenceRegion).toMatch(/European Union/)
  })

  it("gives the free model variants their own entries", () => {
    const free = resolveDataPolicy({
      model: "opencode/big-pickle",
      route: "opencode",
      accessKind: "relay",
      tier: "free",
    })
    expect(free.entry?.id).toBe("big-pickle")
    expect(free.entry?.training.kind).toBe("yes")

    const deepseek = resolveDataPolicy({
      model: "opencode/deepseek-v4.1-flash-free",
      route: "opencode",
      accessKind: "relay",
      tier: "free",
    })
    expect(deepseek.entry?.id).toBe("deepseek-v4-1-flash-free")
    expect(deepseek.entry?.retention.kind).toBe("zero")
    expect(deepseek.entry?.training.kind).toBe("no")

    // The Go endpoint of the same family is a subscription agreement, not the
    // free variant, and its own retention says so.
    const go = resolveDataPolicy({
      model: "opencode-go/deepseek-v4.1-flash",
      route: "opencode-go",
      accessKind: "subscription",
    })
    expect(go.entry?.id).toBe("opencode-go-deepseek-flash")
    expect(go.entry?.retention.days).toBeUndefined()
  })

  it("shows a router that chooses its host per call", () => {
    const preview = launchDataPolicyPreview({
      model: "z-ai/glm-5.3",
      route: "openrouter",
      accessKind: "relay",
      tier: "free",
    })
    expect(preview.entryId).toBe("openrouter-free")
    expect(preview.relayChoosesHost).toBe(true)
    expect(preview.destinations).toEqual(["OpenRouter", "Hosting provider (selected per call)"])
    expect(preview.notes).toContain("host-chosen-at-call")
  })

  it("prefers the region-scoped router entry when a region is given", () => {
    const eu = resolveDataPolicy({
      model: "z-ai/glm-5.3",
      route: "openrouter",
      accessKind: "relay",
      region: "eu",
    })
    expect(eu.entry?.id).toBe("openrouter-regional")
    expect(eu.matchedBy).toContain("region")
  })
})

describe("accesses the sources do not describe", () => {
  it("answers unknown for a plan no source establishes", () => {
    const resolution = resolveDataPolicy({
      model: "anthropic/claude-sonnet-5",
      route: "anthropic",
      accessKind: "subscription",
      tier: "free",
    })
    expect(resolution.status).toBe("unknown")
    expect(resolution.reason).toBe("no-entry")
    expect(resolution.entry).toBeUndefined()
  })

  it("answers unknown for a route nothing covers", () => {
    const preview = launchDataPolicyPreview({
      model: "acme/unknown-model",
      route: "acme-proxy",
      accessKind: "relay",
    })
    expect(preview.status).toBe("unknown")
    expect(preview.destinations).toEqual([])
    expect(preview.evidence).toEqual([])
    expect(preview.notes).toContain("no-entry")
  })

  it("answers unknown rather than falling back when the access kind is unknown", () => {
    expect(inferAccessKind({ authMode: undefined, route: "anthropic" })).toBe("unknown")
    const preview = launchDataPolicyPreview({
      model: "anthropic/claude-sonnet-5",
      route: "anthropic",
      accessKind: inferAccessKind({ authMode: "unknown", route: "anthropic" }),
    })
    expect(preview.status).toBe("unknown")
    expect(preview.entryId).toBeUndefined()
  })

  it("lets a self-hosted endpoint say nothing about retention", () => {
    const preview = launchDataPolicyPreview({
      model: "qwen/qwen4-max",
      route: "llm-endpoint",
      accessKind: "relay",
      endpointId: "lab-gateway",
    })
    expect(preview.entryId).toBe("custom-endpoint")
    expect(preview.retention?.kind).toBe("unknown")
    expect(preview.training?.kind).toBe("unknown")
  })
})

describe("expiry and re-reading", () => {
  it("keeps a current entry current up to its expiry day", () => {
    const resolution = resolveDataPolicy(
      { route: "anthropic", accessKind: "api-key" },
      { now: new Date("2027-01-31T23:00:00Z") },
    )
    expect(resolution.status).toBe("resolved")
    expect(resolution.daysUntilExpiry).toBe(0)
  })

  it("marks an entry past its expiry as needing verification, keeping its facts", () => {
    const resolution = resolveDataPolicy(
      { route: "anthropic", accessKind: "api-key" },
      { now: new Date("2027-02-01T00:00:00Z") },
    )
    expect(resolution.status).toBe("needs-verification")
    expect(resolution.entry?.id).toBe("anthropic-direct")
    expect(resolution.daysUntilExpiry).toBe(-1)
  })

  it("says so in the launch preview instead of going silent", () => {
    const preview = launchDataPolicyPreview(
      { route: "opencode", accessKind: "relay", tier: "free", model: "opencode/big-pickle" },
      { now: new Date("2027-01-10T00:00:00Z") },
    )
    expect(preview.status).toBe("needs-verification")
    expect(preview.reviewDue).toBe(true)
    expect(preview.notes).toContain("needs-verification")
    // The facts still render: a stale entry is dated, not deleted.
    expect(preview.training?.kind).toBe("yes")
    expect(preview.expiresAt).toBe("2027-01-08")
  })

  it("lists what a daily re-read pass must pick up", () => {
    const due = dueForReview({ today: "2027-01-05", withinDays: 7 })
    expect(due.map((entry) => entry.id)).toContain("big-pickle")
    expect(due.every((entry) => entry.daysUntilExpiry >= 0)).toBe(true)

    const overdue = dueForReview({ today: "2027-02-15" })
    expect(overdue.every((entry) => entry.daysUntilExpiry < 0)).toBe(true)
    // Stable and volatile entries alike fall due once the month is out.
    expect(overdue.length).toBe(DATA_POLICY_REGISTRY.entries.length)
  })

  it("gives a volatile entry a shorter window than a stable one", () => {
    const stable = DATA_POLICY_REGISTRY.entries.find((entry) => entry.volatility === "stable")
    const volatile = DATA_POLICY_REGISTRY.entries.find((entry) => entry.volatility === "volatile")
    expect(stable).toBeDefined()
    expect(volatile).toBeDefined()
    const stableSpan = daysBetween(stable!.verifiedAt, stable!.expiresAt)
    const volatileSpan = daysBetween(volatile!.verifiedAt, volatile!.expiresAt)
    expect(stableSpan).toBeLessThanOrEqual(30)
    expect(volatileSpan).toBeLessThanOrEqual(7)
    expect(volatileSpan).toBeLessThan(stableSpan)
  })
})

describe("a loopback endpoint is not a local model", () => {
  it("refuses the local entry without an on-device attestation", () => {
    const unattested = resolveDataPolicy({
      model: "qwen/qwen4-max",
      route: "local",
      accessKind: "local",
      localInferenceAttested: false,
    })
    expect(unattested.status).toBe("unknown")
    expect(unattested.reason).toBe("local-inference-not-attested")
    expect(unattested.entry).toBeUndefined()

    const noClaim = resolveDataPolicy({
      model: "qwen/qwen4-max",
      route: "local",
      accessKind: "local",
    })
    expect(noClaim.entry).toBeUndefined()
  })

  it("answers with the device only when the engine is attested", () => {
    const preview = launchDataPolicyPreview({
      model: "qwen/qwen4-max",
      route: "local",
      accessKind: "local",
      localInferenceAttested: true,
    })
    expect(preview.entryId).toBe("local-model")
    expect(preview.destinations).toEqual(["This device"])
    expect(preview.retention?.kind).toBe("zero")
    expect(preview.training?.kind).toBe("no")
    expect(preview.relayChoosesHost).toBe(false)
  })

  it("classifies a localhost relay as a relay, not as on-device inference", () => {
    expect(inferAccessKind({ authMode: "api-key", route: "llm-endpoint" })).toBe("relay")
    expect(inferAccessKind({ authMode: "api-key", route: "local" })).toBe("api-key")
    expect(inferAccessKind({ route: "local", localInferenceAttested: true })).toBe("local")
  })

  it("recognises a loopback URL without concluding anything about the inference", () => {
    expect(isLoopbackBaseUrl("http://127.0.0.1:8080/v1")).toBe(true)
    expect(isLoopbackBaseUrl("http://localhost:1234/v1")).toBe(true)
    expect(isLoopbackBaseUrl("https://api.example.com/v1")).toBe(false)
    expect(isLoopbackBaseUrl("not a url")).toBe(false)
  })

  it("looks a remote proxy behind a loopback port up as a relay, never as local", () => {
    const query = dataPolicyQuery({
      model: "qwen/qwen4-max",
      endpointBaseUrl: "http://127.0.0.1:4000/v1",
    })
    expect(query.route).toBe("llm-endpoint")
    expect(query.accessKind).toBe("relay")

    const preview = launchDataPolicyPreview(query)
    expect(preview.entryId).toBe("custom-endpoint")
    expect(preview.destinations).toEqual(["Endpoint operator"])
    expect(preview.retention?.kind).toBe("unknown")
    expect(preview.relayChoosesHost).toBe(true)
  })

  it("builds the lookup the same way the launch facts are resolved", () => {
    const account = dataPolicyQuery({ model: "anthropic/claude-sonnet-5", route: "anthropic", authMode: "subscription", tier: "individual" })
    expect(account.accessKind).toBe("subscription")
    expect(resolveDataPolicy(account).entry?.id).toBe("claude-consumer")

    const key = dataPolicyQuery({ model: "anthropic/claude-sonnet-5", route: "anthropic", authMode: "api-key" })
    expect(key.accessKind).toBe("api-key")
    expect(resolveDataPolicy(key).entry?.id).toBe("anthropic-direct")

    const device = dataPolicyQuery({
      model: "qwen/qwen4-max",
      endpointBaseUrl: "http://127.0.0.1:8080/v1",
      localInferenceAttested: true,
    })
    expect(device.route).toBe("local")
    expect(resolveDataPolicy(device).entry?.id).toBe("local-model")
  })

  it("carries a free auth mode into the free entry, and an explicit tier wins", () => {
    const freeKey = dataPolicyQuery({ model: "google/gemini-3.8-flash", route: "google", authMode: "free" })
    expect(freeKey.tier).toBe("free")
    expect(resolveDataPolicy(freeKey).entry?.id).toBe("google-api-free")

    const freeRelay = dataPolicyQuery({ model: "z-ai/glm-5.3", route: "openrouter", authMode: "free" })
    expect(resolveDataPolicy(freeRelay).entry?.id).toBe("openrouter-free")

    const explicit = dataPolicyQuery({
      model: "google/gemini-3.8-flash",
      route: "google",
      authMode: "free",
      tier: "paid",
    })
    expect(explicit.tier).toBe("paid")
    expect(resolveDataPolicy(explicit).entry?.id).toBe("google-api-paid")

    // A paid auth mode must not be upgraded to a free tier.
    expect(dataPolicyQuery({ route: "google", authMode: "api-key" }).tier).toBeUndefined()
  })

  it("keeps the local-not-attested reason on an unattested local route", () => {
    const query = dataPolicyQuery({ model: "qwen/qwen4-max", route: "local" })
    expect(query.accessKind).toBe("local")
    const resolution = resolveDataPolicy(query)
    expect(resolution.status).toBe("unknown")
    expect(resolution.reason).toBe("local-inference-not-attested")
  })

  it("reaches a relay-route access through the lookup, free and paid", () => {
    // Command Code is a relay route: `inferAccessKind` answers `relay` for it,
    // so its entries must not claim `api-key` or they would be unreachable
    // through the documented path.
    const free = dataPolicyQuery({ route: "command-code", authMode: "free" })
    expect(free.accessKind).toBe("relay")
    expect(resolveDataPolicy(free).entry?.id).toBe("command-code-free")

    const paid = dataPolicyQuery({ route: "command-code", authMode: "api-key", tier: "paid" })
    expect(resolveDataPolicy(paid).entry?.id).toBe("command-code-paid")
  })

  it("keeps every published entry reachable through the convenience lookup", () => {
    // The invariant that would have caught the relay/`api-key` mismatch: an
    // entry whose access kind the helper can never produce for its own route
    // is dead data, so it must fail here rather than in a launch preview.
    const unreachable: string[] = []
    for (const entry of DATA_POLICY_REGISTRY.entries) {
      const query = dataPolicyQuery({
        ...(entry.match.modelRef !== undefined ? { model: entry.match.modelRef } : {}),
        route: entry.match.route,
        ...(entry.match.tier !== undefined ? { tier: entry.match.tier } : {}),
        ...(entry.match.region !== undefined ? { region: entry.match.region } : {}),
        ...(entry.match.endpointId !== undefined ? { endpointId: entry.match.endpointId } : {}),
        ...(entry.match.inferenceProvider !== undefined
          ? { inferenceProvider: entry.match.inferenceProvider }
          : {}),
        ...(entry.match.accessKind === "local" ? { localInferenceAttested: true } : {}),
        ...(entry.match.accessKind === "subscription" ? { authMode: "subscription" as const } : {}),
        ...(entry.match.accessKind === "api-key" ? { authMode: "api-key" as const } : {}),
        ...(entry.match.accessKind === "relay" ? { authMode: "api-key" as const } : {}),
      })
      const resolved = resolveDataPolicy(query).entry?.id
      if (resolved !== entry.id) unreachable.push(`${entry.id} (resolved ${resolved ?? "nothing"})`)
    }
    expect(unreachable).toEqual([])
  })
})

describe("the schema's own guardrails", () => {
  it("rejects a citation of a source the registry does not publish", () => {
    const registry = clone()
    const entry = registry.entries[0]!
    entry.evidence = [{ source: "not-a-real-source", covers: ["conditions"] }]
    expect(validateDataPolicyRegistry(registry)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: expect.stringContaining("unknown source") }),
      ]),
    )
  })

  it("rejects a stated fact no cited source covers", () => {
    const registry = clone()
    const entry = registry.entries.find((candidate) => candidate.id === "anthropic-direct")!
    entry.evidence = entry.evidence.filter((evidence) => !evidence.covers.includes("retention"))
    expect(validateDataPolicyRegistry(registry)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "entries.anthropic-direct",
          message: expect.stringContaining('"retention" fact'),
        }),
      ]),
    )
  })

  it("rejects two entries claiming the same access", () => {
    const registry = clone()
    const duplicate = structuredClone(registry.entries.find((entry) => entry.id === "anthropic-direct")!)
    duplicate.id = "anthropic-direct-copy"
    registry.entries.push(duplicate)
    expect(validateDataPolicyRegistry(registry)).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("match already used") })])
    )
  })

  it("rejects a volatile entry published for a month", () => {
    const registry = clone()
    const entry = registry.entries.find((candidate) => candidate.id === "big-pickle")!
    entry.expiresAt = "2027-01-31"
    expect(validateDataPolicyRegistry(registry)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "entries.big-pickle",
          message: expect.stringContaining('"volatile" entry may stay valid 7 days'),
        }),
      ]),
    )
  })

  it("rejects a partial source with no attempt date", () => {
    const registry = clone()
    registry.sources.minimax = { ...registry.sources.minimax!, checkedAt: undefined }
    expect(validateDataPolicyRegistry(registry)).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "sources.minimax" })])
    )
  })

  it("refuses a citation that is not an absolute https URL", () => {
    const registry = clone()
    registry.sources.minimax = { ...registry.sources.minimax!, url: "http://platform.minimax.io/privacy" }
    expect(() => DataPolicyRegistrySchema.parse(registry)).toThrow()
  })
})

describe("a host pinned on a model", () => {
  /**
   * The registry publishes no provider-pinned entry yet: the pages read state a
   * policy per endpoint, not per hosting provider, so pinning one would be a
   * fact without a source. The MATCH still has to work, because a routing
   * change that filters on retention, training or region will key on the pair.
   * So the pair is pinned here on a copy of a real entry, keeping its sources.
   */
  const withPinnedHost = (): DataPolicyRegistry => {
    const registry = clone()
    const base = registry.entries.find((entry) => entry.id === "opencode-zen")!
    const pinned = structuredClone(base)
    pinned.id = "opencode-zen-cerebras"
    pinned.match = {
      route: "opencode",
      accessKind: "relay",
      tier: "paid",
      modelRef: "opencode/glm-5.3",
      inferenceProvider: "cerebras",
    }
    registry.entries.push(pinned)
    return registry
  }

  it("accepts a provider-pinned match as a distinct access", () => {
    expect(validateDataPolicyRegistry(withPinnedHost())).toEqual([])
  })

  it("resolves the pinned entry from the host AND the model together", () => {
    const registry = withPinnedHost()
    const resolution = resolveDataPolicy(
      {
        model: "opencode/glm-5.3",
        route: "opencode",
        accessKind: "relay",
        tier: "paid",
        inferenceProvider: "cerebras",
      },
      { registry },
    )
    expect(resolution.entry?.id).toBe("opencode-zen-cerebras")
    expect(resolution.matchedBy).toEqual(
      expect.arrayContaining(["modelRef", "inferenceProvider"]),
    )
  })

  it("excludes the pinned entry for another host instead of ranking it lower", () => {
    const registry = withPinnedHost()
    const otherHost = resolveDataPolicy(
      {
        model: "opencode/glm-5.3",
        route: "opencode",
        accessKind: "relay",
        tier: "paid",
        inferenceProvider: "groq",
      },
      { registry },
    )
    expect(otherHost.entry?.id).toBe("opencode-zen")

    const noHost = resolveDataPolicy(
      { model: "opencode/glm-5.3", route: "opencode", accessKind: "relay", tier: "paid" },
      { registry },
    )
    expect(noHost.entry?.id).toBe("opencode-zen")

    const noModel = resolveDataPolicy(
      { route: "opencode", accessKind: "relay", tier: "paid", inferenceProvider: "cerebras" },
      { registry },
    )
    expect(noModel.entry?.id).toBe("opencode-zen")
  })

  it("reads the host off the model id a caller picked", () => {
    const pinnedId = dataPolicyQuery({
      model: "meta-llama/Llama-3.1-8B:cerebras@huggingface",
      route: "huggingface",
      authMode: "api-key",
    })
    expect(pinnedId.inferenceProvider).toBe("cerebras")
    expect(pinnedId.accessKind).toBe("relay")
    // No Hugging Face entry pins a provider, so the router entry answers.
    expect(resolveDataPolicy(pinnedId).entry?.id).toBe("hf-router")

    // An explicit argument wins over the id.
    const overridden = dataPolicyQuery({
      model: "meta-llama/Llama-3.1-8B:cerebras@huggingface",
      route: "huggingface",
      inferenceProvider: "together",
    })
    expect(overridden.inferenceProvider).toBe("together")
  })

  it("reads a free variant off the model id too", () => {
    const free = dataPolicyQuery({ model: "z-ai/glm-5.3:free@openrouter", route: "openrouter" })
    expect(free.tier).toBe("free")
    expect(free.inferenceProvider).toBeUndefined()
    expect(resolveDataPolicy(free).entry?.id).toBe("openrouter-free")

    // On a router, only a pin outside the routing-variant list is a provider.
    const azure = dataPolicyQuery({ model: "z-ai/glm-5.3:azure@openrouter", route: "openrouter", authMode: "api-key" })
    expect(azure.inferenceProvider).toBe("azure")
    expect(azure.tier).toBeUndefined()

    // `nitro` is a routing variant, not a host: it names neither a tier nor a provider.
    const nitro = dataPolicyQuery({ model: "z-ai/glm-5.3:nitro@openrouter", route: "openrouter", authMode: "api-key" })
    expect(nitro.inferenceProvider).toBeUndefined()
    expect(nitro.tier).toBeUndefined()
  })
})
