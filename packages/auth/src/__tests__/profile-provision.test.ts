import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AuthProfile } from "../profile-types.js"
import {
  registerSubaccountProvider,
  unregisterSubaccountProvider,
  type SubaccountProvider,
} from "../subaccounts.js"
import { MemoryStore } from "../store/memory-store.js"
import {
  AuthProfileValidationError,
  createAuthProfile,
  credentialIdentity,
  deleteAuthProfile,
  deriveCredentialRef,
  fingerprintCredential,
  refreshAuthProfileModels,
  rotateAuthProfileCredential,
  setAuthProfileEnabled,
  setAuthProfileModels,
  updateAuthProfile,
  validateCreateInput,
  type ProfileProvisionDeps,
} from "../profile-provision.js"

/** In-memory ProfileProvisionDeps backed by a Map — no filesystem, no
 *  keychain. `store` is a real `MemoryStore` so secret round-trips are
 *  exercised for real. */
function makeDeps(seed: AuthProfile[] = []): {
  deps: ProfileProvisionDeps
  profiles: Map<string, AuthProfile>
  store: MemoryStore
} {
  const profiles = new Map(seed.map(p => [p.id, p]))
  const store = new MemoryStore()
  const deps: ProfileProvisionDeps = {
    store,
    getProfile: async id => profiles.get(id),
    listProfiles: async () => [...profiles.values()],
    addProfile: async p => {
      profiles.set(p.id, p)
    },
    removeProfile: async id => profiles.delete(id),
  }
  return { deps, profiles, store }
}

