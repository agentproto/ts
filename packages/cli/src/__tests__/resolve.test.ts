import { describe, expect, it, vi } from "vitest"
import { createRequire } from "node:module"
import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  resolveAdapter,
  isBrowserServiceAdapter,
  listInstalledAdapters,
  listAdaptersWithCatalog,
  billingCredentialHint,
  toAuthDescriptor,
  _importPackageManuallyForTests,
  _looksLikeStaleNegativePackageJsonCacheForTests,
  _pickPackageEntryForTests,
  _resetLastKnownGoodForTests,
  _setLastKnownGoodTtlMsForTests,
  _setWorkspaceRootForTests,
} from "../registry/resolve.js"
import { CATALOG, traitsHint } from "../registry/catalog.js"

// Regression test for a real bug: `createProprietaryProtocolArm` (inside
// @agentproto/driver-agent-cli, a package that deliberately does NOT
// depend on any specific adapter) re-imports `handle.harness` a second
// time at session-start. A bare package-name specifier resolves fine from
// THIS module (packages/cli lists every known adapter as a
// devDependency) but fails to resolve from driver-agent-cli's own module
// location, because Node's bare-specifier resolution walks up ancestor
// `node_modules` starting from the IMPORTING module, not this one.
// `resolveAdapter` must rewrite `protocol: "proprietary"` handles'
// `harness` field to an absolute, fully-resolved URL so the second import
// always succeeds regardless of which module performs it.
describe("resolveAdapter — proprietary adapter re-import fix", () => {
  it("rewrites a proprietary handle's `harness` to an absolute, importable URL", { timeout: 15_000 }, async () => {
    const resolved = await resolveAdapter("mastracode-inprocess")
    expect(resolved.handle.protocol).toBe("proprietary")
    expect(resolved.handle.harness).toMatch(/dist\/index\.mjs$/)

    // The actual failure mode this fix closes: a SECOND import of
    // `handle.harness`, from any module, must succeed — not just the one
    // resolveAdapter() itself already performed above.
    const mod = (await import(resolved.handle.harness!)) as Record<string, unknown>
    expect(typeof mod.createAgentCliClient).toBe("function")
  })

  it("leaves a non-proprietary handle's `harness` field untouched (undefined)", async () => {
    const resolved = await resolveAdapter("mastracode")
    expect(resolved.handle.protocol).toBe("print")
    expect(resolved.handle.harness).toBeUndefined()
  })
})

// `adapter_list` (the daemon MCP tool + GET /adapters) serialises exactly
// what `listInstalledAdapters()` returns. Each entry now carries the
// adapter's declared `modes[]` projected to the UI-safe subset with an
// honest support `status` — so a declared-but-no-op mode is visible to
// clients instead of being silently accepted. hermes' `lean` mode is the
// canonical measured no-op (see adapters/hermes/src/index.ts).
describe("listInstalledAdapters — mode status projection", () => {
  it("surfaces hermes' lean mode as status 'noop' with a status_note", { timeout: 15_000 }, async () => {
    const adapters = await listInstalledAdapters()
    const hermes = adapters.find((a) => a.slug === "hermes")
    expect(hermes).toBeDefined()

    const lean = hermes?.modes.find((m) => m.id === "lean")
    expect(lean).toBeDefined()
    expect(lean?.status).toBe("noop")
    expect(lean?.status_note).toBeTruthy()

    // A mode without an explicit status normalises to "active" (never
    // left statusless), so clients can rely on the field always being set.
    const def = hermes?.modes.find((m) => m.id === "default")
    expect(def?.status).toBe("active")
  })
})

// `routeSelection` (AIP-45 launch-menu drill-down, WP1) rides the same
// `adapter_list` projection as `modes`/`modelDetails`: a capability-derived
// spawn/config drill-down reads it to decide whether the connection step is a
// real route choice (`"free"`) or a read-only badge (`"derived-from-model"`,
// where the endpoint falls out of the model id's vendor prefix). This asserts
// the shipped manifests are classified — and projected — as intended.
describe("listInstalledAdapters — routeSelection projection", () => {
  it("projects the Claude adapters as free (route is an independent choice)", { timeout: 15_000 }, async () => {
    const adapters = await listInstalledAdapters()
    for (const slug of ["claude-code", "claude-sdk"]) {
      const a = adapters.find((x) => x.slug === slug)
      expect(a, `${slug} should be installed`).toBeDefined()
      expect(a?.routeSelection).toBe("free")
    }
  })

  it("projects hermes as derived-from-model (route falls out of the model prefix)", async () => {
    const adapters = await listInstalledAdapters()
    const hermes = adapters.find((a) => a.slug === "hermes")
    expect(hermes).toBeDefined()
    expect(hermes?.routeSelection).toBe("derived-from-model")
  })

  it("classifies every by-model router present as derived-from-model", async () => {
    const adapters = await listInstalledAdapters()
    // Any of these that resolved in this checkout must be derived-from-model —
    // a present-but-misclassified router fails loudly; an absent one is skipped
    // (not every optional adapter is built in every checkout).
    for (const slug of ["mastracode", "mastracode-inprocess", "pi", "opencode", "mastra-agent"]) {
      const a = adapters.find((x) => x.slug === slug)
      if (a) expect(a.routeSelection, `${slug}`).toBe("derived-from-model")
    }
  })

  it("back-compat: an adapter that declares no routeSelection (codex) leaves it undefined ⇒ free default", async () => {
    const adapters = await listInstalledAdapters()
    const codex = adapters.find((a) => a.slug === "codex")
    expect(codex).toBeDefined()
    expect(codex?.routeSelection).toBeUndefined()
  })
})

