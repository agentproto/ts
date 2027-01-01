import { describe, expect, it } from "vitest"
import { apiKeyName, defineVoiceProvider } from "../define.js"
import { makeVoiceRegistry } from "../registry.js"
import { makeFakeRealtime, makeFakeStt, makeFakeTts } from "../testing/fakes.js"

const both = (slug: string, extra: Partial<Parameters<typeof defineVoiceProvider>[0]> = {}) =>
  defineVoiceProvider({
    slug,
    name: slug,
    env: { apiKey: apiKeyName(slug) },
    stt: makeFakeStt({ slug }),
    tts: makeFakeTts({ slug }),
    ...extra,
  })

describe("defineVoiceProvider", () => {
  it("derives capabilities from the stages present, and nothing else", () => {
    const p = both("acme")
    expect(Object.keys(p.capabilities).sort()).toEqual(["stt", "tts"])
    expect(p.realtime).toBeUndefined()
  })

  it("requires the key variable to be <SLUG>_API_KEY, with - as _", () => {
    expect(apiKeyName("my-vendor")).toBe("MY_VENDOR_API_KEY")
    expect(() => defineVoiceProvider({ slug: "acme", name: "x", env: { apiKey: "KEY" }, stt: makeFakeStt({ slug: "acme" }) })).toThrow(/ACME_API_KEY/)
  })

  it("refuses a provider with no stage", () => {
    expect(() => defineVoiceProvider({ slug: "acme", name: "x", env: { apiKey: "ACME_API_KEY" } })).toThrow(/no stage/)
  })

  it("refuses a non kebab-case slug and a stage that reports another slug", () => {
    expect(() => defineVoiceProvider({ slug: "Acme", name: "x", env: { apiKey: "ACME_API_KEY" }, stt: makeFakeStt() })).toThrow(/kebab/)
    expect(() => defineVoiceProvider({ slug: "acme", name: "x", env: { apiKey: "ACME_API_KEY" }, stt: makeFakeStt({ slug: "other" }) })).toThrow(/other/)
  })

  it("refuses a stage that is neither streaming nor file", () => {
    expect(() => defineVoiceProvider({ slug: "acme", name: "x", env: { apiKey: "ACME_API_KEY" }, tts: makeFakeTts({ slug: "acme", streaming: false, file: false }) })).toThrow(/streaming or file/)
  })
})