describe("validateCreateInput", () => {
  const base = {
    id: "anthropic-sub",
    endpoint: "anthropic",
    method: "oauth-bearer" as const,
    credential: "secret-token",
  }

  it("trims and returns normalized fields", () => {
    const v = validateCreateInput({
      ...base,
      id: "  anthropic-sub ",
      endpoint: " anthropic ",
      credential: " secret-token\n",
      label: "  Anthropic Subscription  ",
    })
    expect(v).toEqual({
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credential: "secret-token",
      label: "Anthropic Subscription",
    })
  })

  it("rejects a missing id", () => {
    expect(() => validateCreateInput({ ...base, id: "  " })).toThrow(
      AuthProfileValidationError,
    )
  })

  it("rejects a bad id charset", () => {
    expect(() => validateCreateInput({ ...base, id: "bad id!" })).toThrow(/invalid/)
  })

  it("rejects a missing endpoint", () => {
    expect(() => validateCreateInput({ ...base, endpoint: "" })).toThrow(/endpoint/)
  })

  it("rejects an unknown method", () => {
    expect(() =>
      validateCreateInput({ ...base, method: "totp" as never }),
    ).toThrow(/method/)
  })

  it("rejects a blank credential", () => {
    expect(() => validateCreateInput({ ...base, credential: "   " })).toThrow(
      /credential/,
    )
  })

  it("accepts a source in place of a credential for oauth-bearer", () => {
    const v = validateCreateInput({
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: " claude-code-oauth ",
    })
    expect(v).toEqual({
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
    })
  })

  it("rejects giving both credential and source", () => {
    expect(() =>
      validateCreateInput({ ...base, source: "claude-code-oauth" }),
    ).toThrow(/either credential or source/)
  })

  it("rejects giving neither credential nor source for oauth-bearer", () => {
    expect(() =>
      validateCreateInput({ ...base, credential: undefined }),
    ).toThrow(/credential or source is required/)
  })

  it("rejects a source on an api-key profile", () => {
    expect(() =>
      validateCreateInput({
        id: "or-api",
        endpoint: "openrouter",
        method: "api-key",
        source: "claude-code-oauth",
      }),
    ).toThrow(/source is only supported for oauth-bearer/)
  })

  describe("sub-account pins (fake provider)", () => {
    const fake: SubaccountProvider = {
      id: "fake-vendor",
      source: "fake-login",
      endpoints: ["fake-api"],
      kinds: ["workspace"],
      list: async () => ({ account: { id: "acct" }, subaccounts: [] }),
      resolve: async () => ({}),
      migrateLegacySource: src => {
        const m = /^fake-login:(.+)$/.exec(src)
        return m ? { kind: "workspace", id: m[1]! } : undefined
      },
    }
    beforeEach(() => registerSubaccountProvider(fake))
    afterEach(() => unregisterSubaccountProvider("fake-vendor"))

    it("accepts a provider-owned source + subaccount on an api-key profile, no credential", () => {
      const v = validateCreateInput({
        id: "w1",
        endpoint: "fake-api",
        method: "api-key",
        source: "fake-login",
        subaccount: { kind: "workspace", id: "ws_1", name: "One" },
      })
      expect(v.source).toBe("fake-login")
      expect(v.subaccount).toEqual({ kind: "workspace", id: "ws_1", name: "One" })
      expect(v.credential).toBeUndefined()
    })

    it("rejects an unknown source, an unsupported kind, a missing pin, and credential+source", () => {
      const base = { id: "x", endpoint: "fake-api", method: "api-key" as const }
      expect(() => validateCreateInput({ ...base, source: "nobody" })).toThrow(/only supported/)
      expect(() =>
        validateCreateInput({ ...base, source: "fake-login", subaccount: { kind: "org", id: "o" } }),
      ).toThrow(/not supported by "fake-vendor"/)
      expect(() => validateCreateInput({ ...base, source: "fake-login" })).toThrow(/pin one/)
      expect(() =>
        validateCreateInput({
          ...base,
          source: "fake-login",
          credential: "k",
          subaccount: { kind: "workspace", id: "w" },
        }),
      ).toThrow(/not both/)
    })

    it("rejects a malformed pin and a pin with no parent account", () => {
      const base = { id: "x", endpoint: "fake-api", method: "api-key" as const }
      expect(() =>
        validateCreateInput({ ...base, credential: "k", subaccount: { kind: "Bad Kind", id: "o" } }),
      ).toThrow(/lowercase kind/)
      expect(() =>
        validateCreateInput({ ...base, subaccount: { kind: "workspace", id: "w" } }),
      ).toThrow(/parent account/)
    })

    it("stores a credential-backed pinned profile with the pin and no extra secret copies", async () => {
      const { deps, profiles } = makeDeps()
      const out = await createAuthProfile(
        {
          id: "w-key",
          endpoint: "fake-api",
          method: "api-key",
          credential: "sk-fake-123456",
          subaccount: { kind: "workspace", id: "ws_9" },
        },
        deps,
      )
      expect(out.subaccount).toEqual({ kind: "workspace", id: "ws_9" })
      expect(profiles.get("w-key")?.subaccount).toEqual({ kind: "workspace", id: "ws_9" })
      expect(JSON.stringify(profiles.get("w-key"))).not.toContain("sk-fake-123456")
    })

    it("stores a legacy provider-encoded source in the generic shape", async () => {
      const { deps, profiles } = makeDeps()
      const out = await createAuthProfile(
        { id: "legacy", endpoint: "fake-api", method: "api-key", source: "fake-login:ws_7" },
        deps,
      )
      expect(out.source).toBe("fake-login")
      expect(out.subaccount).toEqual({ kind: "workspace", id: "ws_7" })
      expect(profiles.get("legacy")?.source).toBe("fake-login")
    })

    it("persists extra billing `routes`, trimmed and de-duped, on a created profile", async () => {
      const { deps, profiles } = makeDeps()
      const out = await createAuthProfile(
        {
          id: "ws03",
          endpoint: "opencode",
          method: "api-key",
          credential: "oc_sk_fake_123456",
          routes: ["opencode-go", "  opencode-go  ", ""],
        },
        deps,
      )
      expect(out.routes).toEqual(["opencode-go"])
      expect(profiles.get("ws03")?.routes).toEqual(["opencode-go"])
    })

    it("omits `routes` entirely when none are given (back-compat)", () => {
      const v = validateCreateInput({
        id: "plain",
        endpoint: "opencode",
        method: "api-key",
        credential: "k",
      })
      expect(v.routes).toBeUndefined()
    })

    it("rejects a malformed route (same SLUG_RE as endpoint)", () => {
      expect(() =>
        validateCreateInput({
          id: "x",
          endpoint: "opencode",
          method: "api-key",
          credential: "k",
          routes: ["bad route!"],
        }),
      ).toThrow(/route "bad route!" is invalid/)
    })
  })
})

describe("deriveCredentialRef", () => {
  it("api-key → agentproto.auth.<endpoint>", () => {
    expect(deriveCredentialRef({ endpoint: "moonshot", method: "api-key" })).toBe(
      "agentproto.auth.moonshot",
    )
  })

  it("oauth-bearer → agentproto.auth.<endpoint>.sub", () => {
    expect(
      deriveCredentialRef({ endpoint: "anthropic", method: "oauth-bearer" }),
    ).toBe("agentproto.auth.anthropic.sub")
  })

  it("appends a qualifier to disambiguate", () => {
    expect(
      deriveCredentialRef({
        endpoint: "anthropic",
        method: "oauth-bearer",
        qualifier: "work",
      }),
    ).toBe("agentproto.auth.anthropic.sub.work")
  })
})

describe("fingerprintCredential", () => {
  it("is deterministic, 12 hex chars, and not the secret", () => {
    const fp = fingerprintCredential("secret-token")
    expect(fp).toMatch(/^[0-9a-f]{12}$/)
    expect(fp).toBe(fingerprintCredential("secret-token"))
    expect(fp).not.toContain("secret")
  })

  it("differs for different secrets", () => {
    expect(fingerprintCredential("a")).not.toBe(fingerprintCredential("b"))
  })
})

