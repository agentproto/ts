import { describe, it, expect } from "vitest"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_GC_IGNORED_ARTIFACTS } from "../ignored-artifacts.js"
import { loadGlobalGcRules, resolveGcRules } from "../gc-rules.js"
import { parseConfig } from "../config.js"

describe("resolveGcRules", () => {
  it("with no layer returns the defaults", () => {
    expect(resolveGcRules([])).toEqual({ ignoredArtifacts: [...DEFAULT_GC_IGNORED_ARTIFACTS] })
    expect(resolveGcRules([null, undefined]).ignoredArtifacts).toEqual([...DEFAULT_GC_IGNORED_ARTIFACTS])
  })

  it("extends artifact lists additively across layers, deduped", () => {
    const r = resolveGcRules([{ ignoredArtifacts: ["a", "dist"] }, { ignoredArtifacts: ["b", "a"] }])
    expect(r.ignoredArtifacts).toEqual([...DEFAULT_GC_IGNORED_ARTIFACTS, "a", "b"])
  })

  it("replaceIgnoredArtifacts drops the lower layers", () => {
    const r = resolveGcRules([{ ignoredArtifacts: ["a"] }, { ignoredArtifacts: ["b"], replaceIgnoredArtifacts: true }])
    expect(r.ignoredArtifacts).toEqual(["b"])
  })

  it("scalars: last layer wins", () => {
    expect(resolveGcRules([{ minIdleHours: 1 }, { minIdleHours: 48 }]).minIdleHours).toBe(48)
    expect(resolveGcRules([{ activeMinutes: 5 }, {}]).activeMinutes).toBe(5)
    expect(resolveGcRules([]).minIdleHours).toBeUndefined()
  })
})

describe("global + workspace sources", () => {
  it("loadGlobalGcRules: missing file → null, valid → parsed, invalid → throws", async () => {
    const home = await mkdtemp(join(tmpdir(), "gc-rules-"))
    try {
      expect(await loadGlobalGcRules(home)).toBeNull()
      await writeFile(join(home, "gc-rules.json"), JSON.stringify({ minIdleHours: 24 }))
      expect(await loadGlobalGcRules(home)).toEqual({ minIdleHours: 24 })
      await writeFile(join(home, "gc-rules.json"), JSON.stringify({ minIdleHours: -1 }))
      await expect(loadGlobalGcRules(home)).rejects.toThrow(/failed validation/)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("agentproto.json accepts worktree.gc", () => {
    const cfg = parseConfig(JSON.stringify({ worktree: { gc: { ignoredArtifacts: ["x/*"], minIdleHours: 48 } } }))
    expect(cfg.worktree?.gc).toEqual({ ignoredArtifacts: ["x/*"], minIdleHours: 48 })
  })
})

describe("cross-layer precedence of the idle guards", () => {
  it("a higher layer setting one guard replaces the other from lower layers", () => {
    const a = resolveGcRules([{ minIdleHours: 48 }, { activeMinutes: 30 }])
    expect(a.activeMinutes).toBe(30)
    expect(a.minIdleHours).toBeUndefined()
    const b = resolveGcRules([{ activeMinutes: 30 }, { minIdleHours: 48 }])
    expect(b.minIdleHours).toBe(48)
    expect(b.activeMinutes).toBeUndefined()
  })
  it("a layer setting neither keeps the lower choice", () => {
    expect(resolveGcRules([{ minIdleHours: 48 }, { ignoredArtifacts: ["x"] }]).minIdleHours).toBe(48)
  })
})
