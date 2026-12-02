/**
 * AIP-53 `data` block + DATA.md dictionary (app side): shape validation and
 * the `entries` header parser, plus the emit → load round trip for the new
 * `dictionary` / `config` / `seed` / `enforce` keys.
 */

import { describe, it, expect } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { defineAgent } from "@agentproto/agent"
import { defineApp, AppDefinitionError } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"
import {
  dataDefinitionError,
  dataDictionaryEntryFor,
  dataDictionaryPath,
  dataEnforcement,
  DEFAULT_DATA_DICTIONARY_PATH,
  parseDataDictionary,
} from "../data-definition.js"

function soloAgent() {
  return defineAgent({ schema: "agent/v1", id: "solo", description: "Solo agent.", model: "claude-sonnet-5" })
}

describe("dataDefinitionError", () => {
  it("accepts a bare data block and every new key", () => {
    expect(dataDefinitionError(undefined)).toBeUndefined()
    expect(dataDefinitionError({ dir: "data" })).toBeUndefined()
    expect(
      dataDefinitionError({
        dir: "data",
        dictionary: ".agentproto/DATA.md",
        seed: "seed",
        enforce: "strict",
        config: { example: "config.example.json", file: "config.json" },
      }),
    ).toBeUndefined()
  })

  it("refuses unknown keys and bad values", () => {
    expect(dataDefinitionError({ nope: 1 })).toContain("not a supported field")
    expect(dataDefinitionError({ dir: "" })).toContain("non-empty")
    expect(dataDefinitionError({ dictionary: "../escape" })).toContain("app-relative")
    expect(dataDefinitionError({ seed: "/abs" })).toContain("app-relative")
    expect(dataDefinitionError({ enforce: "loud" })).toContain("'warn' or 'strict'")
    expect(dataDefinitionError({ config: { example: "a" } })).toContain("config.file")
    expect(dataDefinitionError({ config: "x" })).toContain("object")
  })

  it("defaults the dictionary path and enforcement", () => {
    expect(dataDictionaryPath(undefined)).toBe(DEFAULT_DATA_DICTIONARY_PATH)
    expect(dataDictionaryPath({})).toBe(DEFAULT_DATA_DICTIONARY_PATH)
    expect(dataDictionaryPath({ dictionary: "keys.md" })).toBe("keys.md")
    expect(dataEnforcement(undefined)).toBe("warn")
    expect(dataEnforcement({ enforce: "strict" })).toBe("strict")
  })
})

describe("parseDataDictionary", () => {
  it("parses the entries header (trailing slash is notation)", () => {
    const parsed = parseDataDictionary(`---
entries:
  - { path: dossiers/, durability: durable }
  - { path: cache,   durability: cache }
  - { path: keys/,   durability: secret }
---
Prose.
`)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.dictionary.entries).toEqual([
      { path: "dossiers", durability: "durable" },
      { path: "cache", durability: "cache" },
      { path: "keys", durability: "secret" },
    ])
  })

  it("refuses a missing entries header or a bad durability", () => {
    expect(parseDataDictionary("---\ntitle: x\n---\n").ok).toBe(false)
    expect(parseDataDictionary("---\nentries:\n  - { path: a, durability: keep }\n---\n").ok).toBe(false)
    expect(parseDataDictionary("---\nentries:\n  - { durability: durable }\n---\n").ok).toBe(false)
  })

  it("refuses a nested entry path (the dictionary is top-level only)", () => {
    const parsed = parseDataDictionary("---\nentries:\n  - { path: keys/token, durability: secret }\n---\n")
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.error).toContain("single top-level name")
  })

  it("matches by top-level segment", () => {
    const parsed = parseDataDictionary("---\nentries:\n  - { path: dossiers/, durability: durable }\n---\n")
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(dataDictionaryEntryFor(parsed.dictionary, "dossiers/x.json")?.path).toBe("dossiers")
    expect(dataDictionaryEntryFor(parsed.dictionary, "dossiers")?.path).toBe("dossiers")
    expect(dataDictionaryEntryFor(parsed.dictionary, "other/x.json")).toBeUndefined()
  })
})

describe("defineApp / emit / load round trip", () => {
  it("carries the new data keys into APP.md and back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "app-data-definition-"))
    try {
      await defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        data: {
          dir: "data",
          dictionary: ".agentproto/DATA.md",
          seed: "seed",
          enforce: "strict",
          config: { example: "config.example.json", file: "config.json" },
        },
      }).emit(dir)

      const raw = await readFile(join(dir, ".agentproto", "APP.md"), "utf8")
      const fm = matter(raw).data as { data?: Record<string, unknown> }
      expect(fm.data).toMatchObject({
        dictionary: ".agentproto/DATA.md",
        seed: "seed",
        enforce: "strict",
        config: { example: "config.example.json", file: "config.json" },
      })

      const handle = await loadAppHandle(dir)
      expect(handle.data).toMatchObject({
        dictionary: ".agentproto/DATA.md",
        seed: "seed",
        enforce: "strict",
        config: { example: "config.example.json", file: "config.json" },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("refuses a bad data block at define time", () => {
    expect(() =>
      defineApp({
        agents: [{ agent: soloAgent(), body: "Solo." }],
        data: { enforce: "loud" as unknown as "warn" },
      }),
    ).toThrow(AppDefinitionError)
  })
})