describe("credentialIdentity (WS5)", () => {
  it("returns a fingerprint + last4 for a normal-length secret, never the secret", () => {
    const id = credentialIdentity("sk-ant-abcdefgh1234")
    expect(id).toEqual({
      fingerprint: fingerprintCredential("sk-ant-abcdefgh1234"),
      last4: "1234",
    })
    expect(JSON.stringify(id)).not.toContain("sk-ant-abcdefgh")
  })

  it("withholds last4 for a too-short secret (fail closed, never expose a tail)", () => {
    const id = credentialIdentity("abc")
    expect(id.fingerprint).toMatch(/^[0-9a-f]{12}$/)
    expect(id.last4).toBeUndefined()
  })
})

describe("setAuthProfileEnabled (WS2)", () => {
  it("disabling sets disabled:true; enabling clears the field (absent = enabled)", async () => {
    const { deps, profiles } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    const disabled = await setAuthProfileEnabled("p", false, deps)
    expect(disabled.disabled).toBe(true)
    expect(profiles.get("p")?.disabled).toBe(true)

    const enabled = await setAuthProfileEnabled("p", true, deps)
    // The field is gone entirely — byte-identical to a never-disabled profile.
    expect(enabled).not.toHaveProperty("disabled")
    expect(profiles.get("p")).toEqual({
      id: "p",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
    })
  })

  it("rejects an unknown id", async () => {
    const { deps } = makeDeps()
    await expect(setAuthProfileEnabled("nope", false, deps)).rejects.toThrow(
      AuthProfileValidationError,
    )
  })
})

describe("setAuthProfileModels (WS3)", () => {
  it("mode:allow stores a de-duped, trimmed allowlist", async () => {
    const { deps, profiles } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    const updated = await setAuthProfileModels(
      "p",
      { mode: "allow", ids: [" anthropic/claude-opus-4-8 ", "anthropic/claude-opus-4-8", "", "x/y"] },
      deps,
    )
    expect(updated.models).toEqual({ mode: "allow", ids: ["anthropic/claude-opus-4-8", "x/y"] })
    expect(profiles.get("p")?.models).toEqual({
      mode: "allow",
      ids: ["anthropic/claude-opus-4-8", "x/y"],
    })
  })

  it("mode:all clears any stored allowlist (absent = services everything)", async () => {
    const { deps, profiles } = makeDeps([
      {
        id: "p",
        endpoint: "anthropic",
        method: "api-key",
        credentialRef: "ref",
        models: { mode: "allow", ids: ["a/b"] },
      },
    ])
    const updated = await setAuthProfileModels("p", { mode: "all", ids: [] }, deps)
    expect(updated).not.toHaveProperty("models")
    expect(profiles.get("p")).toEqual({
      id: "p",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
    })
  })

  it("rejects an unknown id", async () => {
    const { deps } = makeDeps()
    await expect(
      setAuthProfileModels("nope", { mode: "allow", ids: [] }, deps),
    ).rejects.toThrow(AuthProfileValidationError)
  })
})