describe("makeVoiceRegistry", () => {
  it("resolves stages by slug and by declared value alias", async () => {
    const reg = makeVoiceRegistry({ env: {}, providers: [both("acme", { valueAliases: { stt: ["legacy"] } }), both("other")] })
    expect((await reg.stt("acme")).slug).toBe("acme")
    expect((await reg.stt("legacy")).slug).toBe("acme")
    expect((await reg.tts("other")).slug).toBe("other")
  })

  it("names the slug and the stage when a stage is missing or a slug unknown", async () => {
    const rt = defineVoiceProvider({ slug: "rtonly", name: "x", env: { apiKey: "RTONLY_API_KEY" }, realtime: makeFakeRealtime({ slug: "rtonly" }) })
    const reg = makeVoiceRegistry({ env: {}, providers: [rt] })
    await expect(reg.stt("rtonly")).rejects.toThrow(/rtonly.*stt/)
    await expect(reg.tts("nobody")).rejects.toThrow(/nobody.*tts/)
  })

  it("rejects an alias declared by two providers for one stage", async () => {
    const reg = makeVoiceRegistry({ env: {}, providers: [both("a", { valueAliases: { stt: ["dup"] } }), both("b", { valueAliases: { stt: ["dup"] } })] })
    await expect(reg.stt("dup")).rejects.toThrow(/several providers/)
  })

  it("resolves a realtime provider by its declared id", async () => {
    const rt = defineVoiceProvider({ slug: "rtonly", name: "x", env: { apiKey: "RTONLY_API_KEY" }, realtime: makeFakeRealtime({ slug: "rtonly", id: "rtonly-live" }) })
    const reg = makeVoiceRegistry({ env: {}, providers: [rt] })
    expect((await reg.realtime("rtonly-live")).slug).toBe("rtonly")
  })

  it("reads the key from <SLUG>_API_KEY or a declared alias, canonical name first", async () => {
    const p = both("acme", { env: { apiKey: "ACME_API_KEY", aliases: ["ACME_LEGACY_KEY"] } })
    const reg = makeVoiceRegistry({ providers: [p], env: { ACME_LEGACY_KEY: "legacy" } })
    expect(await reg.apiKey(p)).toBe("legacy")
    expect(await makeVoiceRegistry({ providers: [p], env: { ACME_API_KEY: "canon", ACME_LEGACY_KEY: "legacy" } }).apiKey(p)).toBe("canon")
    expect(await makeVoiceRegistry({ providers: [p], env: {} }).apiKey(p)).toBeUndefined()
  })

  it("an uninstalled catalog provider resolves to null (supported, not installed) with no daemon and no home", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const home = mkdtempSync(join(tmpdir(), "voice-reg-"))
    try {
      const reg = makeVoiceRegistry({ home, importPackage: async name => { throw new Error(`cannot find ${name}`) } })
      expect(await reg.provider("elevenlabs")).toBeNull()
      const list = await reg.family.list()
      expect(list.map(e => e.status)).toEqual(list.map(() => "supported"))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("lists an installed provider as ready through the family, with a descriptor that carries no key", async () => {
    const reg = makeVoiceRegistry({ providers: [both("acme")], env: { ACME_API_KEY: "secret-value" } })
    const list = await reg.family.list()
    const entry = list.find(e => e.slug === "acme")!
    expect(entry.status).toBe("ready")
    expect(entry.info).toEqual({ slug: "acme", stages: ["stt", "tts"], apiKeyVariable: "ACME_API_KEY" })
    expect(JSON.stringify(list)).not.toContain("secret-value")
  })

  it("reads a configured profile from the file store and env fallback (profile wins)", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const home = mkdtempSync(join(tmpdir(), "voice-reg-"))
    try {
      const reg = makeVoiceRegistry({ home, env: { GROQ_API_KEY: "env-key" }, providers: [both("groq")] })
      expect((await reg.family.list()).find(e => e.slug === "groq")?.status).toBe("ready")
      // Configured profile overrides env on read.
      await reg.family.credsStore.write("groq", { GROQ_API_KEY: "profile-key" })
      const creds = await reg.family.credsStore.read("groq")
      expect(creds?.GROQ_API_KEY).toBe("profile-key")
      // Profile alone (no env) is enough to be ready.
      const reg2 = makeVoiceRegistry({ home, env: {}, providers: [both("groq")] })
      expect((await reg2.family.list()).find(e => e.slug === "groq")?.status).toBe("ready")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("resolves qwen-live key by canonical name and accepts QWEN_API_KEY alias", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const home = mkdtempSync(join(tmpdir(), "voice-reg-"))
    try {
      const reg = makeVoiceRegistry({ home, env: { QWEN_API_KEY: "alias-key" }, providers: [both("qwen-live")] })
      expect((await reg.family.list()).find(e => e.slug === "qwen-live")?.status).toBe("ready")
      await reg.family.credsStore.write("qwen-live", { QWEN_LIVE_API_KEY: "canonical-key" })
      const creds = await reg.family.credsStore.read("qwen-live")
      expect(creds?.QWEN_LIVE_API_KEY).toBe("canonical-key")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("imports a provider package for a catalog slug", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const home = mkdtempSync(join(tmpdir(), "voice-reg-"))
    try {
      const acme = both("elevenlabs")
      const reg = makeVoiceRegistry({ home, importPackage: async () => ({ default: acme }) })
      expect((await reg.provider("elevenlabs"))?.slug).toBe("elevenlabs")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("leaves a slug outside the catalog unresolved without touching the import seam (no ctx.entry)", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const home = mkdtempSync(join(tmpdir(), "voice-reg-"))
    try {
      const imports: string[] = []
      const reg = makeVoiceRegistry({
        home,
        importPackage: async name => {
          imports.push(name)
          throw new Error(`unexpected import of ${name}`)
        },
      })
      expect(await reg.provider("not-a-catalog-slug")).toBeNull()
      expect(imports).toEqual([])
      expect((await reg.family.list()).map(e => e.slug)).not.toContain("not-a-catalog-slug")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("does not treat a creds file without a resolvable key as ready", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const home = mkdtempSync(join(tmpdir(), "voice-reg-"))
    try {
      const reg = makeVoiceRegistry({
        home,
        env: {},
        importPackage: async () => { throw new Error("nope") },
        credsStore: {
          async read() { return { WRONG_FIELD: "value" } },
          async write() {},
          async exists() { return true },
        },
      })
      const entry = (await reg.family.list()).find(e => e.slug === "groq")
      expect(entry?.status).not.toBe("ready")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("apiKey resolves profile over env fallback", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const home = mkdtempSync(join(tmpdir(), "voice-reg-"))
    try {
      const p = both("acme")
      const reg = makeVoiceRegistry({ providers: [p], home, env: { ACME_API_KEY: "env-key" } })
      expect(await reg.apiKey(p)).toBe("env-key")
      await reg.family.credsStore.write("acme", { ACME_API_KEY: "profile-key" })
      expect(await reg.apiKey(p)).toBe("profile-key")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("injects the profile key into a provider factory (profile wins over env)", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const home = mkdtempSync(join(tmpdir(), "voice-reg-"))
    try {
      const seen: string[] = []
      const mod = {
        createGroqProvider: (cfg: { apiKey: string }) => {
          seen.push(cfg.apiKey)
          return both("groq")
        },
      }
      const reg = makeVoiceRegistry({
        home,
        env: { GROQ_API_KEY: "env-key" },
        importPackage: async () => mod,
      })
      // profile wins over env when both present
      await reg.family.credsStore.write("groq", { GROQ_API_KEY: "profile-key" })
      const provider = await reg.provider("groq")
      expect(provider?.slug).toBe("groq")
      // factory is probed once with __probe__ by pickFactory, then called with the resolved key
      expect(seen).toContain("profile-key")
      expect(seen).not.toContain("env-key")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
