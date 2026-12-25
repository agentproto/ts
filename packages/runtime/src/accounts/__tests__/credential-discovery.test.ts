/**
 * Unit coverage for the read-only credential DISCOVERY SCANNER
 * (`credential-discovery.ts`). Two money-safety invariants are the point of
 * this suite (mirroring the doc comment on the module):
 *
 *   1. NEVER return a discovered secret VALUE — only provenance + a non-secret
 *      hint. The `never-returns-the-value` block feeds a unique sentinel secret
 *      into EVERY source and asserts it appears nowhere in the output.
 *   2. NEVER throw on a malformed/unreadable source — a corrupt file becomes a
 *      per-source warn+skip and the rest of the scan still runs. A MISSING file
 *      is a normal "not found" with no warning at all.
 *
 * The scanner takes injectable I/O (home dir / env / readFile / keychain), so
 * these tests drive it with fakes and never touch the real host, Keychain, or
 * `~`.
 */

import { describe, it, expect, vi } from "vitest"
import { MemoryStore, type AuthProfile, type ProfileProvisionDeps } from "@agentproto/auth"
import {
  discoverCredentials,
  keychainItemPresent,
  importDiscoveredCredential,
  planCredentialImport,
  CredentialImportError,
  jsonFieldPresent,
  yamlKeyPresent,
  type CredentialDiscoveryDeps,
} from "../credential-discovery.js"

const HOME = "/home/tester"

/** A readFile that serves a fixed file map and throws an ENOENT-shaped error
 *  for anything else — exactly how `fs.readFileSync` behaves for a missing
 *  file, which the scanner must treat as normal "not found". */
function fakeReadFile(files: Record<string, string>): (path: string) => string {
  return (path: string) => {
    const hit = files[path]
    if (hit !== undefined) return hit
    const err = new Error(`ENOENT: no such file, open '${path}'`) as NodeJS.ErrnoException
    err.code = "ENOENT"
    throw err
  }
}

/** Base deps: linux (Keychain off), empty env, no files, collecting warnings. */
function deps(over: Partial<CredentialDiscoveryDeps> = {}): {
  deps: CredentialDiscoveryDeps
  warnings: string[]
} {
  const warnings: string[] = []
  return {
    warnings,
    deps: {
      homeDir: HOME,
      env: {},
      platform: "linux",
      readFile: fakeReadFile({}),
      keychainHas: () => false,
      warn: (m) => warnings.push(m),
      ...over,
    },
  }
}

describe("jsonFieldPresent — boolean, never the value", () => {
  it("is true for a non-empty string at the path", () => {
    expect(jsonFieldPresent('{"a":{"b":"tok"}}', "a.b")).toBe(true)
  })
  it("is false for a missing path, empty string, or non-string", () => {
    expect(jsonFieldPresent('{"a":{}}', "a.b")).toBe(false)
    expect(jsonFieldPresent('{"a":{"b":""}}', "a.b")).toBe(false)
    expect(jsonFieldPresent('{"a":{"b":123}}', "a.b")).toBe(false)
  })
  it("throws on non-JSON (a malformed source the caller turns into warn+skip)", () => {
    expect(() => jsonFieldPresent("not json", "a")).toThrow()
  })
})

describe("yamlKeyPresent — presence only", () => {
  it("detects a key with a non-empty value, quoted or not", () => {
    expect(yamlKeyPresent("OPENROUTER_API_KEY: sk-or-123", "OPENROUTER_API_KEY")).toBe(true)
    expect(yamlKeyPresent('OPENAI_API_KEY: "sk-abc"', "OPENAI_API_KEY")).toBe(true)
    expect(yamlKeyPresent("  OPENAI_API_KEY:   sk-x  ", "OPENAI_API_KEY")).toBe(true)
  })
  it("is false for an absent key or an empty/blank value", () => {
    expect(yamlKeyPresent("OTHER: x", "OPENROUTER_API_KEY")).toBe(false)
    expect(yamlKeyPresent("OPENROUTER_API_KEY:", "OPENROUTER_API_KEY")).toBe(false)
    expect(yamlKeyPresent('OPENROUTER_API_KEY: ""', "OPENROUTER_API_KEY")).toBe(false)
  })
})