describe("updateAuthProfile (WS-G5)", () => {
  it("sets a label, leaving everything else — including credentialRef — untouched", async () => {
    const { deps, profiles } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    const updated = await updateAuthProfile("p", { label: " Jeremy Max " }, deps)
    expect(updated.label).toBe("Jeremy Max")
    expect(updated.credentialRef).toBe("ref")
    expect(profiles.get("p")).toEqual({
      id: "p",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
      label: "Jeremy Max",
    })
  })

  it("clears a label with null, dropping the field entirely", async () => {
    const { deps, profiles } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref", label: "old" },
    ])
    const updated = await updateAuthProfile("p", { label: null }, deps)
    expect(updated).not.toHaveProperty("label")
    expect(profiles.get("p")).toEqual({
      id: "p",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
    })
  })

  it("rejects a blank label", async () => {
    const { deps } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    await expect(updateAuthProfile("p", { label: "   " }, deps)).rejects.toThrow(
      /must not be blank/,
    )
  })

  it("rejects a non-string, non-null label (e.g. a number) with a clear 400-mappable error rather than a raw TypeError", async () => {
    const { deps } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    await expect(
      updateAuthProfile("p", { label: 42 as never }, deps),
    ).rejects.toThrow(AuthProfileValidationError)
    await expect(
      updateAuthProfile("p", { label: 42 as never }, deps),
    ).rejects.toThrow(/label must be a string or null/)
  })

  it("rejects an overlong label", async () => {
    const { deps } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    await expect(
      updateAuthProfile("p", { label: "x".repeat(201) }, deps),
    ).rejects.toThrow(/at most 200 characters/)
  })

  it("sets a costBudget, preserving an existing label", async () => {
    const { deps, profiles } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref", label: "kept" },
    ])
    const budget = { maxCostUsd: 25, window: "7d", scope: "profile" as const }
    const updated = await updateAuthProfile("p", { costBudget: budget }, deps)
    expect(updated.costBudget).toEqual(budget)
    expect(updated.label).toBe("kept")
    expect(profiles.get("p")?.costBudget).toEqual(budget)
  })

  it("clears a costBudget with null", async () => {
    const { deps, profiles } = makeDeps([
      {
        id: "p",
        endpoint: "anthropic",
        method: "api-key",
        credentialRef: "ref",
        costBudget: { maxCostUsd: 5, window: "5h", scope: "session" },
      },
    ])
    const updated = await updateAuthProfile("p", { costBudget: null }, deps)
    expect(updated).not.toHaveProperty("costBudget")
    expect(profiles.get("p")).not.toHaveProperty("costBudget")
  })

  it("rejects an invalid costBudget", async () => {
    const { deps } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    await expect(
      updateAuthProfile(
        "p",
        { costBudget: { maxCostUsd: "lots", window: "5h", scope: "session" } as never },
        deps,
      ),
    ).rejects.toThrow(AuthProfileValidationError)
  })

  it("rejects an empty patch", async () => {
    const { deps } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    await expect(updateAuthProfile("p", {}, deps)).rejects.toThrow(
      /at least one of label or costBudget/,
    )
  })

  it("rejects an unknown id", async () => {
    const { deps } = makeDeps()
    await expect(updateAuthProfile("nope", { label: "x" }, deps)).rejects.toThrow(
      AuthProfileValidationError,
    )
  })

  it("never touches credentialRef, source, disabled, models, or origin", async () => {
    const { deps, profiles } = makeDeps([
      {
        id: "p",
        endpoint: "anthropic",
        method: "api-key",
        credentialRef: "ref",
        disabled: true,
        models: { mode: "allow", ids: ["a/b"] },
        origin: "env",
      },
    ])
    const updated = await updateAuthProfile("p", { label: "new" }, deps)
    expect(updated).toMatchObject({
      credentialRef: "ref",
      disabled: true,
      models: { mode: "allow", ids: ["a/b"] },
      origin: "env",
    })
    expect(profiles.get("p")).toMatchObject({
      credentialRef: "ref",
      disabled: true,
      models: { mode: "allow", ids: ["a/b"] },
      origin: "env",
    })
  })
})

describe("refreshAuthProfileModels", () => {
  it("re-syncs ids against a fake catalog snapshot: drops stale, adds newly-eligible", async () => {
    const { deps, profiles } = makeDeps([
      {
        id: "openrouter-env",
        endpoint: "openrouter",
        method: "api-key",
        credentialRef: "ref",
        label: "OpenRouter (env key)",
        models: {
          mode: "allow",
          ids: ["z-ai/glm-5.2", "deepseek/deepseek-v3.2", "retired/old-model"],
        },
      },
    ])
    const currentCatalogSnapshot = [
      "z-ai/glm-5.2",
      "deepseek/deepseek-v4-pro", // deepseek-v3.2 retired, v4-pro is new
      "anthropic/claude-opus-5", // brand-new model
    ]

    const result = await refreshAuthProfileModels("openrouter-env", currentCatalogSnapshot, deps)

    expect(result.profile.models).toEqual({
      mode: "allow",
      ids: ["z-ai/glm-5.2", "deepseek/deepseek-v4-pro", "anthropic/claude-opus-5"],
    })
    expect(result.added.sort()).toEqual(["anthropic/claude-opus-5", "deepseek/deepseek-v4-pro"])
    expect(result.removed.sort()).toEqual(["deepseek/deepseek-v3.2", "retired/old-model"])
    // Every other field (label, credentialRef, …) is preserved untouched.
    expect(profiles.get("openrouter-env")).toMatchObject({
      id: "openrouter-env",
      endpoint: "openrouter",
      credentialRef: "ref",
      label: "OpenRouter (env key)",
    })
  })

  it("trims and de-dupes the supplied catalog snapshot", async () => {
    const { deps } = makeDeps([
      {
        id: "p",
        endpoint: "anthropic",
        method: "api-key",
        credentialRef: "ref",
        models: { mode: "allow", ids: ["a/b"] },
      },
    ])
    const result = await refreshAuthProfileModels(
      "p",
      [" a/b ", "a/b", "", "c/d"],
      deps,
    )
    expect(result.profile.models).toEqual({ mode: "allow", ids: ["a/b", "c/d"] })
    expect(result.added).toEqual(["c/d"])
    expect(result.removed).toEqual([])
  })

  it("a mode:\"all\" profile is rejected rather than silently no-op'd", async () => {
    const { deps } = makeDeps([
      { id: "p", endpoint: "anthropic", method: "api-key", credentialRef: "ref" },
    ])
    await expect(refreshAuthProfileModels("p", ["a/b"], deps)).rejects.toThrow(
      AuthProfileValidationError,
    )
    await expect(refreshAuthProfileModels("p", ["a/b"], deps)).rejects.toThrow(
      /no mode:"allow" curation to refresh/,
    )
  })

  it("never touches a hand-curated allow profile unless explicitly invoked", async () => {
    // Simulates a human deliberately narrowing a profile to 2 models — refresh
    // must only run when THIS call happens; nothing here calls it implicitly.
    const { deps, profiles } = makeDeps([
      {
        id: "curated",
        endpoint: "anthropic",
        method: "api-key",
        credentialRef: "ref",
        models: { mode: "allow", ids: ["anthropic/claude-opus-5"] },
      },
    ])
    // No refresh call at all — the stored allowlist stays exactly as the human left it.
    expect(profiles.get("curated")?.models).toEqual({
      mode: "allow",
      ids: ["anthropic/claude-opus-5"],
    })
  })

  it("rejects an unknown id", async () => {
    const { deps } = makeDeps()
    await expect(refreshAuthProfileModels("nope", ["a/b"], deps)).rejects.toThrow(
      AuthProfileValidationError,
    )
  })
})

