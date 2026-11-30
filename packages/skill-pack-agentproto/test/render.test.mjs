import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import {
  deriveManifest,
  renderFamilyBlock,
  renderIndexSkill,
  renderReferencePage,
  renderSkillsTable,
} from "../scripts/render/index.mjs"
const require = createRequire(import.meta.url)
import { firstSentence } from "../scripts/render/text.mjs"
import { gadgetDoc, widgetDoc } from "./fixtures/families.mjs"

const surface = JSON.parse(readFileSync(new URL("./fixtures/surface.json", import.meta.url), "utf8"))

describe("family block", () => {
  const block = renderFamilyBlock(widgetDoc, surface)

  it("renders one case per example", () => {
    expect(block).toContain("**Latest ten**")
    expect(block).toContain("**Only kind a**")
    expect(block).toContain('"tool": "widget_list"')
    expect(block).toContain("Outcome: Rows of kind a.")
  })

  it("renders example JSON in the exact fenced format", () => {
    expect(block).toMatch(/```json\n\{\n {2}"tool": "widget_list",\n {2}"args": \{\n {4}"limit": 10\n {2}\}\n\}\n```/)
  })

  it("renders a conditional human gate with its condition", () => {
    expect(block).toContain("Human gate (when `channel` is `mail`): Press Send in the mail window.")
  })

  it("renders the full-only mention and the multi-profile line", () => {
    expect(block).toContain("MCP profiles: admin, full")
    expect(block).toContain("MCP profiles: full only")
  })

  it("renders required and optional fields, first sentence, pitfalls, tool_help, CLI", () => {
    expect(block).toContain("- Required fields:\n  - `id` (string): Widget id.\n  - `to` (string): Peer name.")
    expect(block).toContain("`kind` (\"a\" | \"b\"): Filter by kind.")
    expect(block).toContain("- Send a widget to a peer.")
    expect(block).not.toContain("Irreversible once delivered")
    expect(block).toContain("`limit` above 100 is clamped.")
    expect(block).toContain('`tool_help` with `{"name": "widget_send"}`')
    expect(block).toContain("`agentproto widget list`")
  })

  it("is deterministic and has no trailing newline (spliced into a file)", () => {
    expect(renderFamilyBlock(widgetDoc, surface)).toBe(block)
    expect(block.endsWith("\n")).toBe(false)
  })

  it("throws when a documented tool is absent from the surface", () => {
    const bad = { ...gadgetDoc, tools: { gadget_missing: gadgetDoc.tools.gadget_ping } }
    expect(() => renderFamilyBlock(bad, surface)).toThrow(/gadget_missing/)
  })
})

describe("reference page", () => {
  it("is a standalone page ending with a single newline", () => {
    const page = renderReferencePage(widgetDoc, surface)
    expect(page.startsWith("# Widgets\n")).toBe(true)
    expect(page).toContain("**Only kind a**")
    expect(page).toContain("See also: `gadget`")
    expect(page.endsWith("\n")).toBe(true)
    expect(page.endsWith("\n\n")).toBe(false)
  })
})

describe("ap-tool-index", () => {
  const index = renderIndexSkill({
    families: [widgetDoc, gadgetDoc],
    surface,
    legacy: ["orphan_tool"],
    claims: { widget: "ap-widget" },
  })

  it("has frontmatter and one line per family with link and dedicated skill", () => {
    expect(index.startsWith("---\nname: ap-tool-index\ndescription: ")).toBe(true)
    expect(index).toContain("[reference](reference/widget.md). Dedicated skill: `ap-widget`.")
    expect(index).toContain("[reference](reference/gadget.md).")
    expect(index).not.toMatch(/gadget\.md\)\. Dedicated/)
  })

  it("lists undocumented tools with their first description sentence", () => {
    expect(index).toContain("## Not yet documented")
    expect(index).toContain("- `orphan_tool`: Does something old.")
    expect(index).not.toContain("Has no doc yet")
    expect(index).not.toMatch(/- `widget_list`/)
    expect(index.endsWith("\n")).toBe(true)
  })

  it("rejects a legacy name absent from the surface", () => {
    expect(() => renderIndexSkill({ families: [], surface, legacy: ["nope"] })).toThrow(/nope/)
  })
})