describe("discoverCredentials — env keys", () => {
  it("reports each present provider env key as an api-key with an env hint", () => {
    const { deps: d } = deps({
      env: { OPENROUTER_API_KEY: "sk-or-x", ANTHROPIC_API_KEY: "sk-ant-x", XAI_API_KEY: "" },
    })
    const found = discoverCredentials(d)
    const openrouter = found.find((f) => f.endpoint === "openrouter")
    const anthropic = found.find((f) => f.endpoint === "anthropic")
    expect(openrouter).toMatchObject({ method: "api-key", origin: "env" })
    expect(anthropic).toMatchObject({ method: "api-key", origin: "env" })
    // Blank env value is not "present".
    expect(found.find((f) => f.endpoint === "xai")).toBeUndefined()
    expect(openrouter?.hint).toContain("OPENROUTER_API_KEY")
  })
})

describe("discoverCredentials — claude-code OAuth", () => {
  it("reports a Keychain item on its own when there is no credentials file", () => {
    const { deps: d, warnings } = deps({ platform: "darwin", keychainHas: () => true })
    expect(discoverCredentials(d)).toEqual([
      {
        endpoint: "anthropic",
        method: "oauth-bearer",
        origin: "claude-code",
        hint: 'Claude Code login in macOS Keychain ("Claude Code-credentials")',
      },
    ])
    expect(warnings).toEqual([])
  })

  it("falls back to ~/.claude/.credentials.json when the Keychain item is absent", () => {
    const { deps: d, warnings } = deps({
      platform: "darwin",
      keychainHas: () => false,
      readFile: fakeReadFile({
        [`${HOME}/.claude/.credentials.json`]: JSON.stringify({
          claudeAiOauth: { accessToken: "file-tok" },
        }),
      }),
    })
    const found = discoverCredentials(d)
    expect(found).toEqual([
      expect.objectContaining({ origin: "claude-code", method: "oauth-bearer" }),
    ])
    // A missing Keychain item is normal "not logged in", not a warning.
    expect(warnings).toEqual([])
  })
})

describe("discoverCredentials — codex file login", () => {
  it("reports the codex OAuth token, and leaves a Gemini CLI login file alone (that harness was removed)", () => {
    const { deps: d } = deps({
      readFile: fakeReadFile({
        [`${HOME}/.codex/auth.json`]: JSON.stringify({ tokens: { access_token: "codex-tok" } }),
        [`${HOME}/.gemini/oauth_creds.json`]: JSON.stringify({ access_token: "gem-tok" }),
      }),
    })
    const found = discoverCredentials(d)
    expect(found).toContainEqual(
      expect.objectContaining({ origin: "codex", endpoint: "openai", method: "oauth-bearer" }),
    )
    expect(found.filter(f => f.endpoint === "google")).toEqual([])
  })
})

