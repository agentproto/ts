import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { sanitizeElevenLabsVoices } from "../generators/voice-elevenlabs.js"
import { refreshSources } from "../refresh-workflow.js"
import { runGenerators } from "../runner.js"
import {
  defineGenerator,
  type CatalogSource,
  type GeneratedFiles,
  type GeneratorContext,
} from "../types.js"

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

describe("sanitizeElevenLabsVoices", () => {
  it("keeps premade voices, drops cloned and professional ones", () => {
    const out = sanitizeElevenLabsVoices({
      voices: [
        { voice_id: "a", name: "Rachel", category: "premade" },
        { voice_id: "b", name: "Mine", category: "cloned" },
        { voice_id: "c", name: "Library", category: "professional" },
        { voice_id: "d", name: "NoCategory" },
      ],
      has_more: false,
    }) as { voices: Array<{ voice_id: string }>; has_more: boolean }
    expect(out.voices.map((v) => v.voice_id)).toEqual(["a"])
    expect(out.has_more).toBe(false)
  })

  it("passes through shapes it does not understand", () => {
    expect(sanitizeElevenLabsVoices(null)).toBeNull()
    expect(sanitizeElevenLabsVoices({ other: 1 })).toEqual({ other: 1 })
  })
})

describe("source.sanitize is applied by the writers", () => {
  const SRC: CatalogSource = {
    id: "test-sanitize",
    url: "https://example.test/list",
    sanitize: (raw) => ({
      items: (raw as { items: string[] }).items.filter((i) => i !== "secret"),
    }),
  }
  const path = join(PKG_DIR, "snapshots", `${SRC.id}.json`)
  const live = () =>
    new Response(JSON.stringify({ items: ["ok", "secret"] }), { status: 200 })

  beforeEach(() => rmSync(path, { force: true }))
  afterEach(() => rmSync(path, { force: true }))

  it("refreshSources writes the sanitized snapshot", async () => {
    mkdirSync(dirname(path), { recursive: true })
    await refreshSources([{ source: SRC, refreshable: true }], {
      refresh: true,
      fetchImpl: (async () => live()) as unknown as typeof fetch,
    })
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ items: ["ok"] })
  })

  it("runGenerators sanitizes on read of an old unsanitized snapshot", async () => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ items: ["ok", "secret"] }), "utf8")
    let seen: unknown
    const gen = defineGenerator({
      name: "mock:sanitize",
      modality: "llm",
      sources: [SRC],
      async generate(ctx: GeneratorContext): Promise<GeneratedFiles> {
        seen = await ctx.fetchSource(SRC)
        return {}
      },
    })
    await runGenerators([gen], { refresh: false, write: false })
    expect(seen).toEqual({ items: ["ok"] })
    expect(existsSync(path)).toBe(true)
  })
})
