import { describe, expect, it } from "vitest"
import { agentCliFrontmatterSchema, composeSpawn } from "@agentproto/harness"
import { MISTRAL_VIBE_MODELS } from "@agentproto/model-catalog"
import type { AgentprotoConfig } from "@agentproto/runtime/config"
import { providerEnvVar } from "@agentproto/runtime/providers-store"
import {
  acpHandleFromSpec,
  ACP_CATALOG,
  resolveAcpSpec,
  binOnPath,
  fallbackBinDirs,
  listAcpGenericAdapters,
  type AcpAgentSpec,
} from "../acp-generic.js"
import { resolveAdapter, toAuthDescriptor } from "../resolve.js"

// ── acpHandleFromSpec: spec → handle mapping ────────────────────────────

describe("acpHandleFromSpec", () => {
  it("mints a schema-valid ACP handle from a minimal spec", () => {
    const handle = acpHandleFromSpec({ slug: "my-agent", bin: "my-agent" })
    expect(handle.protocol).toBe("acp")
    expect(handle.id).toBe("my-agent")
    expect(handle.name).toBe("my-agent")
    expect(handle.bin).toBe("my-agent")
    // The AIP-45 `acp` ref is satisfied (required when protocol=acp).
    expect(handle.acp).toBeTruthy()
    // Passes the full AIP-45 frontmatter schema — identical validity to a
    // hand-authored native ACP adapter.
    expect(agentCliFrontmatterSchema.safeParse(handle).success).toBe(true)
  })

  it("maps bin_args, name, description, and env through", () => {
    const handle = acpHandleFromSpec({
      slug: "gemini-cli",
      name: "Gemini CLI",
      description: "test desc",
      bin: "gemini",
      bin_args: ["--experimental-acp"],
      env: { FOO: "bar" },
    })
    expect(handle.name).toBe("Gemini CLI")
    expect(handle.description).toBe("test desc")
    expect(handle.bin_args).toEqual(["--experimental-acp"])
    expect(handle.env).toEqual({ FOO: "bar" })
  })

  it("wires resumable → capabilities.resumable + native-resume continuation", () => {
    const handle = acpHandleFromSpec({
      slug: "res-agent",
      bin: "res-agent",
      resumable: true,
    })
    expect(handle.capabilities?.resumable).toBe(true)
    expect(handle.session?.mode).toBe("resumable")
    expect(handle.continuation?.default).toBe("native-resume")
  })

  it("leaves resumable off by default (persistent session, no native-resume)", () => {
    const handle = acpHandleFromSpec({ slug: "plain-agent", bin: "plain-agent" })
    expect(handle.capabilities?.resumable).toBe(false)
    expect(handle.session?.mode).toBe("persistent")
    expect(handle.continuation).toBeUndefined()
  })

  it("maps models default + allowed through", () => {
    const handle = acpHandleFromSpec({
      slug: "model-agent",
      bin: "model-agent",
      models: { default: "m-1", allowed: ["m-1", "m-2"] },
    })
    expect(handle.models?.default).toBe("m-1")
    expect(handle.models?.allowed).toEqual(["m-1", "m-2"])
  })

  it("projects the spec provider onto the handle and each allowed model", () => {
    const kimi = ACP_CATALOG.find((e) => e.slug === "kimi-cli")!
    const handle = acpHandleFromSpec(kimi)
    expect(handle.provider).toBe("moonshot")
    expect(handle.models?.default).toBe(kimi.models!.default)
    // With a spec-level provider, allowed ids become { id, provider }
    // bindings — the input `toAuthDescriptor`'s `modelProviders` and the
    // catalog join read.
    expect(handle.models?.allowed).toEqual(
      kimi.models!.allowed!.map((id) => ({ id, provider: "moonshot" })),
    )
    expect(agentCliFrontmatterSchema.safeParse(handle).success).toBe(true)
  })

  it("declares a free-form `model` option so an explicit model passes compose validation", () => {
    const kimi = ACP_CATALOG.find((e) => e.slug === "kimi-cli")!
    const handle = acpHandleFromSpec(kimi)
    expect(handle.options?.find((o) => o.id === "model")?.type).toBe("string")
    // The exact call that used to throw `unknown_option at
    // config.options.model` — a generic ACP agent takes its model over the
    // ACP wire (models.apply default "config"), never via argv, so compose
    // must accept the option and add nothing to binArgs.
    const composed = composeSpawn(handle, { options: { model: "kimi-k2.5" } })
    expect(composed.binArgs).toEqual(["acp"])
  })

  it("projects a fixed billing provider into the auth descriptor (spawn eligibility input)", () => {
    // Regression for the kimi-cli spawn bug: without `provider` on the
    // minted handle, `toAuthDescriptor` returned an EMPTY descriptor, the
    // runtime's `directAuthMethods` presented no auth method on the direct
    // route, and every auth profile (e.g. moonshot/api-key) came back
    // `access_profile_ineligible`.
    const kimi = ACP_CATALOG.find((e) => e.slug === "kimi-cli")!
    const descriptor = toAuthDescriptor(acpHandleFromSpec(kimi))
    expect(descriptor.provider).toBe("moonshot")
    expect(descriptor.modelProviders?.["kimi-k3"]).toBe("moonshot")
  })

  it("throws a clear AIP-45 error for an invalid slug (id pattern)", () => {
    // AIP-45 ids are ≥2 chars, lower-kebab; a 1-char slug fails validation
    // loudly rather than minting a subtly-broken handle.
    expect(() => acpHandleFromSpec({ slug: "a", bin: "a" })).toThrow(/AIP-45/)
  })
})

