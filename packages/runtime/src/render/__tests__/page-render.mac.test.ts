/**
 * `page_render` against the real browser, on macOS only: the daemon's engine is
 * `chrome-headless-shell`, which is what a packaged install downloads to
 * `~/.agentproto/chrome-headless-shell` (or what `AGENTPROTO_CHROME_PATH`
 * names). Skipped elsewhere, and skipped when no shell is installed — CI has no
 * browser on its runners, and the unit suite covers the tool with a fake engine.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { existsSync, readdirSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createChromeEngine } from "../chrome-render.js"
import { registerPageRenderTools } from "../page-render.js"

/** The shell `@agentproto/plugin-local-browser` installs, newest build first. */
function installedShell(): string | undefined {
  const override = process.env.AGENTPROTO_CHROME_PATH
  if (override && existsSync(override)) return override
  const root = join(homedir(), ".agentproto", "chrome-headless-shell", "chrome-headless-shell")
  let builds: string[]
  try {
    builds = readdirSync(root).filter(name => name.startsWith("mac"))
  } catch {
    return undefined
  }
  for (const build of builds.sort().reverse()) {
    for (const dir of readdirSync(join(root, build))) {
      const candidate = join(root, build, dir, "chrome-headless-shell")
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

const shell = installedShell()

describe.skipIf(process.platform !== "darwin" || shell === undefined)("page_render on macOS", () => {
  const session = "sess_mac_test"
  let root: string
  let call: (input: Record<string, unknown>) => Promise<{
    content: Array<{ text: string }>
    structuredContent?: Record<string, unknown>
    isError?: boolean
  }>

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "page-render-mac-"))
    const tools = new Map<string, (input: never) => Promise<never>>()
    const server = {
      tool(name: string, _description: string, _schema: unknown, handler: (input: never) => Promise<never>) {
        tools.set(name, handler)
      },
    } as unknown as McpServer
    registerPageRenderTools(server, {
      workspace: root,
      sessions: { get: id => (id === session ? { cwd: root } : undefined) },
      callerSessionId: session,
      engine: createChromeEngine({ resolveBin: async () => shell as string }),
      log: () => undefined,
      networkDenied: () => false,
    })
    call = async input => (tools.get("page_render") as never as (i: unknown) => Promise<never>)(input)
  }, 60_000)

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it("renders a 17-byte page to a PNG and a PDF in the session's directory", async () => {
    const page = join(root, "page.html")
    await writeFile(page, "<html>hi</html>\n\n")
    expect((await stat(page)).size).toBe(17)

    const png = await call({ source: "page.html", format: "png", out: "shot", width: 400, height: 300 })
    expect(png.isError, png.content[0]?.text).toBeUndefined()
    expect(png.structuredContent?.path).toBe("shot.png")
    const pngBytes = await readFile(join(root, "shot.png"))
    expect([...pngBytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(png.structuredContent).toMatchObject({ width: 400, height: 300 })

    const pdf = await call({ source: "page.html", format: "pdf", out: "out.pdf" })
    expect(pdf.isError, pdf.content[0]?.text).toBeUndefined()
    expect(pdf.structuredContent?.path).toBe("out.pdf")
    expect((await readFile(join(root, "out.pdf"))).subarray(0, 4).toString("latin1")).toBe("%PDF")
  }, 90_000)

  it("captures a whole page taller than the viewport", async () => {
    await writeFile(join(root, "tall.html"), '<html><body style="margin:0"><div style="height:1200px">t</div></body></html>')
    const full = await call({ source: "tall.html", format: "png", out: "tall", width: 400, height: 200, fullPage: true })
    expect(full.isError, full.content[0]?.text).toBeUndefined()
    expect(full.structuredContent?.height as number).toBeGreaterThan(200)
  }, 90_000)
})