describe("discoverCredentials — hermes config", () => {
  it("follows HERMES_HOME, and says where it looked", () => {
    const { deps: d } = deps({
      env: { HERMES_HOME: "/srv/hermes" },
      readFile: fakeReadFile({
        "/srv/hermes/config.yaml": "OPENAI_API_KEY: sk-oa-1\n",
        [`${HOME}/.hermes/config.yaml`]: "OPENROUTER_API_KEY: sk-or-1\n",
      }),
    })
    const found = discoverCredentials(d).filter((f) => f.origin === "hermes-config")
    expect(found.map((f) => f.hint)).toEqual(["OPENAI_API_KEY in /srv/hermes/config.yaml"])
  })

  it("shows a Windows path with Windows separators", () => {
    const { deps: d } = deps({
      platform: "win32",
      homeDir: "C:\\Users\\t",
      readFile: fakeReadFile({ "C:\\Users\\t\\AppData\\Local\\hermes\\config.yaml": "OPENAI_API_KEY: fake\n" }),
    })
    const found = discoverCredentials(d).filter((f) => f.origin === "hermes-config")
    expect(found.map((f) => f.hint)).toEqual(["OPENAI_API_KEY in ~\\AppData\\Local\\hermes\\config.yaml"])
  })

  it("reports OPENROUTER/OPENAI keys present in ~/.hermes/config.yaml", () => {
    const { deps: d } = deps({
      readFile: fakeReadFile({
        [`${HOME}/.hermes/config.yaml`]: "OPENROUTER_API_KEY: sk-or-1\nOPENAI_API_KEY: sk-oa-1\n",
      }),
    })
    const found = discoverCredentials(d).filter((f) => f.origin === "hermes-config")
    expect(found.map((f) => f.endpoint).sort()).toEqual(["openai", "openrouter"])
    expect(found.every((f) => f.hint.includes("~/.hermes/config.yaml"))).toBe(true)
  })
})

describe("INVARIANT: malformed source is skipped and warned, never fatal", () => {
  it("skips a corrupt codex file (warn), still finds a valid env key", () => {
    const { deps: d, warnings } = deps({
      env: { OPENROUTER_API_KEY: "sk-or-x" },
      readFile: fakeReadFile({
        [`${HOME}/.codex/auth.json`]: "}{ not json",
      }),
    })
    const found = discoverCredentials(d)
    // The scan did NOT throw and still surfaced the good env credential.
    expect(found).toContainEqual(expect.objectContaining({ origin: "env", endpoint: "openrouter" }))
    // The corrupt file produced exactly one warning naming it.
    expect(warnings.length).toBe(1)
    expect(warnings[0]).toContain("~/.codex/auth.json")
  })

  it("treats a MISSING file as a silent not-found (no warning)", () => {
    const { deps: d, warnings } = deps({ readFile: fakeReadFile({}) })
    const found = discoverCredentials(d)
    expect(found).toEqual([])
    expect(warnings).toEqual([])
  })

  it("asks the Keychain for presence only, never for the value", () => {
    const calls: string[][] = []
    const exec = (file: string, args: string[]) => calls.push([file, ...args])
    expect(keychainItemPresent("Some service", exec)).toBe(true)
    expect(calls).toEqual([["security", "find-generic-password", "-s", "Some service"]])
  })

  it("reads a failing `security` call as an absent item", () => {
    const exec = () => {
      throw new Error("security failed")
    }
    expect(keychainItemPresent("Some service", exec)).toBe(false)
  })

  it.each(["keychainHas", "keychainLookup"] as const)("keeps scanning when an injected %s throws on darwin", (dep) => {
    const { deps: d } = deps({
      platform: "darwin",
      env: { OPENAI_API_KEY: "dummy-value" },
      keychainHas: undefined,
      [dep]: () => {
        throw new Error("security failed")
      },
    })
    expect(discoverCredentials(d).map((c) => c.origin)).toEqual(["env"])
  })

  it("still accepts the deprecated keychainLookup, and lets keychainHas win", () => {
    const found = (over: Partial<CredentialDiscoveryDeps>) =>
      discoverCredentials(deps({ platform: "darwin", keychainHas: undefined, ...over }).deps).length
    expect(found({ keychainLookup: () => "dummy-value" })).toBe(1)
    expect(found({ keychainLookup: () => "" })).toBe(0)
    let asked = false
    const keychainLookup = () => {
      asked = true
      return "dummy-value"
    }
    expect(found({ keychainLookup, keychainHas: () => false })).toBe(0)
    expect(asked).toBe(false)
  })

  it("names both places, in one entry, when the Keychain item and the file login exist", () => {
    const { deps: d } = deps({
      platform: "darwin",
      keychainHas: () => true,
      readFile: fakeReadFile({
        [`${HOME}/.claude/.credentials.json`]: JSON.stringify({ claudeAiOauth: { accessToken: "dummy-value" } }),
      }),
    })
    const found = discoverCredentials(d)
    expect(found).toHaveLength(1)
    expect(found[0]?.hint).toMatch(/Keychain .* and OAuth token in ~\/\.claude\/\.credentials\.json$/)
  })
})