// ── ACP_CATALOG: every curated entry is valid ───────────────────────────

describe("ACP_CATALOG — mistral-vibe deferred tool discovery", () => {
  // 2026-11-18: with every daemon tool schema loaded eagerly a Vibe session
  // started at 85-88% of its window and was continued fresh on its first turn
  // (an 11-hop loop). Proved live: with deferredTools Vibe found and called a
  // hidden tool via tool_search and stayed at 16%.
  it("declares deferredToolDiscovery, so the daemon self-mount is not forced eager", () => {
    const vibe = ACP_CATALOG.find((e) => e.slug === "mistral-vibe")!
    const handle = acpHandleFromSpec(vibe)
    // `resolveSpawnDeferredTools` (runtime) only forces eager when this flag
    // is absent/false, so declaring it is what lets the role default apply.
    expect(handle.capabilities?.deferredToolDiscovery).toBe(true)
  })

  it("leaves a generic harness without the proof eager (hidden tools would be rejected client-side)", () => {
    const gemini = ACP_CATALOG.find((e) => e.slug === "gemini-cli")!
    const handle = acpHandleFromSpec(gemini)
    expect(handle.capabilities?.deferredToolDiscovery).toBeUndefined()
  })
})

describe("ACP_CATALOG — mistral-vibe models", () => {
  it("defaults to Mistral Large 4 and declares the ids Vibe's own catalog offers", () => {
    const vibe = ACP_CATALOG.find((e) => e.slug === "mistral-vibe")!
    const offered = [...new Set(MISTRAL_VIBE_MODELS.flatMap((m) => [m.id, ...m.aliases]))]
    expect(vibe.models?.default).toBe("mistral-large-4-0")
    expect(vibe.models?.allowed).toEqual(offered)
    expect(vibe.models?.allowed).toContain(vibe.models?.default)
  })

  it("does not declare retired or rejected ids (devstral*, local)", () => {
    const vibe = ACP_CATALOG.find((e) => e.slug === "mistral-vibe")!
    for (const id of vibe.models?.allowed ?? []) {
      expect(id).not.toMatch(/devstral|^local$/)
    }
  })
})

describe("ACP_CATALOG", () => {
  it("is non-empty and has unique slugs", () => {
    expect(ACP_CATALOG.length).toBeGreaterThan(0)
    const slugs = ACP_CATALOG.map((e) => e.slug)
    expect(new Set(slugs).size).toBe(slugs.length)
  })

  it("every entry produces a schema-valid handle and carries an install hint + bin", () => {
    for (const entry of ACP_CATALOG) {
      expect(entry.bin, `${entry.slug} bin`).toBeTruthy()
      expect(entry.install_hint, `${entry.slug} install_hint`).toBeTruthy()
      const handle = acpHandleFromSpec(entry)
      expect(
        agentCliFrontmatterSchema.safeParse(handle).success,
        `${entry.slug} schema`,
      ).toBe(true)
    }
  })
})

// ── resolveAcpSpec: config shadows catalog ──────────────────────────────

describe("resolveAcpSpec", () => {
  const catalogSlug = ACP_CATALOG[0]!.slug

  it("returns a catalog entry with source 'acp-catalog'", async () => {
    const hit = await resolveAcpSpec(catalogSlug, {})
    expect(hit?.source).toBe("acp-catalog")
    expect(hit?.spec.slug).toBe(catalogSlug)
  })

  it("config entry shadows the catalog entry of the same slug", async () => {
    const config: AgentprotoConfig = {
      acpAgents: { [catalogSlug]: { bin: "override-bin" } },
    }
    const hit = await resolveAcpSpec(catalogSlug, config)
    expect(hit?.source).toBe("acp-config")
    expect(hit?.spec.bin).toBe("override-bin")
  })

  it("returns null for an unknown slug", async () => {
    const hit = await resolveAcpSpec("definitely-not-a-real-agent", {})
    expect(hit).toBeNull()
  })
})

// ── resolveAdapter: resolution order npm > config > catalog ──────────────

