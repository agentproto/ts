import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { generate, parseDescription } from "../scripts/gen-skills.mjs"
import { gadgetDoc, widgetDoc } from "./fixtures/families.mjs"

const surface = JSON.parse(readFileSync(new URL("./fixtures/surface.json", import.meta.url), "utf8"))

let dir
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gen-skills-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function skill(name, body, description = `The ${name} skill. Second sentence.`) {
  mkdirSync(join(dir, "src", "skills", name), { recursive: true })
  writeFileSync(join(dir, "src", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: "${description}"\n---\n\n# ${name}\n\n${body}\n`)
}
const read = (...p) => readFileSync(join(dir, "dist", "gen", ...p), "utf8")
const run = () =>
  generate({ packageDir: dir, surface, families: [widgetDoc, gadgetDoc], legacy: ["orphan_tool"] })

beforeEach(() => {
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ name: "p", description: "d", skills: ["zeta"] }))
})

describe("gen-skills", () => {
  it("replaces markers, writes the index, the reference pages and the derived manifest", async () => {
    skill("zeta", "## Tools\n\n<!-- tools:widget -->\n\nCount: <!-- gen:tool-count -->")
    skill("alpha", "Plain.")
    skill("agentproto", "<!-- gen:skills-table -->")
    const { manifest, claims } = await run()
    const zeta = read("skills", "zeta", "SKILL.md")
    expect(zeta).toContain('"tool": "widget_send"')
    expect(zeta).toContain("Count: 4")
    expect(zeta).not.toContain("<!--")
    expect(claims).toEqual({ widget: "zeta" })
    expect(read("skills", "ap-tool-index", "SKILL.md")).toContain("Dedicated skill: `zeta`")
    expect(read("skills", "ap-tool-index", "SKILL.md")).toContain("`orphan_tool`")
    expect(existsSync(join(dir, "dist", "gen", "skills", "ap-tool-index", "reference", "gadget.md"))).toBe(true)
    expect(read("skills", "agentproto", "SKILL.md")).toContain("| `alpha` | The alpha skill. |")
    expect(manifest.skills).toEqual(["zeta", "agentproto", "alpha", "ap-tool-index"])
    expect(JSON.parse(read("manifest.json")).sourceDir).toBe("./skills")
  })

  it("fails on a marker naming an unknown family", async () => {
    skill("zeta", "<!-- tools:nope -->")
    await expect(run()).rejects.toThrow(/unknown tool family "nope"/)
  })

  it("fails when a marker is left in the output (a misspelled one)", async () => {
    skill("zeta", "text <!-- tools:widget --> trailing")
    await expect(run()).rejects.toThrow(/marker left in the output/)
  })

  it("allows a marker quoted in inline code", async () => {
    skill("zeta", "Write `<!-- tools:widget -->` alone on a line.")
    await run()
    expect(read("skills", "zeta", "SKILL.md")).toContain("`<!-- tools:widget -->`")
  })

  it("fails when two skills claim one family", async () => {
    skill("zeta", "<!-- tools:widget -->")
    skill("alpha", "<!-- tools:widget -->")
    await expect(run()).rejects.toThrow(/claimed by both/)
  })
})

describe("parseDescription", () => {
  it("reads quoted, plain and folded descriptions", () => {
    expect(parseDescription('---\ndescription: "a: b"\n---\n', "x")).toBe("a: b")
    expect(parseDescription("---\ndescription: plain one\n---\n", "x")).toBe("plain one")
    expect(parseDescription("---\ndescription: >-\n  folded\n  text\nname: x\n---\n", "x")).toBe("folded text")
  })
})