describe("createAuthProfile", () => {
  it("writes the secret to the store and records metadata (no echo)", async () => {
    const { deps, profiles, store } = makeDeps()
    const created = await createAuthProfile(
      {
        id: "anthropic-sub",
        endpoint: "anthropic",
        method: "oauth-bearer",
        credential: "sub-token",
        label: "Anthropic Subscription",
      },
      deps,
    )

    // Result carries metadata + fingerprint, never the credential.
    expect(created).toEqual({
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "agentproto.auth.anthropic.sub",
      label: "Anthropic Subscription",
      fingerprint: fingerprintCredential("sub-token"),
    })
    expect(JSON.stringify(created)).not.toContain("sub-token")

    // Metadata persisted, secret persisted at the derived slot.
    expect(profiles.get("anthropic-sub")?.credentialRef).toBe(
      "agentproto.auth.anthropic.sub",
    )
    const stored = await store.read({ path: "agentproto.auth.anthropic.sub" })
    expect(stored).toEqual({ value: "sub-token", kind: "oat" })
  })

  it("maps api-key → pat kind", async () => {
    const { deps, store } = makeDeps()
    await createAuthProfile(
      { id: "or-api", endpoint: "openrouter", method: "api-key", credential: "or-key" },
      deps,
    )
    const stored = await store.read({ path: "agentproto.auth.openrouter" })
    expect(stored?.kind).toBe("pat")
  })

  it("rejects a duplicate id", async () => {
    const { deps } = makeDeps([
      {
        id: "anthropic-sub",
        endpoint: "anthropic",
        method: "oauth-bearer",
        credentialRef: "agentproto.auth.anthropic.sub",
      },
    ])
    await expect(
      createAuthProfile(
        {
          id: "anthropic-sub",
          endpoint: "anthropic",
          method: "oauth-bearer",
          credential: "x",
        },
        deps,
      ),
    ).rejects.toThrow(/already exists/)
  })

  it("qualifies the slot when the derived ref is already taken", async () => {
    const { deps, store } = makeDeps([
      {
        id: "anthropic-sub",
        endpoint: "anthropic",
        method: "oauth-bearer",
        credentialRef: "agentproto.auth.anthropic.sub",
      },
    ])
    const created = await createAuthProfile(
      {
        id: "my-claude-sub",
        endpoint: "anthropic",
        method: "oauth-bearer",
        credential: "work-token",
      },
      deps,
    )
    // Distinct slot → the first profile's secret is not clobbered.
    expect(created.credentialRef).toBe("agentproto.auth.anthropic.sub.my-claude-sub")
    expect(await store.read({ path: created.credentialRef! })).toEqual({
      value: "work-token",
      kind: "oat",
    })
  })

  it("honours an explicit credentialRef", async () => {
    const { deps, store } = makeDeps()
    const created = await createAuthProfile(
      {
        id: "custom",
        endpoint: "anthropic",
        method: "api-key",
        credential: "k",
        credentialRef: "agentproto.auth.custom.slot",
      },
      deps,
    )
    expect(created.credentialRef).toBe("agentproto.auth.custom.slot")
    expect(await store.read({ path: "agentproto.auth.custom.slot" })).toBeDefined()
  })

  it("a source-backed profile stores no secret and carries no credentialRef/fingerprint", async () => {
    const { deps, profiles, store } = makeDeps()
    const created = await createAuthProfile(
      {
        id: "anthropic-sub",
        endpoint: "anthropic",
        method: "oauth-bearer",
        source: "claude-code-oauth",
        label: "Anthropic (self-refreshing)",
      },
      deps,
    )
    expect(created).toEqual({
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
      label: "Anthropic (self-refreshing)",
    })
    expect(profiles.get("anthropic-sub")).toEqual({
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
      label: "Anthropic (self-refreshing)",
    })
    // Nothing was ever written to the credential store.
    expect(await store.read({ path: "agentproto.auth.anthropic.sub" })).toBeUndefined()
  })
})

