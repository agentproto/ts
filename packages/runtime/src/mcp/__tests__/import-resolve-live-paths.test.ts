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
    const ctx = { home, platform: mcpPlatform(), env: {} as Record<string, string | undefined> }
    for (const source of MCP_SOURCES) {
      const paths = await liveSourcePaths(entry(source.id), home)
      expect(paths).toEqual(mcpSourcePaths(source.id, ctx))
      expect(paths.length).toBeGreaterThan(0)
    }
  })
})
