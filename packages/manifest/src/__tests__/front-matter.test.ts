import { afterEach, describe, expect, it } from "vitest"
import { FrontMatterLanguageError, parseYamlDocument, readFrontMatter, writeFrontMatter } from "../front-matter.js"

const MARK = "__frontMatterMark"
const g = globalThis as Record<string, unknown>
afterEach(() => {
  delete g[MARK]
})

const script = `({ id: (globalThis.${MARK} = true, "x") })`

describe("readFrontMatter", () => {
  it("reads ordinary YAML as before", () => {
    const f = readFrontMatter("---\nid: acme\nlist:\n  - a\n  - b\n---\n# Body\n")
    expect(f.data).toEqual({ id: "acme", list: ["a", "b"] })
    expect(f.content).toBe("# Body\n")
  })

  it("keeps `---yaml`, `---yml` and a bare `---` as YAML", () => {
    expect(readFrontMatter("---yaml\na: 1\n---\n").data).toEqual({ a: 1 })
    expect(readFrontMatter("---YML\na: 1\n---\n").data).toEqual({ a: 1 })
    expect(readFrontMatter("---\na: 1\n---\nx").content).toBe("x")
  })

  it("a file with no header has empty data and the whole text as content", () => {
    expect(readFrontMatter("# Just text\n")).toMatchObject({ data: {}, content: "# Just text\n" })
    expect(readFrontMatter("")).toMatchObject({ data: {}, content: "" })
  })

  it.each(["js", "javascript", "json", "toml"])("refuses a `---%s` header and runs nothing", language => {
    expect(() => readFrontMatter(`---${language}\n${script}\n---\n`)).toThrow(FrontMatterLanguageError)
    expect(() => readFrontMatter(`---${language}\n${script}\n---\n`)).toThrow(/must be YAML/)
    expect(g[MARK]).toBeUndefined()
  })

  it.each(["js", "javascript", "json", "toml"])("refuses a `---%s` header after a byte order mark", language => {
    expect(() => readFrontMatter(`\uFEFF---${language}\n${script}\n---\n`)).toThrow(FrontMatterLanguageError)
    expect(g[MARK]).toBeUndefined()
  })

  it("still reads YAML after a byte order mark", () => {
    expect(readFrontMatter("\uFEFF---\na: 1\n---\nx").data).toEqual({ a: 1 })
    expect(readFrontMatter("\uFEFF---yaml\na: 1\n---\n").data).toEqual({ a: 1 })
  })

  it("returns a fresh data object each call (no shared parse cache)", () => {
    const text = "---\na: 1\n---\n"
    const first = readFrontMatter(text)
    ;(first.data as Record<string, unknown>).a = 2
    expect(readFrontMatter(text).data).toEqual({ a: 1 })
  })
})

describe("writeFrontMatter", () => {
  it("writes a YAML header and the body", () => {
    expect(writeFrontMatter("\nBody\n", { id: "acme" })).toBe("---\nid: acme\n---\n\nBody\n")
  })

  it("keeps a body that starts with a script header as text and runs nothing", () => {
    const body = `---js\n${script}\n---\ntext\n`
    const out = writeFrontMatter(body, { id: "acme" })
    expect(out).toBe(`---\nid: acme\n---\n${body}`)
    expect(g[MARK]).toBeUndefined()
    expect(() => readFrontMatter(out)).not.toThrow()
    expect(readFrontMatter(out).data).toEqual({ id: "acme" })
  })
})

describe("parseYamlDocument", () => {
  it("parses a plain YAML document", () => {
    expect(parseYamlDocument("a: 1\nb: [x, y]\n")).toEqual({ a: 1, b: ["x", "y"] })
  })
})