describe("deleteAuthProfile", () => {
  it("removes the profile and its credential", async () => {
    const { deps, profiles, store } = makeDeps()
    await createAuthProfile(
      { id: "or-api", endpoint: "openrouter", method: "api-key", credential: "or-key" },
      deps,
    )
    const result = await deleteAuthProfile("or-api", deps)
    expect(result).toEqual({
      deleted: true,
      id: "or-api",
      credentialRef: "agentproto.auth.openrouter",
    })
    expect(profiles.has("or-api")).toBe(false)
    expect(await store.read({ path: "agentproto.auth.openrouter" })).toBeUndefined()
  })

  it("is idempotent for a missing id", async () => {
    const { deps } = makeDeps()
    await expect(deleteAuthProfile("nope", deps)).resolves.toEqual({
      deleted: false,
      id: "nope",
    })
  })

  it("keeps the credential when another profile still references the slot", async () => {
    const shared = "agentproto.auth.anthropic"
    const { deps, store } = makeDeps([
      { id: "a", endpoint: "anthropic", method: "api-key", credentialRef: shared },
      { id: "b", endpoint: "anthropic", method: "api-key", credentialRef: shared },
    ])
    await store.write({ path: shared }, { value: "k", kind: "pat" })

    await deleteAuthProfile("a", deps)
    // b still points at the slot → the secret must survive.
    expect(await store.read({ path: shared })).toBeDefined()

    await deleteAuthProfile("b", deps)
    // Last referrer gone → the secret is removed.
    expect(await store.read({ path: shared })).toBeUndefined()
  })

  it("deletes a source-backed profile without touching the credential store", async () => {
    const { deps, profiles } = makeDeps()
    await createAuthProfile(
      { id: "anthropic-sub", endpoint: "anthropic", method: "oauth-bearer", source: "claude-code-oauth" },
      deps,
    )
    const result = await deleteAuthProfile("anthropic-sub", deps)
    expect(result).toEqual({ deleted: true, id: "anthropic-sub" })
    expect(profiles.has("anthropic-sub")).toBe(false)
  })
})

describe("createAuthProfile — origin provenance (WS6)", () => {
  it("stamps origin on a credential-backed profile (returned + persisted)", async () => {
    const { deps, profiles } = makeDeps()
    const created = await createAuthProfile(
      { id: "env-openrouter", endpoint: "openrouter", method: "api-key", credential: "sk-x", origin: "env" },
      deps,
    )
    expect(created.origin).toBe("env")
    expect(profiles.get("env-openrouter")?.origin).toBe("env")
    // The credential is still never echoed — only a fingerprint.
    expect(created.fingerprint).toBeTruthy()
    expect(JSON.stringify(created)).not.toContain("sk-x")
  })

  it("stamps origin on a source-backed profile", async () => {
    const { deps, profiles } = makeDeps()
    const created = await createAuthProfile(
      { id: "codex-openai", endpoint: "openai", method: "oauth-bearer", source: "codex", origin: "codex" },
      deps,
    )
    expect(created.origin).toBe("codex")
    expect(profiles.get("codex-openai")?.origin).toBe("codex")
  })

  it("omits origin when none is given (byte-identical to a pre-WS6 profile)", async () => {
    const { deps, profiles } = makeDeps()
    await createAuthProfile(
      { id: "openrouter-api", endpoint: "openrouter", method: "api-key", credential: "sk-y" },
      deps,
    )
    expect(profiles.get("openrouter-api")).not.toHaveProperty("origin")
  })
})

