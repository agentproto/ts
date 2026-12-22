import { describe, expect, it } from "vitest"

import { TOOLS_DETACH_CONFIG_KEYS, toolsDetachSchema } from "../config/tools-detach-schema.js"

describe("tools.detach config schema", () => {
  it("accepts a record keyed by target id with wildcard and bounded afterMs", () => {
    const ok = toolsDetachSchema.safeParse({
      detachDefault: { mode: "auto", afterMs: 15_000 },
      detach: { "agentproto/approval_wait": { mode: "auto", afterMs: 10_000 }, "browser/*": { mode: "never" } },
      modes: { "agentproto/file_write": "approve" },
    })
    expect(ok.success).toBe(true)
    // tools.modes shares the section and survives the round trip
    expect((ok as { data: Record<string, unknown> }).data.modes).toEqual({ "agentproto/file_write": "approve" })
  })

  it("refuses an unknown mode and an afterMs outside 1000 to 45000", () => {
    expect(toolsDetachSchema.safeParse({ detach: { "a/b": { mode: "sometimes" } } }).success).toBe(false)
    expect(toolsDetachSchema.safeParse({ detach: { "a/b": { mode: "auto", afterMs: 999 } } }).success).toBe(false)
    expect(toolsDetachSchema.safeParse({ detachDefault: { mode: "auto", afterMs: 45_001 } }).success).toBe(false)
  })

  it("documents both key paths", () => {
    expect(TOOLS_DETACH_CONFIG_KEYS.map(k => k.path)).toEqual(["tools.detachDefault", "tools.detach.*"])
  })
})
