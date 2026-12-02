import { describe, expect, it } from "vitest"
import { importMountsForToolFilters, mountImports } from "../session-spawn.js"
import type { ImportedMcpsConfig } from "../mcp-imports.js"

const imported = (entries: Array<[string, string]>): ImportedMcpsConfig => ({
  version: 1,
  imports: entries.map(([id, alias]) => ({
    id,
    alias,
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: { id, source: "claude-code", scope: "global", name: alias, type: "http", url: "https://x.example" },
  })),
})

const ctx = (over: Partial<Parameters<typeof mountImports>[1]> = {}) => ({
  bundleId: "b",
  mcpMountUrl: "http://127.0.0.1:1/mcp" as string | undefined,
  sessionId: "sess 1",
  imported: imported([["a:1", "Alpha!"], ["b", "beta"]]),
  existing: [],
  ...over,
})

describe("mountImports", () => {
  it("builds slugified http entries with an encoded id and callerSessionId", () => {
    const r = mountImports(["a:1"], ctx())
    expect(r.warnings).toEqual([])
    expect(r.mounts).toEqual([
      { name: "alpha", transport: "http", ref: "http://127.0.0.1:1/mcp/imported/a%3A1?callerSessionId=sess%201" },
    ])
  })

  it("collision with an existing entry: existing wins, warns; also dedupes within one call", () => {
    const r = mountImports(["a:1", "b"], ctx({ existing: [{ name: "alpha", transport: "stdio", ref: "x" }] }))
    expect(r.mounts.map(m => m.name)).toEqual(["beta"])
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toContain("existing one wins")
    const twice = mountImports(["b", "b"], ctx())
    expect(twice.mounts).toHaveLength(1)
    expect(twice.warnings).toHaveLength(1)
  })

  it("no mount URL (sandbox / no daemon URL) mounts nothing, silently", () => {
    expect(mountImports(["a:1"], ctx({ mcpMountUrl: undefined }))).toEqual({ mounts: [], warnings: [] })
    expect(mountImports("*", ctx({ mcpMountUrl: undefined }))).toEqual({ mounts: [], warnings: [] })
  })

  it('"*" expands to the current import set', () => {
    const r = mountImports("*", ctx())
    expect(r.mounts.map(m => m.name)).toEqual(["alpha", "beta"])
    expect(mountImports("*", ctx({ imported: imported([]) }))).toEqual({ mounts: [], warnings: [] })
  })

  it("a dangling id is skipped with a warning while others still mount", () => {
    const r = mountImports(["ghost", "b"], ctx())
    expect(r.mounts.map(m => m.name)).toEqual(["beta"])
    expect(r.warnings[0]).toContain('removed MCP import "ghost"')
  })

  it("appends encoded allowTools/denyTools only for imports that have a filter", () => {
    const r = mountImports(
      ["a:1", "b"],
      ctx({ toolFilters: { "a:1": { allow: ["list_*", "get x"], deny: ["list_secrets"] } } }),
    )
    const q = new URL(r.mounts[0]!.ref!).searchParams
    expect(q.get("callerSessionId")).toBe("sess 1")
    expect(q.get("allowTools")).toBe("list_*,get x")
    expect(q.get("denyTools")).toBe("list_secrets")
    expect(r.mounts[0]!.ref).toContain("allowTools=list_*%2Cget%20x")
    expect(r.mounts[1]!.ref).toBe("http://127.0.0.1:1/mcp/imported/b?callerSessionId=sess%201")
  })

  it("applies filters keyed by import id under \"*\" and ignores empty lists", () => {
    const r = mountImports("*", ctx({ toolFilters: { b: { allow: [], deny: ["x"] } } }))
    expect(r.mounts[0]!.ref!).not.toContain("Tools=")
    expect(r.mounts[1]!.ref).toContain("&denyTools=x")
    expect(r.mounts[1]!.ref).not.toContain("allowTools")
  })
})

describe("importMountsForToolFilters", () => {
  const base = { mcpMountUrl: "http://127.0.0.1:1/mcp", sessionId: "s1", imported: imported([["a:1", "Alpha"], ["b", "beta"]]), existing: [] }

  it("mounts an imported server by alias with its allow and deny baked into the ref", () => {
    const r = importMountsForToolFilters({ Alpha: { allowTools: ["read", "list"], denyTools: ["drop"] } }, base)
    expect(r.warnings).toEqual([])
    expect(r.mounts).toEqual([
      {
        name: "alpha",
        transport: "http",
        ref: "http://127.0.0.1:1/mcp/imported/a%3A1?callerSessionId=s1&allowTools=read%2Clist&denyTools=drop",
      },
    ])
  })

  it("matches by import id, mounts a deny-only filter without an allow, and ignores the daemon's own server", () => {
    const r = importMountsForToolFilters({ b: { denyTools: ["x"] }, agentproto: { allowTools: ["file_read"] } }, base)
    expect(r.mounts.map(m => m.ref)).toEqual(["http://127.0.0.1:1/mcp/imported/b?callerSessionId=s1&denyTools=x"])
  })

  it("does not mount a server whose filter admits nothing, and warns on an unknown server", () => {
    const r = importMountsForToolFilters({ beta: { allowTools: [] }, ghost: { allowTools: ["a"] } }, base)
    expect(r.mounts).toEqual([])
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toContain('"ghost"')
  })
})