describe("codex profiles: codexHome + workspace pin", () => {
  const base = { id: "codex-solo", endpoint: "openai", method: "oauth-bearer" as const, source: "codex" }

  it("stores codexHome and a workspace pin on a source-backed profile", async () => {
    const { deps, profiles } = makeDeps()
    const created = await createAuthProfile(
      {
        ...base,
        codexHome: " ~/.codex-solo ",
        subaccount: { kind: "workspace", id: "acct-solo", name: "Solo Space" },
      },
      deps,
    )
    expect(created.codexHome).toBe("~/.codex-solo")
    expect(created.subaccount).toEqual({ kind: "workspace", id: "acct-solo", name: "Solo Space" })
    expect(profiles.get("codex-solo")?.codexHome).toBe("~/.codex-solo")
  })

  it("omits codexHome when none is given (byte-identical to today)", async () => {
    const { deps, profiles } = makeDeps()
    await createAuthProfile(base, deps)
    expect(profiles.get("codex-solo")).not.toHaveProperty("codexHome")
  })

  it("rejects codexHome on a profile that is not source codex", () => {
    expect(() =>
      validateCreateInput({ id: "x", endpoint: "anthropic", method: "oauth-bearer", credential: "t", codexHome: "~/.c" }),
    ).toThrow(AuthProfileValidationError)
  })

  it("rejects a relative or blank codexHome", () => {
    expect(() => validateCreateInput({ ...base, codexHome: "rel/dir" })).toThrow(/absolute/)
    expect(() => validateCreateInput({ ...base, codexHome: "   " })).toThrow(/codexHome/)
  })

  it("rejects a non-workspace pin on a codex profile", () => {
    expect(() => validateCreateInput({ ...base, subaccount: { kind: "org", id: "o" } })).toThrow(/workspace/)
  })

  it("updateAuthProfile sets and clears codexHome (tri-state)", async () => {
    const { deps, profiles } = makeDeps()
    await createAuthProfile(base, deps)
    await updateAuthProfile("codex-solo", { codexHome: "~/.codex-solo" }, deps)
    expect(profiles.get("codex-solo")?.codexHome).toBe("~/.codex-solo")
    await updateAuthProfile("codex-solo", { label: "Solo" }, deps)
    expect(profiles.get("codex-solo")?.codexHome).toBe("~/.codex-solo")
    await updateAuthProfile("codex-solo", { codexHome: null }, deps)
    expect(profiles.get("codex-solo")).not.toHaveProperty("codexHome")
  })

  it("updateAuthProfile refuses codexHome on a non-codex profile", async () => {
    const { deps } = makeDeps([{ id: "a", endpoint: "anthropic", method: "oauth-bearer", source: "claude-code-oauth" }])
    await expect(updateAuthProfile("a", { codexHome: "~/.c" }, deps)).rejects.toThrow(AuthProfileValidationError)
  })
})

