import { describe, it, expect } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { defineApp } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"
import { pageToolsError } from "../page-tools.js"

async function writeTool(dir: string, id: string): Promise<void> {
  const path = join(dir, ".agentproto", "tools", id, "TOOL.md")
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(
    path,
    matter.stringify("", {
      schema: "agentproto/tool/v1", id, name: id, description: `Tool ${id}.`, version: "1.0.0",
      inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: {} },
    }),
    "utf8",
  )
}

/** Emit a bare app, bundle `tools`, splice `extra` frontmatter lines in, load it back. */
async function loadWith(uiLines: string[], top: string[] = [], tools: string[] = ["panel-note", "list-notes"]) {
  const dir = await mkdtemp(join(tmpdir(), "app-kit-page-tools-"))
  try {
    const { appPath } = await defineApp({ id: "@test/page-desk", agents: [], workflows: [], ui: { html: "<html></html>" } }).emit(dir)
    for (const t of tools) await writeTool(dir, t)
    await mkdir(join(dir, ".agentproto", "ui"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "ui", "index.html"), "<html></html>", "utf8")
    const src = await readFile(appPath, "utf8")
    const withUi = src.replace(/\nui:\n/, `\nui:\n${uiLines.map(l => `  ${l}`).join("\n")}\n`)
    await writeFile(appPath, withUi.replace(/^---\n/, `---\n${top.join("\n")}\n`))
    return await loadAppHandle(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
const ui = (...lines: string[]) => lines

describe("ui.pageTools", () => {
  it("loads from APP.md onto the handle, apart from ui.tools", async () => {
    const app = await loadWith(ui("tools: [list-notes]", "pageTools: [panel-note]"))
    expect(app.ui?.pageTools).toEqual(["panel-note"])
    expect(app.ui?.tools).toEqual(["list-notes"])
  })

  it("absent: no key on the handle", async () => {
    expect("pageTools" in ((await loadWith(ui("tools: [list-notes]"))).ui ?? {})).toBe(false)
  })

  it("survives emit then load", async () => {
    const dir = await mkdtemp(join(tmpdir(), "app-kit-page-tools-rt-"))
    try {
      await writeTool(dir, "panel-note")
      const app = defineApp({
        id: "@test/page-desk", agents: [], workflows: [],
        tools: [(await (async () => { const { loadAppBundledTools } = await import("../load-app-tools.js"); return (await loadAppBundledTools(dir)).tools[0]! })())],
        ui: { html: "<html></html>", pageTools: ["panel-note"] },
      })
      await app.emit(dir)
      expect((await loadAppHandle(dir)).ui?.pageTools).toEqual(["panel-note"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("refuses an id that is not one of the app's own tools", async () => {
    await expect(loadWith(ui("pageTools: [no-such-tool]"))).rejects.toThrow(/not one of the app's own tools/)
  })

  it("refuses an imported id, the gateway verbs and approval tools", () => {
    const ctx = { bundledToolIds: ["approval-grant", "imported:fake/read"], elsewhere: new Map<string, string>() }
    for (const id of ["imported:fake/read", "app_tool_call", "app_link_mint", "approval-grant"]) {
      expect(pageToolsError([id], ctx), id).toBeTypeOf("string")
    }
  })

  it("refuses an id that is also in ui.tools, ui.toolScope or exposes.tools", async () => {
    await expect(loadWith(ui("tools: [panel-note]", "pageTools: [panel-note]"))).rejects.toThrow(/also in `ui.tools`/)
    await expect(
      loadWith(ui("pageTools: [panel-note]"), [
        "exposes:", "  prefix: desk", "  tools:", "    - id: panel-note", "      access: read", '      description: "Reads."',
      ]),
    ).rejects.toThrow(/also in `exposes.tools`/)
  })

  it("refuses an id that is also in ui.toolScope or ui.renders", async () => {
    await expect(
      loadWith(ui("tools: [panel-note]", "renders: [panel-note]", "toolScope: { panel-note: { sessionId: $link.sessionId } }", "pageTools: [panel-note]")),
    ).rejects.toThrow(/also in `ui.toolScope`/)
    await expect(loadWith(ui("tools: [panel-note]", "renders: [panel-note]", "pageTools: [panel-note]"))).rejects.toThrow(/also in `ui.renders`/)
    const ctx = (where: string) => ({ bundledToolIds: ["a"], elsewhere: new Map([["a", where]]) })
    expect(pageToolsError(["a"], ctx("ui.toolScope"))).toMatch(/also in `ui.toolScope`/)
    expect(pageToolsError(["a"], ctx("ui.renders"))).toMatch(/also in `ui.renders`/)
    expect(pageToolsError(["a"], ctx("exposes.tools"))).toMatch(/also in `exposes.tools`/)
  })

  it("refuses duplicates and non-arrays", () => {
    const ctx = { bundledToolIds: ["a"], elsewhere: new Map<string, string>() }
    expect(pageToolsError(["a", "a"], ctx)).toMatch(/twice/)
    expect(pageToolsError("a", ctx)).toMatch(/array/)
  })
})