describe("listInstalledAdapters — spawnEnforcedPostures projection", () => {
  it("lists the postures claude-code enforces through its isolated settings", { timeout: 15_000 }, async () => {
    const adapters = await listInstalledAdapters()
    const claude = adapters.find((a) => a.slug === "claude-code")
    expect(claude).toBeDefined()
    expect([...(claude?.spawnEnforcedPostures ?? [])].sort()).toEqual(["accept-edits", "bypass", "plan", "read-only"])
  })

  it("lists opencode's permission-config postures when it is built here", async () => {
    const adapters = await listInstalledAdapters()
    const opencode = adapters.find((a) => a.slug === "opencode")
    if (opencode) {
      expect([...(opencode.spawnEnforcedPostures ?? [])].sort()).toEqual(["accept-edits", "bypass", "read-only"])
    }
  })

  it("omits the field for an adapter with no spawn-config enforcement (hermes)", async () => {
    const adapters = await listInstalledAdapters()
    const hermes = adapters.find((a) => a.slug === "hermes")
    expect(hermes).toBeDefined()
    expect(hermes?.spawnEnforcedPostures).toBeUndefined()
  })
})

// The operator-visible bug this splits apart: `models.allowed` used to be a
// flat string, so a manifest could declare a gateway model id (Moonshot's
// kimi-k2.7-code) but had nowhere to say it needs claude-sdk's `moonshot`
// mode to actually route there — picking it from a flattened "slug · model"
// picker spawned in the adapter's default mode (native Anthropic), sending
// a Moonshot model id to the wrong provider. AIP-45's structured
// `{id, provider, mode}` form (declared on claude-sdk in
// adapters/claude-sdk/src/index.ts) closes that gap; `modelDetails` is
// where it's projected for every consumer (daemon HTTP/MCP `adapter_list`,
// the VS Code picker). This test fails without the fix: before it,
// `AdapterInfo` had no `modelDetails` field at all and the manifest could
// only declare bare strings, so there was no `mode`/`provider` to assert.
describe("listInstalledAdapters — structured models.allowed (provider/mode)", () => {
  it("projects claude-sdk's kimi-k2.7-code with its moonshot provider (runtime-routed, no manifest mode binding)", async () => {
    const adapters = await listInstalledAdapters()
    const claudeSdk = adapters.find((a) => a.slug === "claude-sdk")
    expect(claudeSdk).toBeDefined()

    const kimi = claudeSdk?.modelDetails.find((m) => m.id === "kimi-k2.7-code")
    expect(kimi).toBeDefined()
    expect(kimi?.provider).toBe("moonshot")
    // Gateway routing is now resolved at runtime from the session `route` axis;
    // the manifest no longer hard-codes a gateway mode binding.
    expect(kimi?.mode).toBeUndefined()

    // The flat `models: string[]` field is untouched by this change — every
    // existing consumer of that contract keeps working, id-for-id.
    expect(claudeSdk?.models).toContain("kimi-k2.7-code")
  })

  it("leaves a native Anthropic model with no mode binding — it needs no gateway switch", async () => {
    const adapters = await listInstalledAdapters()
    const claudeSdk = adapters.find((a) => a.slug === "claude-sdk")

    const sonnet = claudeSdk?.modelDetails.find((m) => m.id === "claude-sonnet-5")
    expect(sonnet?.provider).toBe("anthropic")
    expect(sonnet?.mode).toBeUndefined()
  })

  // Back-compat: codex's manifest still declares `models.allowed` as bare
  // strings (untouched by this PR) — it must keep listing/spawning exactly
  // as before, and must report an unstated provider rather than a guessed
  // one (a wrong-but-confident guess would bill the wrong account).
  it("back-compat: a bare-string models.allowed (codex) still lists, with no provider guessed", async () => {
    const adapters = await listInstalledAdapters()
    const codex = adapters.find((a) => a.slug === "codex")
    expect(codex).toBeDefined()
    expect(codex?.models).toContain("gpt-5-codex")

    const entry = codex?.modelDetails.find((m) => m.id === "gpt-5-codex")
    expect(entry).toEqual({ id: "gpt-5-codex" })
  })
})