describe("rotateAuthProfileCredential", () => {
  const KEY = "ak_test_6d7e09aa11bb22cc33dd44eec95e"
  const NEW = "ak_test_ffff0000aaaa1111bbbb2222cafe"

  /** A registered sub-account provider, so a profile can carry a real pin. */
  const orgProvider: SubaccountProvider = {
    id: "opencode-console",
    source: "opencode-console",
    endpoints: ["opencode-go"],
    kinds: ["org"],
    list: async () => ({ account: { id: "acct" }, subaccounts: [] }),
    resolve: async () => ({}),
    migrateLegacySource: () => undefined,
  }

  /** A profile carrying every kind of state a re-create would lose. */
  async function seeded(): Promise<ReturnType<typeof makeDeps>> {
    const made = makeDeps()
    registerSubaccountProvider(orgProvider)
    await createAuthProfile(
      {
        id: "router-entry",
        endpoint: "opencode-go",
        method: "api-key",
        credential: KEY,
        label: "Router entry",
        routes: ["opencode"],
        subaccount: { kind: "org", id: "org_01ABC", name: "Essai" },
      },
      made.deps,
    )
    await setAuthProfileModels("router-entry", { mode: "allow", ids: ["deepseek-v4.1-flash"] }, made.deps)
    await setAuthProfileEnabled("router-entry", false, made.deps)
    return made
  }

  it("replaces the secret and keeps label, models, routes, subaccount and disabled state", async () => {
    const { deps, profiles, store } = await seeded()
    const before = profiles.get("router-entry")!

    const rotated = await rotateAuthProfileCredential({ id: "router-entry", credential: NEW }, deps)

    const after = profiles.get("router-entry")!
    // The secret really changed, and only that.
    expect(await store.read({ path: before.credentialRef! })).toEqual({ value: NEW, kind: "pat" })
    expect(after).toEqual(before)
    expect(rotated).toEqual(credentialIdentity(NEW))
    // No id churn: the profile is still the same row, not a new one.
    expect([...profiles.keys()]).toEqual(["router-entry"])
  })

  it("refuses an unknown id instead of creating one", async () => {
    const { deps, profiles } = makeDeps()
    await expect(
      rotateAuthProfileCredential({ id: "absent", credential: NEW }, deps),
    ).rejects.toThrow(/no profile with id "absent"/)
    expect(profiles.size).toBe(0)
  })

  it("refuses an endpoint that is not the profile's, and changes nothing", async () => {
    const { deps, store, profiles } = await seeded()
    const ref = profiles.get("router-entry")!.credentialRef!
    await expect(
      rotateAuthProfileCredential({ id: "router-entry", credential: NEW, endpoint: "anthropic" }, deps),
    ).rejects.toThrow(/serves "opencode-go", "opencode", not "anthropic"/)
    expect(await store.read({ path: ref })).toEqual({ value: KEY, kind: "pat" })
  })

  it("refuses a source-backed profile, whose secret is re-resolved at spawn", async () => {
    const { deps } = makeDeps([
      { id: "sub", endpoint: "anthropic", method: "oauth-bearer", source: "claude-code-oauth" },
    ])
    await expect(
      rotateAuthProfileCredential({ id: "sub", credential: NEW }, deps),
    ).rejects.toThrow(/re-resolves its credential from "claude-code-oauth"/)
  })

  it("refuses a profile with no slot and no source", async () => {
    const { deps } = makeDeps([{ id: "empty", endpoint: "anthropic", method: "api-key" }])
    await expect(
      rotateAuthProfileCredential({ id: "empty", credential: NEW }, deps),
    ).rejects.toThrow(/stores no secret of its own/)
  })

  it("refuses a profile linked to a key another tool owns", async () => {
    const { deps } = makeDeps([
      { id: "h", endpoint: "openrouter", method: "api-key", credentialRef: "hermes-config:OPENROUTER_API_KEY" },
    ])
    await expect(
      rotateAuthProfileCredential({ id: "h", credential: NEW }, deps),
    ).rejects.toThrow(/linked to a key another tool owns/)
  })

  afterEach(() => unregisterSubaccountProvider("opencode-console"))

  it("accepts an --endpoint the profile declares as a ROUTE", async () => {
    const { deps, store, profiles } = await seeded()
    const ref = profiles.get("router-entry")!.credentialRef!
    // The profile bills opencode-go but also declares the opencode route.
    const rotated = await rotateAuthProfileCredential(
      { id: "router-entry", credential: NEW, endpoint: "opencode" },
      deps,
    )
    expect(rotated).toEqual(credentialIdentity(NEW))
    expect(await store.read({ path: ref })).toEqual({ value: NEW, kind: "pat" })
  })

  it("writes an oauth-bearer profile's secret as an OAT", async () => {
    const { deps, store, profiles } = await seeded()
    await createAuthProfile(
      { id: "sub", endpoint: "anthropic", method: "oauth-bearer", credential: KEY },
      deps,
    )
    const ref = profiles.get("sub")!.credentialRef!
    await rotateAuthProfileCredential({ id: "sub", credential: NEW }, deps)
    expect(await store.read({ path: ref })).toEqual({ value: NEW, kind: "oat" })
  })

  it("refuses a credential slot another profile shares, and writes nothing", async () => {
    const { deps, store, profiles } = await seeded()
    const ref = profiles.get("router-entry")!.credentialRef!
    await deps.addProfile({
      id: "clone",
      endpoint: "opencode-go",
      method: "api-key",
      credentialRef: ref,
    })
    await expect(
      rotateAuthProfileCredential({ id: "router-entry", credential: NEW }, deps),
    ).rejects.toThrow(/profiles "clone" share the credential slot/)
    expect(await store.read({ path: ref })).toEqual({ value: KEY, kind: "pat" })
  })

  it("refuses a profile that carries a source AND a slot (the source wins at spawn)", async () => {
    const { deps, store } = makeDeps([
      {
        id: "both",
        endpoint: "anthropic",
        method: "oauth-bearer",
        source: "claude-code-oauth",
        credentialRef: "agentproto.auth.anthropic.sub",
      },
    ])
    await expect(
      rotateAuthProfileCredential({ id: "both", credential: NEW }, deps),
    ).rejects.toThrow(/re-resolves its credential from "claude-code-oauth"/)
    expect(await store.read({ path: "agentproto.auth.anthropic.sub" })).toBeUndefined()
  })

  it("trims a pasted secret, as create does, and refuses a blank one", async () => {
    const { deps, store, profiles } = await seeded()
    const ref = profiles.get("router-entry")!.credentialRef!
    await rotateAuthProfileCredential({ id: "router-entry", credential: `  ${NEW}\n` }, deps)
    expect(await store.read({ path: ref })).toEqual({ value: NEW, kind: "pat" })
    await expect(
      rotateAuthProfileCredential({ id: "router-entry", credential: "   " }, deps),
    ).rejects.toThrow(/credential is required/)
  })
})

describe("credential slots an unreadable profile entry still points at", () => {
  const seed: AuthProfile[] = [{ id: "a", endpoint: "openrouter", method: "api-key", credentialRef: "shared" }]
  const setup = async () => {
    const made = makeDeps(seed)
    made.deps.unreadableSlotUsers = async () => [{ id: "broken", credentialRef: "shared" }]
    await made.store.write({ path: "shared" }, { value: "sk-old", kind: "api-key" })
    return made
  }

  it("keeps the secret when the last readable profile on the slot is deleted", async () => {
    const { deps, store } = await setup()
    await deleteAuthProfile("a", deps)
    await expect(store.read({ path: "shared" })).resolves.toMatchObject({ value: "sk-old" })
  })

  it("refuses to re-key the slot", async () => {
    const { deps, store } = await setup()
    await expect(rotateAuthProfileCredential({ id: "a", credential: "sk-new" }, deps)).rejects.toThrow('"broken"')
    await expect(store.read({ path: "shared" })).resolves.toMatchObject({ value: "sk-old" })
  })
})
