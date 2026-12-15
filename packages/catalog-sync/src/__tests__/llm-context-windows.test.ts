import { describe, it, expect } from "vitest"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { GOOGLE_NATIVE_MODEL_IDS } from "../generators/google-native-model-ids.mjs"
import { llmContextWindowsGenerator } from "../generators/llm-context-windows.js"
import { runGenerators } from "../runner.js"
import type { GeneratorContext } from "../types.js"

const HERE = dirname(fileURLToPath(import.meta.url))
// packages/catalog-sync/src/__tests__/ → packages/catalog-sync/snapshots/
const SNAPSHOTS_DIR = join(HERE, "..", "..", "snapshots")

/**
 * OFFLINE context — reads the committed snapshot from disk. NEVER hits the
 * network (refresh=false + a committed snapshot is the contract). If the
 * snapshot is missing this throws, which is the correct test-env failure.
 */
function offlineCtx(): GeneratorContext {
  return {
    refresh: false,
    async fetchSource(src) {
      const snap = join(SNAPSHOTS_DIR, `${src.id}.json`)
      return JSON.parse(await readFile(snap, "utf8"))
    },
  }
}

const OUTPUT_PATH = "packages/model-catalog/src/llm/context-windows.generated.ts"

/** A committed snapshot's `data` array, typed only as far as these tests read it. */
async function snapshotData(id: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(SNAPSHOTS_DIR, `${id}.json`), "utf8")
  return (JSON.parse(raw) as { data: Array<Record<string, unknown>> }).data
}

/**
 * Isolate one model's serialized block so field assertions can't leak across
 * entries. Returns "" when the id wasn't emitted, which makes `toContain`
 * assertions on it fail without a bespoke not-found path.
 */
function entryBlock(src: string, id: string): string {
  const marker = `  ${JSON.stringify(id)}: {`
  const start = src.indexOf(marker)
  if (start === -1) return ""
  const nextTop = src.indexOf('\n  "', start + marker.length)
  return nextTop === -1 ? src.slice(start) : src.slice(start, nextTop)
}

/** Every entry id the generated file emits, in file order. */
function emittedIds(src: string): string[] {
  return [...src.matchAll(/^ {2}"([^"]+)": \{/gm)].map(m => m[1]!)
}

