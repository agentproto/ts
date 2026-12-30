import { describe, expect, it } from "vitest"
import { parseMcpServerEntry } from "../discovery/parse.js"

describe("launch-approval source parsing stays strict", () => {
  it("does not accept lax forms for claude-code and codex", () => {
    for (const source of ["claude-code", "codex"]) {
      const arrayCmd = parseMcpServerEntry({ source, scope: "global", name: "a", raw: { command: ["npx", "-y", "x"] } })
      expect(arrayCmd?.command).toBeUndefined()
      expect(arrayCmd?.type).toBe("unknown")

      const localType = parseMcpServerEntry({ source, scope: "global", name: "b", raw: { type: "local", command: "npx", args: ["-y", "x"] } })
      expect(localType?.type).toBe("stdio")

      const remoteType = parseMcpServerEntry({ source, scope: "global", name: "c", raw: { type: "remote", url: "https://example.test/mcp" } })
      expect(remoteType?.type).toBe("http")

      const serverUrl = parseMcpServerEntry({ source, scope: "global", name: "d", raw: { serverUrl: "https://example.test/mcp" } })
      expect(serverUrl?.url).toBeUndefined()
      expect(serverUrl?.type).toBe("unknown")
    }
    // non-strict sources may still use these forms
    const ok = parseMcpServerEntry({ source: "opencode", scope: "global", name: "a", raw: { command: ["npx", "-y", "x"] } })
    expect(ok?.command).toBe("npx")
    expect(ok?.args).toEqual(["-y", "x"])
  })

  it("falls back to entry shape for non-stdio/http/sse declared types (main-compatible)", () => {
    const cases = ["streamable_http", "streamablehttp", "remote", "local"] as const
    for (const source of ["claude-code", "codex"]) {
      for (const declared of cases) {
        expect(parseMcpServerEntry({ source, scope: "global", name: "u", raw: { type: declared, url: "https://example.test/mcp" } })?.type).toBe("http")
        expect(parseMcpServerEntry({ source, scope: "global", name: "c", raw: { type: declared, command: "npx" } })?.type).toBe("stdio")
        expect(parseMcpServerEntry({ source, scope: "global", name: "n", raw: { type: declared } })?.type).toBe("unknown")
      }
    }
    // case-sensitive like main: "SSE" is not "sse", so falls back to shape
    expect(parseMcpServerEntry({ source: "claude-code", scope: "global", name: "s", raw: { type: "SSE", url: "https://example.test/mcp" } })?.type).toBe("http")
  })

  it("falls back to entry shape for unrecognized declared type", () => {
    for (const source of ["claude-code", "codex", "cursor"]) {
      expect(parseMcpServerEntry({ source, scope: "global", name: "s", raw: { type: "streamable-http", url: "https://example.test/mcp" } })?.type).toBe("http")
      expect(parseMcpServerEntry({ source, scope: "global", name: "c", raw: { type: "something-else", command: "npx" } })?.type).toBe("stdio")
      expect(parseMcpServerEntry({ source, scope: "global", name: "n", raw: { type: "something-else" } })?.type).toBe("unknown")
    }
  })

  it("skips disabled servers", () => {
    expect(parseMcpServerEntry({ source: "cursor", scope: "global", name: "x", raw: { command: "npx", disabled: true } })).toBeNull()
    expect(parseMcpServerEntry({ source: "cursor", scope: "global", name: "y", raw: { command: "npx", enabled: false } })).toBeNull()
    expect(parseMcpServerEntry({ source: "cursor", scope: "global", name: "z", raw: { command: "npx", enabled: true } })?.command).toBe("npx")
  })
})
