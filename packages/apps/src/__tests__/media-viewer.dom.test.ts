import { afterEach, describe, expect, it } from "vitest"
import { JSDOM, type DomElement, type DomWindow } from "jsdom"
import { MEDIA_VIEWER_HTML } from "../media-viewer/ui.js"

interface ToolResult {
  content: Array<{ type: "text"; text: string }>
  isError?: true
}

const open: JSDOM[] = []
afterEach(() => {
  while (open.length) open.pop()!.window.close()
})

type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolResult>

function mount(callTool: CallTool): JSDOM {
  const dom = new JSDOM(MEDIA_VIEWER_HTML, {
    runScripts: "dangerously",
    url: "https://media-viewer.test/",
    beforeParse(window: DomWindow) {
      window.McpApp = {
        connect: () =>
          Promise.resolve({
            callTool: (name: string, args: Record<string, unknown>) => callTool(name, args),
            updateModelContext: () => Promise.resolve(),
            onTeardown: () => {},
          }),
      }
    },
  })
  open.push(dom)
  return dom
}

const settle = () => new Promise(resolve => setTimeout(resolve, 30))
const listing = (text: string): ToolResult => ({ content: [{ type: "text", text }] })
const errorEnvelope = (withFlag = true): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ error: "host_only" }) }],
  ...(withFlag ? { isError: true } : {}),
})
const el = (window: DomWindow, id: string): DomElement => {
  const found = window.document.getElementById(id)
  if (!found) throw new Error(`#${id} not found`)
  return found
}
const styleOf = (node: DomElement): { display: string } => (node as unknown as { style: { display: string } }).style

describe("Media Viewer, a failed folder read", () => {
  it("puts the error in place of the empty sentence, with Retry, and keeps the raw code in details", async () => {
    const cases: CallTool[] = [
      async () => { throw new Error("host_only") },
      async () => errorEnvelope(true),
      async () => errorEnvelope(false),
    ]
    for (const callTool of cases) {
      const dom = mount(callTool)
      await settle()
      const doc = dom.window.document
      expect(styleOf(el(dom.window, "empty")).display).not.toBe("block")
      expect(styleOf(el(dom.window, "load-error")).display).toBe("block")
      expect(el(dom.window, "load-error-text").textContent).toBe("Could not read this folder.")
      expect(el(dom.window, "retry-btn").textContent).toBe("Retry")
      expect(el(dom.window, "load-error-detail").textContent).toContain("host_only")
      expect(el(dom.window, "load-error-text").textContent).not.toContain("host_only")
      expect(el(dom.window, "status").textContent).not.toContain("host_only")
      expect(doc.querySelectorAll(".cell .name").length).toBe(0)
    }
  })

  it("Retry reads again and shows the folder when the read succeeds", async () => {
    let fail = true
    const dom = mount(async (name, args) => {
      expect(name).toBe("app_tool_call")
      expect((args.args as Record<string, unknown>).path).toBe(".")
      if (fail) throw new Error("host_only")
      return listing("[DIR] docs\n[FILE] notes.txt")
    })
    await settle()
    expect(styleOf(el(dom.window, "load-error")).display).toBe("block")
    fail = false
    el(dom.window, "retry-btn").dispatchEvent(new dom.window.Event("click"))
    await settle()
    expect(styleOf(el(dom.window, "load-error")).display).toBe("none")
    expect(styleOf(el(dom.window, "empty")).display).toBe("none")
    expect(Array.from(dom.window.document.querySelectorAll(".cell .name")).map(n => n.textContent)).toEqual(["docs", "notes.txt"])
  })

  it("a real empty answer keeps today's empty state", async () => {
    const dom = mount(async () => listing(""))
    await settle()
    const empty = el(dom.window, "empty")
    expect(styleOf(empty).display).toBe("block")
    expect(empty.textContent).toBe("No files in this folder.")
    expect(styleOf(el(dom.window, "load-error")).display).toBe("none")
  })
})
