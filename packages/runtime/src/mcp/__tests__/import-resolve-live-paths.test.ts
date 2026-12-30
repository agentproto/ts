import { describe, expect, it } from "vitest"
import { liveSourcePaths } from "../import-resolve.js"
import { MCP_SOURCES, mcpSourcePaths } from "../discovery/index.js"
import { mcpPlatform } from "../discovery/paths.js"
import type { ImportedMcpEntry } from "../imports.js"

function entry(source: string): ImportedMcpEntry {
  return {
    id: `${source}:global:test`,
    alias: "test",
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: { id: `${source}:global:test`, source, scope: "global", name: "test", type: "stdio", command: "echo" },
  } as ImportedMcpEntry
}

describe("liveSourcePaths uses the source registry", () => {
  it("returns registry-declared paths for every non-workspace source", async () => {
    const home = "/tmp/home"
    const env = {} as Record<string, string | undefined>
    const ctx = { home, platform: mcpPlatform(), env }
    for (const source of MCP_SOURCES) {
      const paths = await liveSourcePaths(entry(source.id), home, env)
      expect(paths).toEqual(mcpSourcePaths(source.id, ctx))
      expect(paths.length).toBeGreaterThan(0)
    }
  })

  it("uses the same env as discovery (COPILOT_HOME)", async () => {
    const home = "/tmp/home"
    const env = { COPILOT_HOME: "/tmp/copilot-home" } as Record<string, string | undefined>
    const ctx = { home, platform: mcpPlatform(), env }
    const paths = await liveSourcePaths(entry("copilot"), home, env)
    expect(paths).toEqual(mcpSourcePaths("copilot", ctx))
    expect(paths.some(p => p.includes("/tmp/copilot-home"))).toBe(true)
  })
})