describe("INVARIANT: never returns a discovered secret value", () => {
  it("emits provenance + hints but never any credential value, across all origins", () => {
    // A unique sentinel per source. If ANY leaks into the output, the
    // stringified result will contain it.
    const SENTINELS = {
      codex: "SENTINEL-codex-VALUE",
      hermesOr: "SENTINEL-hermes-openrouter-VALUE",
      hermesOa: "SENTINEL-hermes-openai-VALUE",
      env: "SENTINEL-env-openrouter-VALUE",
    }
    const { deps: d } = deps({
      platform: "darwin",
      env: { OPENROUTER_API_KEY: SENTINELS.env },
      keychainHas: () => true,
      readFile: fakeReadFile({
        [`${HOME}/.codex/auth.json`]: JSON.stringify({ tokens: { access_token: SENTINELS.codex } }),
        [`${HOME}/.hermes/config.yaml`]:
          `OPENROUTER_API_KEY: ${SENTINELS.hermesOr}\nOPENAI_API_KEY: ${SENTINELS.hermesOa}\n`,
      }),
    })
    const found = discoverCredentials(d)
    // We DID discover across every origin...
    expect(new Set(found.map((f) => f.origin))).toEqual(
      new Set(["claude-code", "codex", "hermes-config", "env"]),
    )
    // ...yet no sentinel value appears anywhere in the reported output.
    const dump = JSON.stringify(found)
    for (const secret of Object.values(SENTINELS)) {
      expect(dump).not.toContain(secret)
    }
  })
})

// ── IMPORT ────────────────────────────────────────────────────────────────

/** In-memory ProfileProvisionDeps (Map + real MemoryStore) — no keychain, no
 *  filesystem, mirroring @agentproto/auth's own profile-provision.test.ts. */
function makeProvisionDeps(seed: AuthProfile[] = []): {
  deps: ProfileProvisionDeps
  profiles: Map<string, AuthProfile>
  store: MemoryStore
} {
  const profiles = new Map(seed.map((p) => [p.id, p]))
  const store = new MemoryStore()
  const deps: ProfileProvisionDeps = {
    store,
    getProfile: async (id) => profiles.get(id),
    listProfiles: async () => [...profiles.values()],
    addProfile: async (p) => {
      profiles.set(p.id, p)
    },
    removeProfile: async (id) => profiles.delete(id),
  }
  return { deps, profiles, store }
}

describe("planCredentialImport — origin fixes the method (no bearer↔api-key mix)", () => {
  it("maps the source-backed origins to their spawn-valid source + endpoint", () => {
    expect(planCredentialImport("claude-code", "anthropic")).toEqual({
      method: "oauth-bearer",
      endpoint: "anthropic",
      source: "claude-code-oauth",
    })
    expect(planCredentialImport("codex", "openai")).toEqual({
      method: "oauth-bearer",
      endpoint: "openai",
      source: "codex",
    })
  })
  it("maps env to an api-key COPY and hermes to a LINK", () => {
    expect(planCredentialImport("env", "openrouter")).toEqual({
      method: "api-key",
      endpoint: "openrouter",
      copy: { via: "env", key: "OPENROUTER_API_KEY" },
    })
    expect(planCredentialImport("hermes-config", "openai")).toEqual({
      method: "api-key",
      endpoint: "openai",
      link: { via: "hermes", key: "OPENAI_API_KEY" },
      copy: { via: "hermes", key: "OPENAI_API_KEY" }, // deprecated, for older callers
    })
  })
  it("rejects an unknown origin, a mismatched source endpoint, or an unmapped endpoint", () => {
    expect(() => planCredentialImport("bogus", "x")).toThrow(CredentialImportError)
    expect(() => planCredentialImport("claude-code", "openrouter")).toThrow(CredentialImportError)
    expect(() => planCredentialImport("env", "not-a-provider")).toThrow(CredentialImportError)
  })
})

