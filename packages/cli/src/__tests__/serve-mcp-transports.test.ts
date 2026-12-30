/**
 * Tests for the `capabilities.mcpTransports` projection the serve command's
 * adapter resolver applies to the flat handle the runtime reads. The contract
 * under test: an absent declaration means "no restriction" (no key on the
 * handle), while an explicit empty array means the harness accepts NO MCP
 * transport and must survive the projection as `[]` — not be dropped into
 * "unrestricted".
 */
import { describe, expect, it } from "vitest"
import { projectMcpTransports } from "../commands/serve/mcp-transports.js"

describe("projectMcpTransports", () => {
  it("projects no key when the manifest declares no mcpTransports", () => {
    expect(projectMcpTransports(undefined)).toEqual({})
    expect(projectMcpTransports({})).toEqual({})
    expect("mcpTransports" in projectMcpTransports({ resumable: true })).toBe(false)
  })

  it("projects an explicit empty array as accepting no MCP transport", () => {
    expect(projectMcpTransports({ mcpTransports: [] })).toEqual({ mcpTransports: [] })
  })

  it("projects a declared transport list as a copy, not the manifest's array", () => {
    const declared = ["stdio", "http"] as const
    const projected = projectMcpTransports({ mcpTransports: declared })
    expect(projected).toEqual({ mcpTransports: ["stdio", "http"] })
    expect(projected.mcpTransports).not.toBe(declared)
  })
})