// `toAuthDescriptor` projects the manifest billing-auth fields into the
// runtime's `AdapterAuthDescriptor`. For model-derived-api-key adapters
// (opencode), the flag must flow through so the catalog join and spawn
// eligibility know api-key auth is presentable on the model-derived route.
describe("toAuthDescriptor", () => {
  it("projects modelDerivedApiKey and per-model providers", { timeout: 15_000 }, async () => {
    const resolved = await resolveAdapter("opencode")
    const descriptor = toAuthDescriptor(resolved.handle)
    expect(descriptor.modelDerivedApiKey).toBe(true)
    expect(descriptor.modelProviders).toBeDefined()
    // No model id is pinned: the allowed list follows the pinned catalog.
    // A `<provider>/<model>` id for a first-party vendor maps to that vendor.
    const entries = Object.entries(descriptor.modelProviders ?? {})
    expect(entries.length).toBeGreaterThan(0)
    const firstParty = entries.filter(([id]) => ["anthropic", "openai", "openrouter"].includes(id.split("/")[0]!))
    expect(firstParty.length).toBeGreaterThan(0)
    for (const [id, provider] of firstParty) expect(provider, id).toBe(id.split("/")[0])
  })

  it("drops unrecognized provider strings instead of guessing", () => {
    const descriptor = toAuthDescriptor({
      provider: "not-a-real-provider",
      models: {
        allowed: [
          { id: "foo/bar", provider: "also-not-real" },
        ],
      },
    } as unknown as Awaited<ReturnType<typeof resolveAdapter>>["handle"])
    expect(descriptor.provider).toBeUndefined()
    expect(Object.keys(descriptor.modelProviders ?? {})).toHaveLength(0)
  })
})

// Incident regression: a real `pnpm build` (or `tsup --watch`) rewriting an
// adapter's dist mid-request made `resolveAdapter` throw, and the daemon
// reported an installed, working adapter as "not installed" — see the PR
// description for the live-probe evidence that `tsup`'s `clean: true`
// genuinely deletes `dist/*` before rewriting it (not just briefly
// unreadable), so a disk-existence check can't tell "rebuilding" from
// "uninstalled" apart. These tests corrupt a REAL adapter's REAL dist file
// (no mocking of `resolveAdapter` itself) to reproduce both windows.
//
// "opencode" and "pi" are used here (not touched by real resolution
// anywhere else in this package's test suite) so mutating their dist files
// can't race a concurrently-running test file.
const requireFromHere = createRequire(import.meta.url)

async function withMutatedDist<T>(
  packageName: string,
  mutate: "delete" | "truncate",
  fn: () => Promise<T>
): Promise<T> {
  const distPath = requireFromHere.resolve(packageName)
  const original = await fs.readFile(distPath)
  try {
    if (mutate === "delete") {
      await fs.unlink(distPath)
    } else {
      await fs.writeFile(distPath, "{")
    }
    return await fn()
  } finally {
    await fs.writeFile(distPath, original)
  }
}

describe("resolveAdapter — last-known-good fallback for a mid-rebuild adapter", () => {
  it("prefers the cached handle over reporting a previously-resolved adapter as not-installed", async () => {
    _resetLastKnownGoodForTests()
    const first = await resolveAdapter("opencode")
    expect(first.stale).toBeUndefined()

    await withMutatedDist("@agentproto/adapter-opencode", "delete", async () => {
      // The dominant window this PR fixes: tsup's clean step deletes the
      // file outright (see the PR description's live-probe measurements),
      // so a fresh resolveAdapter() call throws a plain module-not-found —
      // exactly like an uninstalled package, by disk state alone.
      const second = await resolveAdapter("opencode")
      expect(second.stale).toBe(true)
      expect(second.handle).toEqual(first.handle)
      expect(second.source).toBe(first.source)
    })
  })

  it("does not report the fallback as plain 'ready' in adapter_list — a distinct status, no install advice", async () => {
    _resetLastKnownGoodForTests()
    await resolveAdapter("opencode")

    await withMutatedDist("@agentproto/adapter-opencode", "delete", async () => {
      const listed = await listAdaptersWithCatalog(CATALOG)
      const entry = listed.find((a) => a.slug === "opencode")
      expect(entry).toBeDefined()
      expect(entry?.status).not.toBe("ready")
      expect(entry?.status).not.toBe("supported")
      expect(entry?.status).toBe("unresolvable")
      expect(entry?.hint ?? "").not.toMatch(/agentproto install/i)
    })
  })
})