describe("importDiscoveredCredential — materializes + stamps origin", () => {
  it("imports claude-code as a source-backed profile, origin stamped, no secret stored", async () => {
    const { deps } = makeProvisionDeps()
    const created = await importDiscoveredCredential(
      { origin: "claude-code", endpoint: "anthropic" },
      deps,
      {
        homeDir: HOME,
        env: {},
        platform: "linux",
        readFile: fakeReadFile({
          [`${HOME}/.claude/.credentials.json`]: JSON.stringify({
            claudeAiOauth: { accessToken: "tok" },
          }),
        }),
      },
    )
    expect(created).toMatchObject({
      id: "claude-code-anthropic",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
      origin: "claude-code",
    })
    // Source-backed ⇒ nothing written to the credential store.
    expect(created.credentialRef).toBeUndefined()
    expect(created.fingerprint).toBeUndefined()
  })

  it("imports codex as source-backed with the recipe-id source, origin stamped", async () => {
    const { deps } = makeProvisionDeps()
    const created = await importDiscoveredCredential(
      { origin: "codex", endpoint: "openai" },
      deps,
      {
        homeDir: HOME,
        env: {},
        platform: "linux",
        readFile: fakeReadFile({
          [`${HOME}/.codex/auth.json`]: JSON.stringify({ tokens: { access_token: "codex-tok" } }),
        }),
      },
    )
    expect(created).toMatchObject({ source: "codex", method: "oauth-bearer", origin: "codex" })
  })

  it("imports an env api-key by COPYING the value into the store, origin stamped", async () => {
    const { deps, profiles, store } = makeProvisionDeps()
    const created = await importDiscoveredCredential(
      { origin: "env", endpoint: "openrouter" },
      deps,
      { homeDir: HOME, env: { OPENROUTER_API_KEY: "sk-or-real" }, platform: "linux", readFile: fakeReadFile({}) },
    )
    expect(created).toMatchObject({
      endpoint: "openrouter",
      method: "api-key",
      origin: "env",
    })
    // A fingerprint (a secret WAS stored), and the value really landed.
    expect(created.fingerprint).toBeTruthy()
    const ref = profiles.get(created.id)?.credentialRef
    expect(ref).toBeTruthy()
    const stored = await store.read({ path: ref! })
    expect(stored?.value).toBe("sk-or-real")
  })

  describe("hermes-config", () => {
    const HERMES_IO = {
      homeDir: HOME,
      env: {},
      platform: "linux" as const,
      readFile: fakeReadFile({ [`${HOME}/.hermes/config.yaml`]: "OPENROUTER_API_KEY: fake-hermes\n" }),
    }
    const COPIED: AuthProfile = {
      id: "hermes-config-openrouter",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "agentproto.auth.openrouter",
      label: "Mine",
      origin: "hermes-config",
    }
    const args = { origin: "hermes-config", endpoint: "openrouter" }

    it("links the profile to the config and writes nothing to the store", async () => {
      const { deps, profiles, store } = makeProvisionDeps()
      const write = vi.spyOn(store, "write")
      const created = await importDiscoveredCredential(args, deps, HERMES_IO)
      expect(created).toMatchObject({ method: "api-key", origin: "hermes-config" })
      expect(profiles.get(created.id)?.credentialRef).toBe("hermes-config:OPENROUTER_API_KEY")
      expect(write).not.toHaveBeenCalled()
      expect(JSON.stringify([...profiles.values()])).not.toContain("fake-hermes")
    })

    it("never touches an earlier copy unless asked", async () => {
      const { deps, profiles, store } = makeProvisionDeps([COPIED])
      await store.write({ path: COPIED.credentialRef! }, { value: "fake-hermes", kind: "pat" })
      await expect(importDiscoveredCredential(args, deps, HERMES_IO)).rejects.toThrow(/already exists/)
      expect(profiles.get(COPIED.id)).toEqual(COPIED)
      expect(await store.read({ path: COPIED.credentialRef! })).toBeDefined()
    })

    it("replaceCopy links in place, keeps the metadata and removes the copy", async () => {
      const { deps, profiles, store } = makeProvisionDeps([COPIED])
      await store.write({ path: COPIED.credentialRef! }, { value: "fake-hermes", kind: "pat" })
      await importDiscoveredCredential({ ...args, replaceCopy: true }, deps, HERMES_IO)
      expect(profiles.get(COPIED.id)).toEqual({ ...COPIED, credentialRef: "hermes-config:OPENROUTER_API_KEY" })
      expect(await store.read({ path: COPIED.credentialRef! })).toBeUndefined()
    })

    it("replaceCopy keeps a copy another profile still uses", async () => {
      const other = { ...COPIED, id: "other", origin: undefined }
      const { deps, store } = makeProvisionDeps([COPIED, other])
      await store.write({ path: COPIED.credentialRef! }, { value: "fake-hermes", kind: "pat" })
      await importDiscoveredCredential({ ...args, replaceCopy: true }, deps, HERMES_IO)
      expect(await store.read({ path: COPIED.credentialRef! })).toBeDefined()
    })

    it("replaceCopy refuses, changing nothing, when the two keys differ", async () => {
      const { deps, profiles, store } = makeProvisionDeps([COPIED])
      await store.write({ path: COPIED.credentialRef! }, { value: "fake-other", kind: "pat" })
      await expect(importDiscoveredCredential({ ...args, replaceCopy: true }, deps, HERMES_IO)).rejects.toThrow(/differs/)
      expect(profiles.get(COPIED.id)).toEqual(COPIED)
      expect((await store.read({ path: COPIED.credentialRef! }))?.value).toBe("fake-other")
    })

    it("replaceCopy reports an unreadable Hermes config as an import error", async () => {
      const { deps, profiles } = makeProvisionDeps([COPIED])
      let reads = 0
      // Readable during discovery, gone when the key is linked.
      const readFile = (path: string) => {
        if (path.endsWith("/.hermes/config.yaml") && ++reads > 1) throw new Error("EACCES")
        return HERMES_IO.readFile!(path)
      }
      await expect(
        importDiscoveredCredential({ ...args, replaceCopy: true }, deps, { ...HERMES_IO, readFile }),
      ).rejects.toBeInstanceOf(CredentialImportError)
      expect(reads).toBe(2)
      expect(profiles.get(COPIED.id)).toEqual(COPIED)
    })

    it("replaceCopy refuses a profile that was not imported from Hermes", async () => {
      const { deps } = makeProvisionDeps([{ ...COPIED, origin: undefined }])
      await expect(
        importDiscoveredCredential({ ...args, replaceCopy: true }, deps, HERMES_IO),
      ).rejects.toBeInstanceOf(CredentialImportError)
    })
  })

  it("refuses to fabricate a profile when discovery finds nothing", async () => {
    const { deps, profiles } = makeProvisionDeps()
    await expect(
      importDiscoveredCredential(
        { origin: "env", endpoint: "openrouter" },
        deps,
        { homeDir: HOME, env: {}, platform: "linux", readFile: fakeReadFile({}) },
      ),
    ).rejects.toBeInstanceOf(CredentialImportError)
    expect(profiles.size).toBe(0)
  })
})