describe("llm:context-windows generator", () => {
  it("emits exactly one drop-in file at the model-catalog path", async () => {
    const files = await llmContextWindowsGenerator.generate(offlineCtx())
    expect(Object.keys(files)).toEqual([OUTPUT_PATH])
  })

  it("emits a parseable CONTEXT_WINDOWS map covering all six providers", async () => {
    const files = await llmContextWindowsGenerator.generate(offlineCtx())
    const src = files[OUTPUT_PATH]!
    expect(src).toBeTruthy()

    expect(src).toContain("export const CONTEXT_WINDOWS: Record<string, ContextWindowEntry> = {")

    // Floor, not exact equality. An exact-equality assertion on a count that
    // moves every time a provider adds or drops a model turns every routine
    // catalog sync into a required manual bump — PR #1082 (a fully automated
    // sync PR) permanently red-built on exactly this: its snapshot updates
    // dropped the real count to 104 while this assertion still demanded 112,
    // and nothing in that PR's own diff touches this test, so it had no way
    // to self-heal. A floor still catches what this assertion actually
    // guards against — the generator silently losing most/all of a
    // provider's models — while tolerating normal single-digit sync drift.
    const entryCount = (src.match(/contextWindow: \d+/g) ?? []).length
    expect(entryCount).toBeGreaterThanOrEqual(100)

    // Bare "latest" ids mechanically derived from their dated siblings
    // (claude-opus-4-6 incident, then repeated for context windows — see
    // the derivation comment in the generator). Anthropic's live /v1/models
    // only lists the dated form for an aged-out generation; the bare form
    // must still resolve so it stays in listNativeModelIds and every
    // adapter's native model menu.
    // Checked structurally over whatever the sources currently list, so
    // no retired model id is pinned here.
    const anthropicIds = [...src.matchAll(/^ {2}"([^"]+)": \{[^}]*provider: "anthropic"/gm)].map((m) => m[1]!)
    const datedIds = anthropicIds.filter((id) => /-\d{8}$/.test(id))
    expect(datedIds.length).toBeGreaterThan(0)
    for (const id of datedIds) {
      expect(anthropicIds).toContain(id.replace(/-\d{8}$/, ""))
    }

    // Spot-check one real entry per provider, computed from the provider's own
    // committed snapshot instead of naming ids here. A named id reddens every
    // sync that retires a model, and nothing in the sync PR can fix it: that
    // is how "llama-3.3-70b-versatile" (Groq) broke the 2026-12-15 refresh
    // (PR #3484) — the snapshot moved, the test demanded the retired id.
    // These checks still pin what the test actually guards, provider by
    // provider: WHICH snapshot field feeds contextWindow / maxOutput.
    const spotChecks: Array<{
      source: string
      provider: string
      /** The entry this provider's snapshot row must produce, or undefined if it maps to none. */
      expected: (model: Record<string, unknown>) => Record<string, unknown> | undefined
    }> = [
      {
        source: "llm-anthropic",
        provider: "anthropic",
        expected: m =>
          m.max_input_tokens && m.max_tokens
            ? { contextWindow: m.max_input_tokens, maxOutput: m.max_tokens }
            : undefined,
      },
      {
        source: "llm-groq",
        provider: "groq",
        expected: m =>
          m.context_window
            ? {
                contextWindow: m.context_window,
                ...(m.max_completion_tokens ? { maxOutput: m.max_completion_tokens } : {}),
              }
            : undefined,
      },
      {
        source: "llm-xai",
        provider: "xai",
        expected: m => (m.context_length ? { contextWindow: m.context_length } : undefined),
      },
      {
        source: "llm-moonshot",
        provider: "moonshot",
        expected: m => (m.context_length ? { contextWindow: m.context_length } : undefined),
      },
      {
        source: "llm-mistral",
        provider: "mistral",
        expected: m => (m.max_context_length ? { contextWindow: m.max_context_length } : undefined),
      },
    ]

    for (const check of spotChecks) {
      const mapped = (await snapshotData(check.source)).flatMap(model => {
        const entry = check.expected(model)
        return entry && typeof model.id === "string" ? [{ id: model.id, entry }] : []
      })
      expect(mapped.length, `${check.source} lists at least one mappable model`).toBeGreaterThan(0)

      // At least one emitted entry must carry this provider's values verbatim.
      // "At least one", not "all": an id can legitimately be claimed by a
      // later source in the same run, and that is not this test's subject.
      const agreeing = mapped.filter(({ id, entry }) => {
        const block = entryBlock(src, id)
        if (!block.includes(`contextWindow: ${entry.contextWindow}`)) return false
        if (!block.includes(`provider: "${check.provider}"`)) return false
        if (entry.maxOutput !== undefined && !block.includes(`maxOutput: ${entry.maxOutput}`)) return false
        return true
      })
      expect(
        agreeing.length,
        `${check.provider}: an emitted entry carries its ${check.source} snapshot values`
      ).toBeGreaterThan(0)
    }
    // Google — sourced from OpenRouter, remapped to bare native ids. Which
    // ids are confirmed is data (GOOGLE_NATIVE_MODEL_IDS, extended on every
    // Google release), so no id is named here: see the allow-list test below.

    // xAI's null-context models (video) are excluded, not emitted as 0/null.
    // Derived from the snapshot, so a retired video model can't fail this.
    const emitted = new Set(emittedIds(src))
    const xai = await snapshotData("llm-xai")
    const nullContextXai = xai.filter(m => !m.context_length).map(m => String(m.id))
    expect(nullContextXai.length).toBeGreaterThan(0)
    for (const id of nullContextXai) expect(emitted.has(id), id).toBe(false)

    // Mistral's `name` field is an alias pointer, not a display name — never
    // surfaced as `displayName` for mistral entries (any of them, not just the
    // one alias this assertion used to name).
    for (const m of await snapshotData("llm-mistral")) {
      const block = entryBlock(src, String(m.id))
      if (block) expect(block, String(m.id)).not.toContain("displayName")
    }

  })

  it("emits Google entries only for the confirmed native allow-list, nothing guessed", async () => {
    const files = await llmContextWindowsGenerator.generate(offlineCtx())
    const src = files[OUTPUT_PATH]!
    const emitted = [...src.matchAll(/^\s+"([^"]+)": \{[^}]*provider: "google"/gm)].map(m => m[1]!)
    expect(emitted.length).toBeGreaterThan(0)
    // Every emitted Google id is allow-listed (batch routes, image/preview
    // variants, other families and unconfirmed lines are skipped)...
    for (const id of emitted) expect(GOOGLE_NATIVE_MODEL_IDS.has(id), id).toBe(true)
    // ...and the generator drops the Google routes of the snapshot that are
    // NOT allow-listed, so the assertion above is not vacuous.
    const snapshot = JSON.parse(await readFile(join(SNAPSHOTS_DIR, "llm-openrouter.json"), "utf8")) as {
      data: Array<{ id: string }>
    }
    const googleRoutes = snapshot.data.map(m => m.id).filter(id => id.startsWith("google/"))
    const notAllowed = googleRoutes.filter(id => !GOOGLE_NATIVE_MODEL_IDS.has(id.slice("google/".length)))
    expect(notAllowed.length).toBeGreaterThan(0)
    for (const id of notAllowed) expect(emitted).not.toContain(id.slice("google/".length))
    // Values come from the snapshot, never guessed: each emitted Google entry
    // carries the snapshot route's context length.
    const byId = new Map(snapshot.data.map(m => [m.id, m as { id: string; context_length?: number }]))
    for (const id of emitted) {
      const route = byId.get(`google/${id}`)
      expect(route, `google/${id} in the snapshot`).toBeDefined()
      expect(src).toContain(`"${id}": { contextWindow: ${route!.context_length}`)
    }
  })

  it("is byte-identical across two generate calls (deterministic)", async () => {
    const a = await llmContextWindowsGenerator.generate(offlineCtx())
    const b = await llmContextWindowsGenerator.generate(offlineCtx())
    expect(a).toEqual(b)
  })

  it("declares the expected generator metadata", () => {
    expect(llmContextWindowsGenerator.name).toBe("llm:context-windows")
    expect(llmContextWindowsGenerator.modality).toBe("llm")
    const ids = llmContextWindowsGenerator.sources.map(s => s.id)
    expect(ids).toEqual([
      "llm-anthropic",
      "llm-groq",
      "llm-xai",
      "llm-moonshot",
      "llm-mistral",
      "llm-openrouter",
    ])
  })

  it("generates the same bytes whether called directly or through the runner (write=false)", async () => {
    const direct = await llmContextWindowsGenerator.generate(offlineCtx())
    const { files } = await runGenerators([llmContextWindowsGenerator], {
      refresh: false,
      write: false,
    })
    expect(files).toEqual(direct)
  })
})
