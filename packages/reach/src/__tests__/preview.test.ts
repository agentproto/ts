import { describe, expect, it } from "vitest"

import {
  attachmentNameOf,
  followsPreviewConvention,
  hasPreviewConventionKeys,
  readablePreview,
  readableValue,
  reachContentFromPreview,
} from "../preview.js"

describe("reachContentFromPreview", () => {
  it("keeps the convention: summary, sections, https links, bare attachment names", () => {
    const content = reachContentFromPreview(
      {
        summary: "Submit the form",
        sections: [{ title: "Letter", text: "Dear..." }, { title: 3, text: "bad" }, "junk"],
        links: [
          { label: "Run", url: "https://example.com/run" },
          { label: "Plain", url: "http://example.com" },
          { label: "Script", url: "javascript:alert(1)" },
          { label: "Broken", url: "not a url" },
        ],
        attachments: ["cv.pdf", { name: "shot.png" }, "../etc/passwd", "a/b.txt", "c\\d.txt", "..", "", "cv.pdf"],
        recipe: "linkedin",
        preview: "legacy text",
      },
      "Fallback title",
    )
    expect(content).toEqual({
      summary: "Submit the form",
      sections: [{ title: "Letter", text: "Dear..." }],
      links: [{ label: "Run", url: "https://example.com/run" }],
      attachments: [{ name: "cv.pdf" }, { name: "shot.png" }],
    })
  })

  it("falls back to the record title when there is no summary, and drops legacy keys", () => {
    expect(reachContentFromPreview({ recipe: "x", tool: "y" }, "linkedin · react")).toEqual({ summary: "linkedin · react" })
    expect(reachContentFromPreview({ summary: "   " }, "T")).toEqual({ summary: "T" })
    expect(reachContentFromPreview("a string preview", "T")).toEqual({ summary: "T" })
    expect(reachContentFromPreview(undefined, "T")).toEqual({ summary: "T" })
  })

  it("reads the CRM app shape: objects with filename and mimeType", () => {
    const content = reachContentFromPreview(
      {
        attachments: [
          { filename: "cv.pdf", mimeType: "application/pdf" },
          { filename: "submit-page.png", mimeType: "image/png" },
        ],
      },
      "T",
    )
    expect(content.attachments).toEqual([{ name: "cv.pdf" }, { name: "submit-page.png" }])
  })

  it("drops an object whose name is not a bare file name or that has no name", () => {
    expect(reachContentFromPreview({ attachments: [{ filename: "../x" }, { mimeType: "a/b" }] }, "T")).toEqual({ summary: "T" })
    expect(reachContentFromPreview({ attachments: ["cv.pdf", { name: "a.png" }] }, "T").attachments).toEqual([
      { name: "cv.pdf" },
      { name: "a.png" },
    ])
  })

  it("attachmentNameOf takes name, then filename, then fileName, first non-empty string", () => {
    expect(attachmentNameOf("a.pdf")).toBe("a.pdf")
    expect(attachmentNameOf({ name: "", filename: "b", fileName: "c" })).toBe("b")
    expect(attachmentNameOf({ name: "a", filename: "b" })).toBe("a")
    expect(attachmentNameOf({ fileName: "c" })).toBe("c")
    expect(attachmentNameOf({ name: "../x", filename: "cv.pdf" })).toBe("cv.pdf")
    expect(attachmentNameOf({ name: "  ", filename: "cv.pdf" })).toBe("cv.pdf")
    expect(attachmentNameOf({ name: "../x" })).toBeUndefined()
    expect(attachmentNameOf({ name: 3 })).toBeUndefined()
    expect(attachmentNameOf(null)).toBeUndefined()
  })
})

describe("reachContentFromPreview section body alias", () => {
  it("reads body as text, body winning over text", () => {
    const content = reachContentFromPreview(
      { sections: [{ title: "A", body: "from body" }, { title: "B", text: "from text" }, { title: "C", body: "wins", text: "loses" }] },
      "fallback",
    )
    expect(content.sections).toEqual([
      { title: "A", text: "from body" },
      { title: "B", text: "from text" },
      { title: "C", text: "wins" },
    ])
  })
})