describe("skills table", () => {
  it("renders sorted rows with the first sentence", () => {
    const t = renderSkillsTable([
      { name: "b-skill", description: "Does B. More text." },
      { name: "a-skill", description: "Does A | pipes." },
    ])
    expect(t.split("\n")).toEqual([
      "| Skill | Use it for |",
      "| --- | --- |",
      "| `a-skill` | Does A \\| pipes. |",
      "| `b-skill` | Does B. |",
    ])
  })
})

describe("derived manifest", () => {
  it("keeps order, appends new skills alphabetically, then the index", () => {
    const m = deriveManifest({ name: "p", skills: ["z", "a", "m"] }, ["m", "z", "a", "y", "b", "ap-tool-index"])
    expect(m.skills).toEqual(["z", "a", "m", "b", "y", "ap-tool-index"])
    expect(m.name).toBe("p")
  })

  it("does not mutate its input", () => {
    const input = { skills: ["a"] }
    deriveManifest(input, ["b"])
    expect(input.skills).toEqual(["a"])
  })
})

describe("real desktop doc against the real surface", () => {
  it("renders every documented desktop tool with valid example blocks", async () => {
    const { TOOL_FAMILY_DOCS } = await import("@agentproto/runtime/tool-docs")
    const real = JSON.parse(
      readFileSync(require.resolve("@agentproto/runtime/tool-surface.json"), "utf8"),
    )
    const doc = TOOL_FAMILY_DOCS.find((d) => d.family === "desktop")
    const page = renderReferencePage(doc, real)
    for (const name of Object.keys(doc.tools)) {
      expect(page).toContain(`## \`${name}\``)
    }
    const blocks = [...page.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]))
    expect(blocks.length).toBeGreaterThan(0)
    for (const b of blocks) expect(Object.keys(b)).toEqual(["tool", "args"])
  })
})

describe("deprecated fields", () => {
  const dep = {
    tools: [
      {
        name: "old_tool",
        description: "Old thing.",
        inputSchema: {
          type: "object",
          properties: {
            harness: { type: "string", description: "Harness slug." },
            adapter: { type: "string", description: "Deprecated alias of `harness`; removed later." },
            Role: { type: "string", description: "Delegation gate. DEPRECATED alias of agent." },
          },
        },
        profiles: ["full"],
      },
    ],
  }
  const doc = {
    ...gadgetDoc,
    tools: { old_tool: { effect: "read", examples: [{ label: "x", args: {}, outcome: "y" }], returns: "z" } },
  }
  it("keeps them out of Required/Optional and lists them on one line", () => {
    const block = renderFamilyBlock(doc, dep)
    expect(block).toContain("  - `harness` (string): Harness slug.")
    expect(block).not.toContain("  - `adapter`")
    expect(block).not.toContain("  - `Role`")
    expect(block).toContain("- Deprecated fields (do not use): `Role`, `adapter`")
  })
})

describe("firstSentence", () => {
  it("does not cut at e.g. inside parentheses (real agent_start.harness)", () => {
    expect(firstSentence("Harness slug (e.g. 'claude-code', 'hermes'); omit when `presetId` supplies one.")).toBe(
      "Harness slug (e.g. 'claude-code', 'hermes'); omit when `presetId` supplies one.",
    )
  })
  it("does not cut after an abbreviation outside brackets", () => {
    expect(firstSentence("Pick a mode, i.e. fast or slow, etc. Then go. More.")).toBe(
      "Pick a mode, i.e. fast or slow, etc. Then go.",
    )
    expect(firstSentence("Use A vs. B for speed. Next.")).toBe("Use A vs. B for speed.")
  })
  it("still cuts at a plain sentence end", () => {
    expect(firstSentence("List widgets. Newest first.")).toBe("List widgets.")
    expect(firstSentence("No period")).toBe("No period")
  })
  it("handles every real surface description without a dangling abbreviation", () => {
    const real = JSON.parse(readFileSync(require.resolve("@agentproto/runtime/tool-surface.json"), "utf8"))
    for (const t of real.tools) expect(firstSentence(t.description)).not.toMatch(/\b(e\.g|i\.e|etc|vs)\.$/i)
  })
})