describe("listAdaptersWithCatalog — structured hint fields", () => {
  it("a catalog hint carries its traits and no hintCode", async () => {
    const catalog = [
      {
        slug: "totally-not-a-real-adapter-xyz",
        name: "Fake Adapter",
        description: "does not exist",
        packageName: "@agentproto/adapter-totally-not-a-real-adapter-xyz",
        ...traitsHint("multi-provider", "ACP", "resumable"),
      },
    ]
    const entry = (await listAdaptersWithCatalog(catalog)).find((a) => a.slug === "totally-not-a-real-adapter-xyz")
    expect(entry?.hint).toBe("multi-provider · ACP · resumable")
    expect(entry?.traits).toEqual(["multi-provider", "ACP", "resumable"])
    expect(entry?.hintCode).toBeUndefined()
  })

  it("a hint that no longer matches its traits is sent without them", async () => {
    const catalog = [
      {
        slug: "totally-not-a-real-adapter-xyz",
        name: "Fake Adapter",
        description: "does not exist",
        packageName: "@agentproto/adapter-totally-not-a-real-adapter-xyz",
        hint: "something else",
        traits: ["a", "b"],
      },
    ]
    const entry = (await listAdaptersWithCatalog(catalog)).find((a) => a.slug === "totally-not-a-real-adapter-xyz")
    expect(entry?.hint).toBe("something else")
    expect(entry?.traits).toBeUndefined()
  })

  it("the billing hint keeps its exact English text and contains both commands", () => {
    const { hint, commands } = billingCredentialHint("claude-code", "anthropic")
    expect(commands).toEqual({
      apiKey: "agentproto auth provider set anthropic <api-key> --harness claude-code",
      subscription: "agentproto config set defaults.harnesses.claude-code.auth.source claude-code-oauth",
    })
    expect(hint).toBe(
      "no billing credential configured — API key: " +
        "`agentproto auth provider set anthropic <api-key> --harness claude-code`; " +
        "subscription: log in to the harness CLI, then " +
        "`agentproto config set defaults.harnesses.claude-code.auth.source claude-code-oauth` " +
        "(see `agentproto auth --help`)",
    )
    expect(hint).toContain(commands.apiKey)
    expect(hint).toContain(commands.subscription)
    expect(billingCredentialHint("x", undefined).commands.apiKey).toContain("<provider>")
  })

  it("a catalog-hint row carries hint and traits, but no hintCode and no hintCommands; every listed row keeps the billing invariant", async () => {
    const catalog = [
      {
        slug: "totally-not-a-real-adapter-xyz",
        name: "Fake Adapter",
        description: "does not exist",
        packageName: "@agentproto/adapter-totally-not-a-real-adapter-xyz",
        ...traitsHint("a", "b"),
      },
    ]
    const listed = await listAdaptersWithCatalog(catalog)
    const fake = listed.find((a) => a.slug === "totally-not-a-real-adapter-xyz")
    expect(fake?.hint).toBe("a · b")
    expect(fake?.traits).toEqual(["a", "b"])
    expect(fake?.hintCode).toBeUndefined()
    expect(fake?.hintCommands).toBeUndefined()
    // Holds for whichever installed adapters this machine lists, whatever
    // credentials they have: commands exist exactly with the billing code,
    // and such a row never carries traits.
    for (const row of listed) {
      expect(row.hintCommands !== undefined, row.slug).toBe(row.hintCode === "billing-credential-missing")
      if (row.hintCode === "billing-credential-missing") expect(row.traits, row.slug).toBeUndefined()
    }
  })

  it("an unresolvable row has hintCode import-failed and no traits", { timeout: 15_000 }, async () => {
    _resetLastKnownGoodForTests()
    await resolveAdapter("opencode")
    await withMutatedDist("@agentproto/adapter-opencode", "delete", async () => {
      const entry = (await listAdaptersWithCatalog(CATALOG)).find((a) => a.slug === "opencode")
      expect(entry?.status).toBe("unresolvable")
      expect(entry?.hintCode).toBe("import-failed")
      expect(entry?.hintCommands).toBeUndefined()
      expect(entry?.traits).toBeUndefined()
    })
  })
})

describe("catalog traits", () => {
  it("every catalog hint is exactly its traits joined", () => {
    for (const e of CATALOG) {
      if (e.hint === undefined) continue
      expect(e.traits, e.slug).toBeDefined()
      expect(e.traits!.join(" · "), e.slug).toBe(e.hint)
    }
  })
})

describe("resolveAdapter — regression: a never-resolved adapter is unaffected", () => {
  it("a genuinely unknown slug still throws the classic 'could not load adapter' error", async () => {
    await expect(
      resolveAdapter("totally-not-a-real-adapter-xyz")
    ).rejects.toThrow(/could not load adapter/)
  })

  it("listAdaptersWithCatalog still reports a never-resolved catalog entry as 'supported' (not installed)", async () => {
    const fakeCatalog = [
      {
        slug: "totally-not-a-real-adapter-xyz",
        name: "Fake Adapter",
        description: "does not exist, for the regression test",
        packageName: "@agentproto/adapter-totally-not-a-real-adapter-xyz",
      },
    ]
    const listed = await listAdaptersWithCatalog(fakeCatalog)
    const entry = listed.find((a) => a.slug === "totally-not-a-real-adapter-xyz")
    expect(entry?.status).toBe("supported")
    expect(entry?.version).toBe("not installed")
  })
})

// jcode is built locally (adapters/jcode/dist/index.mjs exists in this
// checkout) but is deliberately NOT listed as a dependency of packages/cli
// and is not published to npm (confirmed via `npm view` returning E404) —
// the real-world "adapter under active development" scenario workspace-local
// resolution exists for. This is a smoke test only: it doesn't assert
// `resolved.source`, because vitest's own module runner can see pnpm's
// `.pnpm/node_modules` virtual store (which holds a symlink for every
// workspace package, dependency-declared or not) in a way a real production
// Node process launched by the daemon does not — so whether THIS resolution
// happens to land on the npm branch or the workspace-local branch is an
// artifact of the test runner, not something worth pinning. The deterministic
// coverage of the workspace-local branch itself lives in the fixture-based
// suite below, which forces the npm miss so there's no ambiguity about which
// branch ran.
describe("resolveAdapter — workspace-local resolution, real-world smoke test", () => {
  it("resolves jcode (built locally, not an npm/declared-dependency package) without throwing", async () => {
    const resolved = await resolveAdapter("jcode")
    expect(resolved.handle.name).toBe("jcode")
    expect(resolved.handle.protocol).toBe("print")
  })
})

