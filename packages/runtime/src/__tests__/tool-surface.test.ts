/**
 * `bootToolSurface()` is what the generated skills read: the surface must be
 * exactly the daemon's tool names, every tool must carry a description and a
 * schema, and `validate()` must apply the REAL zod schema (same path as the
 * MCP SDK) so a caller can detect rejected values and silently stripped keys.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DAEMON_TOOL_NAMES } from "../tools/daemon-tool-names.generated.js"
import { bootToolSurface, diffToolNames, renderToolSurface, type ToolSurfaceHandle } from "../tools/tool-surface.js"

let surface: ToolSurfaceHandle

beforeAll(async () => {
  surface = await bootToolSurface()
}, 60_000)

afterAll(async () => {
  await surface?.close()
})

describe("bootToolSurface", () => {
  it("lists exactly DAEMON_TOOL_NAMES", () => {
    expect(surface.tools.map(t => t.name)).toEqual([...DAEMON_TOOL_NAMES].sort())
  })

  it("gives every tool a description, an object schema and profiles", () => {
    for (const t of surface.tools) {
      expect(t.description.length, `${t.name} description`).toBeGreaterThan(0)
      expect(t.inputSchema, `${t.name} schema`).toMatchObject({ type: "object" })
      expect(t.profiles.length, `${t.name} profiles`).toBeGreaterThan(0)
    }
  })

  it("renders byte-stable output", () => {
    expect(renderToolSurface(surface.tools)).toBe(renderToolSurface([...surface.tools].reverse()))
  })

  it("accepts agent_start with a harness and returns the parsed value", async () => {
    const res = await surface.validate("agent_start", { harness: "claude" })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value).toMatchObject({ harness: "claude" })
  })

  it("rejects access given as an arbitrary string", async () => {
    const res = await surface.validate("agent_start", { harness: "claude", access: "banana" })
    expect(res.ok).toBe(false)
  })

  it("exposes keys zod strips, by comparison with the parsed value", async () => {
    const res = await surface.validate("agent_start", { harness: "claude", notAField: 1 })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value).not.toHaveProperty("notAField")
  })

  it("diffToolNames is empty on the real surface and names every gap", () => {
    expect(diffToolNames(surface.tools)).toEqual({ missing: [], extra: [] })
    const dropped = surface.tools.slice(1)
    expect(diffToolNames(dropped).missing).toEqual([surface.tools[0]!.name])
    expect(diffToolNames([...surface.tools, { name: "zz_not_a_tool" }]).extra).toEqual(["zz_not_a_tool"])
  })

  it("reports an unknown tool", async () => {
    expect(await surface.validate("no_such_tool", {})).toMatchObject({ ok: false })
  })
})