describe("INVARIANT: import never returns the copied secret", () => {
  it("stores the env value but returns only a fingerprint, never the value", async () => {
    const SENTINEL = "SENTINEL-import-openrouter-VALUE"
    const { deps, store, profiles } = makeProvisionDeps()
    const created = await importDiscoveredCredential(
      { origin: "env", endpoint: "openrouter" },
      deps,
      { homeDir: HOME, env: { OPENROUTER_API_KEY: SENTINEL }, platform: "linux", readFile: fakeReadFile({}) },
    )
    // The copy DID happen (the store holds the real secret)...
    const ref = profiles.get(created.id)!.credentialRef!
    expect((await store.read({ path: ref }))?.value).toBe(SENTINEL)
    // ...but the returned metadata never carries it.
    expect(JSON.stringify(created)).not.toContain(SENTINEL)
  })
})

describe("discoverCredentials — codex homes", () => {
  const login = JSON.stringify({ tokens: { access_token: "codex-tok" } })

  it("honours an absolute CODEX_HOME for the default probe instead of ~/.codex", () => {
    const { deps: d } = deps({
      env: { CODEX_HOME: "/data/codex" },
      readFile: fakeReadFile({ "/data/codex/auth.json": login, [`${HOME}/.codex/auth.json`]: login }),
    })
    const codex = discoverCredentials(d).filter((c) => c.origin === "codex")
    expect(codex).toHaveLength(1)
    expect(codex[0]!.hint).toContain("/data/codex/auth.json")
    expect(codex[0]).not.toHaveProperty("codexHome")
  })

  it("probes each extra codex home, reporting it with its (non-secret) path", () => {
    const { deps: d } = deps({
      codexHomes: ["~/.codex-solo", "/data/team"],
      readFile: fakeReadFile({
        [`${HOME}/.codex/auth.json`]: login,
        [`${HOME}/.codex-solo/auth.json`]: login,
        "/data/team/auth.json": JSON.stringify({ tokens: {} }),
      }),
    })
    const codex = discoverCredentials(d).filter((c) => c.origin === "codex")
    expect(codex.map((c) => c.codexHome)).toEqual([undefined, `${HOME}/.codex-solo`])
    expect(JSON.stringify(codex)).not.toContain("codex-tok")
  })

  it("an extra home equal to the default one is not reported twice", () => {
    const { deps: d } = deps({
      codexHomes: ["~/.codex"],
      readFile: fakeReadFile({ [`${HOME}/.codex/auth.json`]: login }),
    })
    expect(discoverCredentials(d).filter((c) => c.origin === "codex")).toHaveLength(1)
  })

  it("imports a codex home as a profile carrying codexHome (and only if it has a login)", async () => {
    const { deps: provision } = makeProvisionDeps()
    const io = {
      homeDir: HOME,
      env: {},
      platform: "linux" as const,
      readFile: fakeReadFile({ [`${HOME}/.codex-solo/auth.json`]: login }),
    }
    const created = await importDiscoveredCredential(
      { origin: "codex", endpoint: "openai", id: "codex-solo", codexHome: "~/.codex-solo" },
      provision,
      io,
    )
    expect(created).toMatchObject({ id: "codex-solo", source: "codex", codexHome: "~/.codex-solo" })
    await expect(
      importDiscoveredCredential(
        { origin: "codex", endpoint: "openai", id: "codex-none", codexHome: "~/.codex-none" },
        provision,
        io,
      ),
    ).rejects.toBeInstanceOf(CredentialImportError)
  })

  it("importing the DEFAULT home explicitly works (it is the default probe's entry)", async () => {
    const { deps: provision } = makeProvisionDeps()
    const created = await importDiscoveredCredential(
      { origin: "codex", endpoint: "openai", id: "codex-default", codexHome: "~/.codex" },
      provision,
      { homeDir: HOME, env: {}, platform: "linux", readFile: fakeReadFile({ [`${HOME}/.codex/auth.json`]: login }) },
    )
    expect(created).toMatchObject({ id: "codex-default", codexHome: "~/.codex" })
  })

  it("refuses codexHome for another origin", async () => {
    const { deps: provision } = makeProvisionDeps()
    await expect(
      importDiscoveredCredential({ origin: "env", endpoint: "google", codexHome: "~/.x" }, provision, {}),
    ).rejects.toBeInstanceOf(CredentialImportError)
  })
})