// Deterministic coverage: a scratch `<tmp>/adapters/<slug>/dist/index.mjs`
// fixture under a slug that can never resolve via npm/node_modules (it's
// not a real package name anywhere), with `_setWorkspaceRootForTests`
// forcing `findWorkspaceRoot()` to point at the scratch dir instead of
// walking this repo's own tree. This removes the real-world smoke test's
// ambiguity about which branch actually ran.
async function withFixtureWorkspaceAdapter<T>(
  slug: string,
  handleSource: string,
  fn: (root: string) => Promise<T>
): Promise<T> {
  const root = await fs.mkdtemp(join(tmpdir(), "agentproto-workspace-local-"))
  const restoreRoot = _setWorkspaceRootForTests(root)
  try {
    const distDir = join(root, "adapters", slug, "dist")
    await fs.mkdir(distDir, { recursive: true })
    await fs.writeFile(join(distDir, "index.mjs"), handleSource)
    return await fn(root)
  } finally {
    restoreRoot()
    await fs.rm(root, { recursive: true, force: true })
  }
}

describe("resolveAdapter — workspace-local resolution (fixture, deterministic)", () => {
  it("falls back to a workspace-local build when npm/node_modules resolution misses", async () => {
    _resetLastKnownGoodForTests()
    await withFixtureWorkspaceAdapter(
      "fixture-workspace-adapter",
      `export const fixtureWorkspaceAdapter = { name: "fixture-workspace-adapter", protocol: "print", version: "0.0.1" };\n`,
      async () => {
        const resolved = await resolveAdapter("fixture-workspace-adapter")
        expect(resolved.source).toBe("file")
        expect(resolved.packageName).toBe("@agentproto/adapter-fixture-workspace-adapter")
        expect(resolved.handle.name).toBe("fixture-workspace-adapter")
        expect(resolved.handle.protocol).toBe("print")
      }
    )
  })

  it("listInstalledAdapters() surfaces the workspace-local fixture alongside npm-resolved ones", async () => {
    await withFixtureWorkspaceAdapter(
      "fixture-workspace-adapter",
      `export const fixtureWorkspaceAdapter = { name: "fixture-workspace-adapter", protocol: "print", version: "0.0.1" };\n`,
      async () => {
        const adapters = await listInstalledAdapters()
        const fixture = adapters.find((a) => a.slug === "fixture-workspace-adapter")
        expect(fixture).toBeDefined()
        expect(fixture?.packageName).toBe("@agentproto/adapter-fixture-workspace-adapter")
        // Nothing was loaded from npm for a workspace-local adapter, but the
        // reported name must still be the npm-installable adapter- name,
        // never a harness- one (no @agentproto/harness-* package exists on
        // npm today, so reinstall hints pointing at one are dead ends).
        expect(
          (fixture?.packageName ?? "").startsWith("@agentproto/adapter-")
        ).toBe(true)

        // Sanity: a normal npm-resolved adapter is still present in the same list.
        expect(adapters.find((a) => a.slug === "claude-code")).toBeDefined()
      }
    )
  })

  it("does not shadow an adapter that already resolves via npm/node_modules", async () => {
    // claude-code has a local dist build in this checkout too (every
    // first-party adapter does), but it's already resolvable via its
    // `workspace:*` dependency in packages/cli/package.json — that npm/
    // node_modules path must keep winning, unaffected by the workspace-root
    // override, since npm resolution is only bypassed on an actual miss.
    await withFixtureWorkspaceAdapter(
      "fixture-workspace-adapter",
      `export const fixtureWorkspaceAdapter = { name: "fixture-workspace-adapter", protocol: "print", version: "0.0.1" };\n`,
      async () => {
        const resolved = await resolveAdapter("claude-code")
        expect(resolved.source).toBe("npm")
      }
    )
  })
})

describe("resolveAdapter — last-known-good is bounded by a TTL, not disk existence", () => {
  it("stops trusting a stale resolution once the TTL elapses, so a genuinely-removed adapter is reported as not-installed again", async () => {
    _resetLastKnownGoodForTests()
    const restoreTtl = _setLastKnownGoodTtlMsForTests(20)
    try {
      await resolveAdapter("opencode") // primes the cache while the dist file is intact

      await withMutatedDist("@agentproto/adapter-opencode", "delete", async () => {
        await new Promise((r) => setTimeout(r, 80)) // outlive the 20ms TTL
        await expect(resolveAdapter("opencode")).rejects.toThrow()

        const listed = await listAdaptersWithCatalog(CATALOG)
        const entry = listed.find((a) => a.slug === "opencode")
        expect(entry?.status).toBe("supported")
        expect(entry?.status).not.toBe("unresolvable")
        expect(entry?.status).not.toBe("ready")
      })
    } finally {
      restoreTtl()
    }
  })
})

