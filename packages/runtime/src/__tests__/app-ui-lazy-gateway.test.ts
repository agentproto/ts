/**
 * The gateway builds an McpServer for every `/mcp` request. Mounting the
 * installed apps' `ui://app_ui_<slug>/view` panels must therefore cost no app
 * file I/O: the `ui.build` source scan and the bundle read belong to
 * `resources/read` of that one panel. Real `createGateway`, isolated HOME; the
 * fs calls that land inside the fixture apps' `src/` and `ui/` are recorded.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import matter from "gray-matter"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { defineApp } from "@agentproto/app"

import type { GatewayHandle } from "../index.js"

const fsCalls = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const record = <F extends (...args: never[]) => unknown>(fn: F): F =>
    ((...args: never[]) => {
      fsCalls.paths.push(String(args[0]))
      return fn(...args)
    }) as F
  return { ...actual, readdir: record(actual.readdir), stat: record(actual.stat), readFile: record(actual.readFile) }
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      srv.close(() => resolve(typeof addr === "object" && addr ? addr.port : 0))
    })
  })
}

let home = ""
let gateway: GatewayHandle
let port = 0
let client: Client
const dirs: Record<"fresh" | "stale", string> = { fresh: "", stale: "" }

/** An app whose bundle is a copy of `src/page.html`, made by its `ui.build`. */
async function writeBuiltApp(name: string): Promise<string> {
  const dir = await mkdtemp(join(home, `${name}-`))
  await defineApp({
    id: `@test/${name}`,
    name,
    agents: [],
    ui: {
      html: `<html><head></head><body>${name} v1</body></html>`,
      title: `${name} panel`,
      csp: { connectDomains: ["https://api.example"] },
    },
  }).emit(dir)
  await mkdir(join(dir, "src"), { recursive: true })
  await writeFile(join(dir, "src", "page.html"), `<html><head></head><body>${name} v1</body></html>`)
  const appMd = join(dir, ".agentproto", "APP.md")
  const parsed = matter(await readFile(appMd, "utf8"))
  const ui = parsed.data.ui as Record<string, unknown>
  ui.build = { command: "cp src/page.html .agentproto/ui/index.html && echo built >> builds.log" }
  await writeFile(appMd, matter.stringify(parsed.content, parsed.data))
  return realpath(dir)
}

/** Recorded fs calls that touched an app's sources or its bundle. */
function panelIo(): string[] {
  return fsCalls.paths.filter(p =>
    Object.values(dirs).some(
      dir => p.startsWith(join(dir, "src")) || p.startsWith(join(dir, ".agentproto", "ui") + sep),
    ),
  )
}

const builds = async (dir: string) =>
  (await readFile(join(dir, "builds.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).length

async function readPanel(slug: string) {
  const res = await client.readResource({ uri: `ui://app_ui_${slug}/view` })
  return res.contents[0] as { text: string; _meta?: { ui?: { csp?: unknown } } }
}

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "app-ui-lazy-gateway-")))
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  const workspace = await mkdtemp(join(home, "ws-"))
  const { createGateway } = await import("../index.js")
  port = await freePort()
  gateway = await createGateway({
    workspace,
    specs: [],
    port,
    boot: false,
    persist: false,
    persistPath: join(home, "sessions.json"),
  })
  client = new Client({ name: "app-ui-lazy-test", version: "0.0.0" })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)))
  for (const name of ["fresh", "stale"] as const) {
    dirs[name] = await writeBuiltApp(name)
    const res = await client.callTool({ name: "app_install", arguments: { dir: dirs[name] } })
    expect(res.isError ?? false, JSON.stringify(res.content)).toBe(false)
  }
  // `stale`: a source edited after the bundle was built.
  const source = join(dirs.stale, "src", "page.html")
  await writeFile(source, "<html><head></head><body>stale v2</body></html>")
  const later = new Date(Date.now() + 60_000)
  await utimes(source, later, later)
}, 60_000)

afterAll(async () => {
  await client?.close()
  await gateway?.stop()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

beforeEach(() => {
  fsCalls.paths.length = 0
})

describe("installed app panels on the gateway", () => {
  it("ping, tools/list, resources/list and tools/call touch no app source or bundle, and start no build", async () => {
    const before = await builds(dirs.stale)
    fsCalls.paths.length = 0

    await client.ping()
    expect(panelIo(), "ping").toEqual([])

    const { tools } = await client.listTools()
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(["app_ui_fresh", "app_ui_stale"]))
    expect(tools.find(t => t.name === "app_ui_stale")!._meta).toMatchObject({
      ui: { resourceUri: "ui://app_ui_stale/view" },
    })
    expect(panelIo(), "tools/list").toEqual([])

    const { resources } = await client.listResources()
    expect(resources.find(r => r.uri === "ui://app_ui_stale/view")!._meta).toMatchObject({
      ui: { csp: { connectDomains: ["https://api.example"] } },
    })
    expect(panelIo(), "resources/list").toEqual([])

    const called = await client.callTool({ name: "app_ui_stale", arguments: { view: "home" } })
    expect(JSON.parse((called.content as { text: string }[])[0]!.text)).toMatchObject({
      appId: "@test/stale",
      view: "home",
    })
    expect(panelIo(), "tools/call").toEqual([])
    expect(await builds(dirs.stale)).toBe(before)
  })

  it("reading a panel checks that app only, bakes the base url and rebuilds a stale bundle", async () => {
    const fresh = await readPanel("fresh")
    expect(fresh.text).toContain("fresh v1")
    expect(fresh.text).toContain(`window.__AGENTPROTO_BASEURL__="http://127.0.0.1:${port}"`)
    expect(fresh._meta?.ui?.csp).toEqual({ connectDomains: ["https://api.example"] })
    const io = panelIo()
    expect(io.some(p => p.startsWith(join(dirs.fresh, "src")))).toBe(true)
    expect(io.filter(p => p.startsWith(dirs.stale))).toEqual([])

    const before = await builds(dirs.stale)
    await readPanel("stale")
    await vi.waitFor(async () => expect((await readPanel("stale")).text).toContain("stale v2"), { timeout: 10_000 })
    expect(await builds(dirs.stale)).toBeGreaterThan(before)
  })
})
