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

const pngOf = (width: number, height: number): Buffer => {
  const bytes = Buffer.alloc(33)
  bytes.writeUInt32BE(0x89504e47, 0)
  bytes.writeUInt32BE(0x0d0a1a0a, 4)
  bytes.writeUInt32BE(13, 8)
  bytes.write("IHDR", 12, "latin1")
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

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

  it("refuses what the page itself asks for outside the accepted folder and the public network", async () => {
    await writeFile(join(root, "logo.png"), pngOf(1, 1))
    await writeFile(
      join(root, "linked.html"),
      '<html><body><img src="logo.png"><img src="file:///etc/hosts">' +
        '<iframe src="http://127.0.0.1:9/"></iframe>' +
        '<script>fetch("http://127.0.0.1:9/data").catch(() => {})</script></body></html>',
    )
    const result = await call({ source: "linked.html", format: "png", out: "linked", width: 400, height: 200 })
    expect(result.isError, result.content[0]?.text).toBeUndefined()
    // The page's own file load outside the folder, its frame and its request to a
    // local address: three refusals, and the PNG is still produced.
    expect(result.structuredContent?.blocked as number).toBeGreaterThanOrEqual(3)
    const bytes = await readFile(join(root, "linked.png"))
    expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
  }, 90_000)

  it("fails the render when the page opens a socket at a refused address", async () => {
    await writeFile(
      join(root, "socket.html"),
      '<html><body><script>try { new WebSocket("ws://127.0.0.1:9/") } catch (e) {}</script></body></html>',
    )
    const result = await call({ source: "socket.html", format: "png", out: "socket", width: 320, height: 240 })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain("render:url_denied")
    expect(existsSync(join(root, "socket.png"))).toBe(false)
  }, 90_000)

  it("captures a whole page taller than the viewport", async () => {
    await writeFile(join(root, "tall.html"), '<html><body style="margin:0"><div style="height:1200px">t</div></body></html>')
    const full = await call({ source: "tall.html", format: "png", out: "tall", width: 400, height: 200, fullPage: true })
    expect(full.isError, full.content[0]?.text).toBeUndefined()
    expect(full.structuredContent?.height as number).toBeGreaterThan(200)
  }, 90_000)
})