describe("resolveAdapter — generic ACP fallback", () => {
  it("resolves Command Code with its ACP command and billing provider", async () => {
    const resolved = await resolveAdapter("command-code")
    const { handle } = resolved
    const model = "deepseek/deepseek-v4.1-flash"
    expect(resolved.source).toBe("acp-catalog")
    expect(handle.protocol).toBe("acp")
    expect(handle.bin).toBe("command-code")
    expect(handle.models?.default).toBe(model)
    expect(composeSpawn(handle, { options: { model } }).binArgs).toEqual(["acp"])
    const descriptor = toAuthDescriptor(handle)
    expect(descriptor.provider).toBe("command-code")
    expect(descriptor.modelProviders?.[model]).toBe("command-code")
    expect(providerEnvVar(descriptor.provider!)).toBe("COMMAND_CODE_API_KEY")
  })

  it("falls back to the ACP catalog when no npm package exists", async () => {
    // No `@agentproto/adapter-gemini-cli` package exists, so resolution
    // falls through npm → config → catalog and lands on the catalog.
    const resolved = await resolveAdapter("gemini-cli")
    expect(resolved.source).toBe("acp-catalog")
    expect(resolved.handle.protocol).toBe("acp")
    expect(resolved.handle.bin).toBe("gemini")
  })

  it("npm still wins for a real adapter package (never shadowed by generic)", async () => {
    // claude-code ships a native adapter — it must resolve via npm even
    // though the generic paths run in the same resolver.
    const resolved = await resolveAdapter("claude-code")
    expect(resolved.source).toBe("npm")
  })
})

// ── binOnPath ───────────────────────────────────────────────────────────

describe("binOnPath", () => {
  it("finds a bin that is on PATH", async () => {
    // `node` is guaranteed present in the test runner's PATH.
    expect(await binOnPath("node")).toBe(true)
  })

  it("returns false for a bin that is not installed", async () => {
    expect(await binOnPath("definitely-not-a-real-binary-xyz")).toBe(false)
  })
})

// ── fallbackBinDirs ─────────────────────────────────────────────────────
// `binOnPath` also checks these — the well-known install dirs for the
// package managers `install-hint.ts` drives (uv/pipx/pip --user, cargo, go,
// brew) — so a `uv tool install`/`cargo install`/… run by a long-running
// daemon process is visible on the very next listing even when that
// directory isn't (yet) on the daemon's inherited PATH. See the doc comment
// on `fallbackBinDirs` for the "installed but doesn't show as installed"
// bug this guards against.

describe("fallbackBinDirs", () => {
  it("includes the well-known package-manager install directories", () => {
    const dirs = fallbackBinDirs()
    expect(dirs.some((d) => d.endsWith(".local/bin"))).toBe(true)
    expect(dirs.some((d) => d.endsWith(".cargo/bin"))).toBe(true)
    expect(dirs.some((d) => d.endsWith("go/bin"))).toBe(true)
    expect(dirs).toContain("/opt/homebrew/bin")
    expect(dirs).toContain("/usr/local/bin")
  })
})

// ── listAcpGenericAdapters ──────────────────────────────────────────────

describe("listAcpGenericAdapters", () => {
  it("lists catalog entries with a status and source", async () => {
    const entries = await listAcpGenericAdapters({ config: {} })
    expect(entries.length).toBe(ACP_CATALOG.length)
    for (const e of entries) {
      expect(["ready", "supported"]).toContain(e.status)
      expect(e.source).toBe("acp-catalog")
      expect(e.protocol).toBe("acp")
    }
  })

  it("includes config-defined agents and lets them shadow catalog", async () => {
    const config: AgentprotoConfig = {
      acpAgents: {
        "custom-agent": { bin: "custom", name: "Custom" },
        [ACP_CATALOG[0]!.slug]: { bin: "shadow-bin" },
      },
    }
    const entries = await listAcpGenericAdapters({ config })
    const custom = entries.find((e) => e.slug === "custom-agent")
    expect(custom?.source).toBe("acp-config")
    const shadowed = entries.find((e) => e.slug === ACP_CATALOG[0]!.slug)
    expect(shadowed?.source).toBe("acp-config")
  })

  it("drops slugs listed in excludeSlugs", async () => {
    const exclude = new Set([ACP_CATALOG[0]!.slug])
    const entries = await listAcpGenericAdapters({ config: {}, excludeSlugs: exclude })
    expect(entries.find((e) => e.slug === ACP_CATALOG[0]!.slug)).toBeUndefined()
  })

  it("projects the spec-level billing provider onto the listing and its model details", async () => {
    const config: AgentprotoConfig = {
      acpAgents: {
        "billed-agent": { bin: "billed", provider: "mistral", models: { allowed: ["m-large"] } },
      },
    }
    const entries = await listAcpGenericAdapters({ config })
    const vibe = entries.find((e) => e.slug === "mistral-vibe")
    expect(vibe?.provider).toBe("mistral")
    const billed = entries.find((e) => e.slug === "billed-agent")
    expect(billed?.provider).toBe("mistral")
    expect(billed?.modelDetails).toEqual([{ id: "m-large", provider: "mistral" }])
    // No provider declared → none invented.
    const iflow = entries.find((e) => e.slug === "iflow-cli")
    expect(iflow?.provider).toBeUndefined()
  })

  const specForType: AcpAgentSpec = { slug: "type-check", bin: "type-check" }
  it("spec type stays assignable (compile-time guard)", () => {
    expect(specForType.slug).toBe("type-check")
  })
})