describe("readablePreview: a free-form preview read as text, never JSON", () => {
  it("a list of objects: one block per item, first short field as title, other fields as label: value, long text as a paragraph", () => {
    const preview = [
      {
        agency: "Northwind Studio",
        email: "hello@northwind.example",
        subject: "Spring catalogue",
        body: "Hello,\\n\\nWe have a new catalogue for you.\\nIt ships next week.",
        capture: "shot.png",
      },
    ]
    const readable = readablePreview(preview)
    expect(readable.blocks).toHaveLength(1)
    expect(readable.blocks[0]!.title).toBe("Northwind Studio")
    const fields = Object.fromEntries(readable.blocks[0]!.fields.map(f => [f.label, f]))
    expect(fields.email).toMatchObject({ value: "hello@northwind.example", multiline: false })
    expect(fields.subject).toMatchObject({ value: "Spring catalogue", multiline: false })
    expect(fields.body!.value).toBe("Hello,\n\nWe have a new catalogue for you.\nIt ships next week.")
    expect(fields.body!.value).not.toContain("\\n")
    expect(fields.body!.multiline).toBe(true)
    expect(fields.capture!.value).toBe("shot.png")
    expect(fields.body!.value).not.toMatch(/[{}[\]]/)
  })

  it("a plain object: label: value fields, the resume/summary field lifted as summary", () => {
    const readable = readablePreview({
      category: "publication",
      resume: "A short invented summary",
      messages: [{ agency: "Northwind Studio", subject: "Hello" }],
      note: "First line\\nSecond line",
    })
    expect(readable.summary).toBe("A short invented summary")
    expect(readable.blocks[0]!.fields).toEqual(
      expect.arrayContaining([{ label: "category", value: "publication", multiline: false }]),
    )
    expect(readable.blocks.some(b => b.title === "Northwind Studio")).toBe(true)
    const note = readable.blocks.flatMap(b => b.fields).find(f => f.label === "note")
    expect(note).toMatchObject({ value: "First line\nSecond line", multiline: true })
  })

  it("nested objects and lists never become JSON", () => {
    expect(readableValue({ likes: 3, tags: ["a", "b"] })).toEqual({ text: "likes: 3\ntags: a, b", multiline: true })
    const readable = readablePreview({ counts: { likes: 3 }, tags: ["a", "b"] })
    const text = readable.blocks.flatMap(b => [b.title ?? "", ...b.fields.map(f => `${f.label}: ${f.value}`)]).join("\n")
    expect(text).not.toMatch(/[{}[\]]/)
    expect(text).toContain("likes: 3")
    expect(text).toContain("tags: a, b")
  })

  it("empty and nullish previews say nothing", () => {
    for (const empty of [undefined, null, "", {}, []]) expect(readablePreview(empty).blocks).toEqual([])
  })

  it("can keep list labels, nulls and empty values for a decision surface", () => {
    const preview = { items: [{ product: "Notebook", note: null, sizes: [] }], extra: { presentation: "sheet" } }
    const losses: number[] = []
    const { blocks } = readablePreview(preview, () => { losses.push(1) })
    expect(blocks).toEqual([
      { title: "items:", fields: [] },
      { title: "product: Notebook", fields: [
        { label: "note", value: "null", multiline: false },
        { label: "sizes", value: "(empty list)", multiline: false },
      ] },
      { title: "extra:", fields: [{ label: "presentation", value: "sheet", multiline: false }] },
    ])
    expect(losses).toEqual([])
    expect(readablePreview(preview).blocks[0]!.title).toBe("Notebook")
  })

  it("writes invisible characters visibly in complete previews", () => {
    const text = "a\u034f\u2800\ufe0fb\u200d\t👩‍💻 ❤️ 1️⃣"
    expect(readableValue(text, () => {}).text).toBe("a\\u034f\\u2800\\ufe0fb\\u200d\t👩‍💻 ❤️ 1️⃣")
    expect(readableValue("\t", () => {}).text).toBe("\t")
    expect(readableValue(text).text).toBe(text)
  })

  it("keeps literal line break sequences in complete previews", () => {
    const path = "C:\\new\\notes"
    const items = [{ path }]
    expect(readablePreview(items, () => {}).blocks).toEqual([{ title: `path: ${path}`, fields: [] }])
    expect(readableValue(path, () => {})).toEqual({ text: path, multiline: false })
    expect(readableValue(path)).toEqual({ text: "C:\new\notes", multiline: true })
  })
})

describe("preview convention predicates", () => {
  it("detects convention keys and requires every carried key to have the expected shape", () => {
    expect(hasPreviewConventionKeys({ summary: 42 })).toBe(true)
    expect(hasPreviewConventionKeys({ note: "free form" })).toBe(false)
    expect(followsPreviewConvention(undefined)).toBe(true)
    expect(followsPreviewConvention({ summary: "s" })).toBe(true)
    expect(followsPreviewConvention({ sections: [{ title: "T", text: "x" }] })).toBe(true)
    expect(followsPreviewConvention({ links: [{ label: "Docs", url: "https://example.test/docs" }] })).toBe(true)
    expect(followsPreviewConvention({ attachments: ["report.pdf"] })).toBe(true)
    expect(followsPreviewConvention({ summary: 42 })).toBe(false)
    expect(followsPreviewConvention({ summary: "s", links: { label: "x" } })).toBe(false)
    expect(followsPreviewConvention({ links: [{ label: "Docs", url: "http://example.test/docs" }] })).toBe(false)
    expect(followsPreviewConvention({ summary: "s", attachments: "report.pdf" })).toBe(false)
    expect(followsPreviewConvention({ attachments: ["../secret.txt"] })).toBe(false)
    expect(followsPreviewConvention({ sections: "x" })).toBe(false)
    expect(followsPreviewConvention({ note: "free form" })).toBe(false)
  })
})

describe("the browser-safe entry", () => {
  it("preview.ts imports types only, and no node: module", async () => {
    const { readFileSync } = await import("node:fs")
    const { join } = await import("node:path")
    const source = readFileSync(join(__dirname, "..", "preview.ts"), "utf8")
    const imports = source.match(/^import .*$/gm) ?? []
    expect(imports.length).toBeGreaterThan(0)
    for (const line of imports) expect(line.startsWith("import type ")).toBe(true)
    expect(source).not.toMatch(/node:/)
  })
})