// ── manual package resolution (cold-install bootstrap fix) ──────────────────
//
// Regression coverage for the 2026-08-07 cold-install blocker: on Node ≥23
// the module resolver caches a FAILED package.json read process-wide, so the
// `agentproto install <slug>` bootstrap flow — resolve (fails, populating the
// negative cache) → `npm i -g` → resolve again in the SAME process — died on
// the first invocation with "Cannot find package '…/adapter-<slug>/index.js'"
// and demanded a rerun. The fix (`importFresh`'s last-resort fallback) walks
// the @agentproto namespace roots with plain fs reads — no resolver, no
// cache — and imports the entry by absolute file URL. The cache itself can't
// be poisoned deterministically from a test on Node 22 (it doesn't cache the
// negative there), so these tests pin the fallback's own behavior: it must
// find and import a package that Node's resolver never could.

describe("_pickPackageEntryForTests — entry selection from a manifest", () => {
  it("resolves the real adapter shape: exports subpath map with conditions", () => {
    expect(
      _pickPackageEntryForTests({
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            import: "./dist/index.mjs",
            default: "./dist/index.mjs",
          },
          "./package.json": "./package.json",
        },
        main: "dist/index.mjs",
      }),
    ).toBe("./dist/index.mjs")
  })

  it("accepts a bare-string exports target", () => {
    expect(_pickPackageEntryForTests({ exports: "./lib/entry.js" })).toBe(
      "./lib/entry.js",
    )
  })

  it("accepts a conditions-only exports object (no '.' subpath)", () => {
    expect(
      _pickPackageEntryForTests({ exports: { import: "./esm.mjs", require: "./cjs.cjs" } }),
    ).toBe("./esm.mjs")
  })

  it("accepts an exports fallback array", () => {
    expect(
      _pickPackageEntryForTests({
        exports: [null, { import: "./dist/index.mjs" }],
      }),
    ).toBe("./dist/index.mjs")
  })

  it("skips a types-only exports entry and falls back to module, then main", () => {
    expect(
      _pickPackageEntryForTests({
        exports: { ".": { types: "./dist/index.d.ts" } },
        module: "./dist/index.mjs",
      }),
    ).toBe("./dist/index.mjs")
    expect(
      _pickPackageEntryForTests({
        exports: { ".": { types: "./dist/index.d.ts" } },
        main: "dist/index.js",
      }),
    ).toBe("dist/index.js")
  })

  it("defaults to index.js when nothing is declared", () => {
    expect(_pickPackageEntryForTests({})).toBe("index.js")
  })
})

describe("_importPackageManuallyForTests — uncached walk + file-URL import", () => {
  async function makeFakeAdapterRoot(marker: string): Promise<string> {
    // Mimics a global-install tree's node_modules/@agentproto root.
    const root = await fs.mkdtemp(join(tmpdir(), "agp-manual-resolve-"))
    const pkgDir = join(root, "adapter-cold-boot")
    await fs.mkdir(join(pkgDir, "dist"), { recursive: true })
    await fs.writeFile(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@agentproto/adapter-cold-boot",
        type: "module",
        exports: { ".": { import: "./dist/index.mjs", default: "./dist/index.mjs" } },
      }),
    )
    await fs.writeFile(
      join(pkgDir, "dist", "index.mjs"),
      `export const coldBoot = { name: ${JSON.stringify(marker)}, protocol: "acp" }\n`,
    )
    return root
  }

  it("imports a package Node's resolver has never seen, via explicit roots", async () => {
    const root = await makeFakeAdapterRoot("cold-boot-marker")
    try {
      const mod = await _importPackageManuallyForTests(
        "@agentproto/adapter-cold-boot",
        [root],
      )
      expect(mod).toBeDefined()
      expect((mod?.coldBoot as { name?: string })?.name).toBe("cold-boot-marker")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it("returns undefined when the package is genuinely absent (caller keeps the honest error)", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "agp-manual-resolve-empty-"))
    try {
      await expect(
        _importPackageManuallyForTests("@agentproto/adapter-cold-boot", [root]),
      ).resolves.toBeUndefined()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it("skips a root whose declared entry file is missing and finds a later root", async () => {
    const broken = await fs.mkdtemp(join(tmpdir(), "agp-manual-resolve-broken-"))
    const brokenPkg = join(broken, "adapter-cold-boot")
    await fs.mkdir(brokenPkg, { recursive: true })
    await fs.writeFile(
      join(brokenPkg, "package.json"),
      JSON.stringify({ exports: "./dist/missing.mjs" }),
    )
    const good = await makeFakeAdapterRoot("second-root-wins")
    try {
      const mod = await _importPackageManuallyForTests(
        "@agentproto/adapter-cold-boot",
        [broken, good],
      )
      expect((mod?.coldBoot as { name?: string })?.name).toBe("second-root-wins")
    } finally {
      await fs.rm(broken, { recursive: true, force: true })
      await fs.rm(good, { recursive: true, force: true })
    }
  })

  it("ignores non-@agentproto specifiers", async () => {
    await expect(
      _importPackageManuallyForTests("some-other-package", ["/nonexistent"]),
    ).resolves.toBeUndefined()
  })
})

describe("resolveAdapter — same-process cold-install retry", () => {
  it("sees an adapter package created after the first resolution miss", async () => {
    const slug = "cold-boot-fixture"
    const packageDir = join(
      process.cwd(),
      "node_modules",
      "@agentproto",
      `adapter-${slug}`,
    )
    await fs.rm(packageDir, { recursive: true, force: true })
    _resetLastKnownGoodForTests()

    try {
      await expect(resolveAdapter(slug)).rejects.toThrow(/could not load adapter/)

      await fs.mkdir(join(packageDir, "dist"), { recursive: true })
      await fs.writeFile(
        join(packageDir, "package.json"),
        JSON.stringify({
          name: `@agentproto/adapter-${slug}`,
          type: "module",
          exports: { ".": { import: "./dist/index.mjs" } },
        }),
      )
      await fs.writeFile(
        join(packageDir, "dist", "index.mjs"),
        'export const coldBootFixture = { name: "cold-boot-fixture", protocol: "acp" }\n',
      )

      const resolved = await resolveAdapter(slug)
      expect(resolved.source).toBe("npm")
      expect(resolved.handle.name).toBe(slug)
    } finally {
      await fs.rm(packageDir, { recursive: true, force: true })
      _resetLastKnownGoodForTests()
    }
  })
})

describe("_looksLikeStaleNegativePackageJsonCacheForTests — manual-walk gate", () => {
  const spec = "@agentproto/adapter-claude-code"
  const esmNotFound = (message: string): Error => {
    const err = new Error(message) as NodeJS.ErrnoException
    err.code = "ERR_MODULE_NOT_FOUND"
    return err
  }

  it("matches the poisoned-cache shape: index.js guessed under the package dir (Node ≥23 repro)", () => {
    expect(
      _looksLikeStaleNegativePackageJsonCacheForTests(
        esmNotFound(
          "Cannot find package '/tmp/prefix/lib/node_modules/@agentproto/adapter-claude-code/index.js' imported from /tmp/prefix/lib/node_modules/@agentproto/cli/dist/cli.mjs",
        ),
        spec,
      ),
    ).toBe(true)
  })

  it("matches the same poisoned-cache shape with Windows separators", () => {
    expect(
      _looksLikeStaleNegativePackageJsonCacheForTests(
        esmNotFound(
          "Cannot find package 'C:\\prefix\\node_modules\\@agentproto\\adapter-claude-code\\index.js' imported from C:\\prefix\\node_modules\\@agentproto\\cli\\dist\\cli.mjs",
        ),
        spec,
      ),
    ).toBe(true)
  })

  it("does NOT match a genuinely-absent package (bare-specifier message)", () => {
    expect(
      _looksLikeStaleNegativePackageJsonCacheForTests(
        esmNotFound(
          "Cannot find package '@agentproto/adapter-claude-code' imported from /x/cli.mjs",
        ),
        spec,
      ),
    ).toBe(false)
  })

  it("does NOT match a mid-rebuild failure (real entry path — last-known-good owns it)", () => {
    expect(
      _looksLikeStaleNegativePackageJsonCacheForTests(
        esmNotFound(
          "Cannot find module '/ws/adapters/claude-code/dist/index.mjs' imported from /x/cli.mjs",
        ),
        spec,
      ),
    ).toBe(false)
  })

  it("does NOT match a non-module error", () => {
    expect(
      _looksLikeStaleNegativePackageJsonCacheForTests(
        new Error("adapter-claude-code/index.js exploded"),
        spec,
      ),
    ).toBe(false)
  })
})

/**
 * AIP-70 renamed "adapter" to "harness". Discovery (the `@agentproto` scope
 * walkers behind `listInstalledAdapters`) accepts BOTH prefixes additively:
 * an `@agentproto/harness-<slug>` dir is found, the bare `@agentproto/harness`
 * package (no dash suffix) is never matched, and both `adapter-dup` and
 * `harness-dup` is listed once.
 */
describe("listInstalledAdapters — harness- prefix alias", () => {
  it("discovers @agentproto/harness-<slug> dirs alongside adapter-<slug>, ignoring the bare harness package", { timeout: 30_000 }, async () => {
    _resetLastKnownGoodForTests()
    const root = await fs.mkdtemp(join(tmpdir(), "agentproto-harness-discovery-"))
    const restoreRoot = _setWorkspaceRootForTests(root)
    // Fake packages live in TWO places by design:
    // - the scan root (tmp node_modules), so the namespace walker discovers
    //   them as directory entries, and
    // - packages/cli's own node_modules, so the `import()` inside
    //   resolveAdapter can actually reach them (bare-specifier resolution
    //   walks up from the importing module, not from the scan root).
    // Each fake package gets a trivial importable dist entry so resolving
    // never hangs. The bare `harness` no-match probe is scan-root only: the
    // real @agentproto/harness workspace package is symlinked into
    // packages/cli/node_modules and must not be touched.
    const scanNm = join(root, "node_modules", "@agentproto")
    const importNm = join(process.cwd(), "node_modules", "@agentproto")
    const scanOnlyNames = ["harness"]
    const importableNames = [
      "harness-foo",
      // Both spellings for slug foo exist on disk: the canonical harness-
      // spelling must be the one resolveAdapter() actually loads, mirroring
      // discovery's first-party precedence.
      "adapter-foo",
      "adapter-bar",
      "adapter-dup",
      "harness-dup",
    ]
    try {
      for (const name of [...scanOnlyNames, ...importableNames]) {
        const pkgDir = join(scanNm, name)
        await fs.mkdir(join(pkgDir, "dist"), { recursive: true })
        await fs.writeFile(
          join(pkgDir, "package.json"),
          JSON.stringify({ name: `@agentproto/${name}`, version: "0.0.1", type: "module" })
        )
      }
      for (const name of importableNames) {
        const pkgDir = join(importNm, name)
        await fs.mkdir(join(pkgDir, "dist"), { recursive: true })
        await fs.writeFile(
          join(pkgDir, "package.json"),
          JSON.stringify({
            name: `@agentproto/${name}`,
            version: "0.0.1",
            type: "module",
            exports: { ".": { import: "./dist/index.mjs" } },
          })
        )
        await fs.writeFile(
          join(pkgDir, "dist", "index.mjs"),
          `export const handle = { name: "${name}", protocol: "print", version: "0.0.1" };\n`
        )
      }

      const adapters = await listInstalledAdapters({ searchRoot: root })
      const slugs = adapters.map((a) => a.slug)

      expect(slugs).toContain("foo")
      expect(slugs).toContain("bar")
      expect(slugs).toContain("dup")
      expect(slugs).not.toContain("harness")

      // The listed entry names the package that was actually imported: the
      // canonical harness- spelling when it exists (resolving must not keep
      // the adapter- spelling merely because it is an older name), the
      // adapter- spelling when that is the only one on disk.
      expect(adapters.find((a) => a.slug === "foo")?.packageName).toBe(
        "@agentproto/harness-foo"
      )
      expect(adapters.find((a) => a.slug === "bar")?.packageName).toBe(
        "@agentproto/adapter-bar"
      )

      // The same slug cannot be listed twice when both prefixes exist on disk.
      expect(slugs.filter((slug) => slug === "dup")).toHaveLength(1)
      // When both spellings exist, the canonical harness- package must be the
      // one actually imported (mirroring discovery's harness-wins-within-tier
      // precedence).
      expect(adapters.find((a) => a.slug === "dup")?.packageName).toBe(
        "@agentproto/harness-dup"
      )
    } finally {
      restoreRoot()
      await fs.rm(root, { recursive: true, force: true })
      for (const name of importableNames) {
        await fs.rm(join(importNm, name), { recursive: true, force: true })
      }
      _resetLastKnownGoodForTests()
    }
  })
})

describe("resolveAdapter / listInstalledAdapters — packageVersion projection", () => {
  it("populates packageVersion from package.json for installed adapters without runtime manifests", { timeout: 15_000 }, async () => {
    const req = createRequire(import.meta.url)
    const pkgJson = JSON.parse(
      await fs.readFile(req.resolve("@agentproto/adapter-antigravity/package.json"), "utf8")
    ) as { version: string }

    const resolved = await resolveAdapter("antigravity")
    expect(resolved.packageName).toBe("@agentproto/adapter-antigravity")
    expect(resolved.packageVersion).toBe(pkgJson.version)

    const adapters = await listInstalledAdapters()
    const agy = adapters.find((a) => a.slug === "antigravity")
    expect(agy).toBeDefined()
    expect(agy?.packageVersion).toBe(pkgJson.version)
  })
})

describe("resolveAdapter / listInstalledAdapters: removed harnesses", () => {
  it.each(["gemini", "gemini-cli"])("refuses '%s' with a message naming antigravity", async (slug) => {
    await expect(resolveAdapter(slug)).rejects.toThrow(
      `harness "${slug}" (the Gemini CLI) was removed from agentproto. Use harness "antigravity" instead.`,
    )
  })

  it("no longer lists the Gemini CLI, and still lists antigravity", { timeout: 15_000 }, async () => {
    const slugs = (await listAdaptersWithCatalog(CATALOG)).map((adapter) => adapter.slug)
    expect(slugs).not.toContain("gemini")
    expect(slugs).not.toContain("gemini-cli")
    expect(slugs).toContain("antigravity")
  })
})

describe("listInstalledAdapters — bundled browser service adapters", () => {
  it("treats a browser service adapter without an AgentCliHandle as expected, not broken", () => {
    const err = "agentproto: adapter '@agentproto/adapter-browser' does not export an AgentCliHandle (looked for export 'browser', 'default', or 'handle')."
    expect(isBrowserServiceAdapter("browser", err)).toBe(true)
    expect(isBrowserServiceAdapter("browser-chrome", err)).toBe(true)
    // Any other adapter, or another failure, still counts as broken.
    expect(isBrowserServiceAdapter("claude-code", err)).toBe(false)
    expect(isBrowserServiceAdapter("browser", "SyntaxError: Unexpected token")).toBe(false)
  })

  it("prints no 'skipping adapter' warning for the browser adapters the CLI ships with", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await listInstalledAdapters()
      const lines = warn.mock.calls.map(args => String(args[0]))
      expect(lines.filter(l => /skipping adapter 'browser/.test(l))).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })
})
