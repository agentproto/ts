/**
 * `app` verbs resolve one daemon target end to end through `runApp`:
 * `app list` and mutations hit the same daemon, the target identity is
 * displayed, a foreign-home daemon is refused before any MCP call, and
 * `--daemon <url|port>` overrides config/env for every app verb.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const h = vi.hoisted(() => ({
  calls: [] as { url: string; name: string; args: Record<string, unknown> }[],
  responses: {} as Record<string, unknown>,
}))

vi.mock("../app-serve.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../app-serve.js")>()
  return {
    ...mod,
    createDaemonMcpClientGetter: vi.fn(
      (url: string, _name: string) =>
        async () => ({
          callTool: async (req: { name: string; arguments: Record<string, unknown> }) => {
            h.calls.push({ url, name: req.name, args: req.arguments })
            const r = h.responses[req.name]
            if (r instanceof Error) throw r
            return r
          },
          close: async () => {},
        }),
    ),
  }
})

import { runApp } from "../commands/app.js"

let dir: string
let home: string
let agentHome: string
let server: Server
let port: number
let healthBody: Record<string, unknown>
const saved = { HOME: process.env.HOME, AGENTPROTO_HOME: process.env.AGENTPROTO_HOME, PORT: process.env.AGENTPROTO_DAEMON_PORT, URL: process.env.AGENTPROTO_DAEMON_URL }

function result(value: unknown, isError = false) {
  return { isError, content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] }
}

async function healthServer(body: Record<string, unknown>): Promise<void> {
  healthBody = body
  server = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(healthBody))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  port = (server.address() as AddressInfo).port
}

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const so = vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => { out.push(String(c)); return true })
  const se = vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => { err.push(String(c)); return true })
  const code = await runApp(args)
  so.mockRestore()
  se.mockRestore()
  return { code, out: out.join(""), err: err.join("") }
}

beforeEach(async () => {
  h.calls.length = 0
  h.responses = {}
  dir = await mkdtemp(join(tmpdir(), "app-daemon-target-"))
  home = join(dir, "home")
  agentHome = join(home, ".agentproto")
  await mkdir(agentHome, { recursive: true })
  process.env.HOME = home
  process.env.AGENTPROTO_HOME = agentHome
  delete process.env.AGENTPROTO_DAEMON_PORT
  delete process.env.AGENTPROTO_DAEMON_URL
  await healthServer({ status: "ok", home: agentHome, workspace: "/work/project", instanceId: "inst-caller" })
  await writeFile(join(agentHome, "instance-id"), "inst-caller")
  await writeFile(join(agentHome, "config.json"), JSON.stringify({ daemon: { port } }))
  h.responses.app_list = result([{ appId: "@daemon/only", dir: "/apps/daemon", dataDir: "/data/daemon", version: "1.0.0" }])
  h.responses.app_updates = result({ updates: [] })
  h.responses.app_uninstall = result({ appId: "@daemon/only" })
})

afterEach(async () => {
  vi.restoreAllMocks()
  if (process.env.HOME === undefined) delete process.env.HOME
  else process.env.HOME = saved.HOME
  if (saved.AGENTPROTO_HOME === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = saved.AGENTPROTO_HOME
  if (saved.PORT === undefined) delete process.env.AGENTPROTO_DAEMON_PORT
  else process.env.AGENTPROTO_DAEMON_PORT = saved.PORT
  if (saved.URL === undefined) delete process.env.AGENTPROTO_DAEMON_URL
  else process.env.AGENTPROTO_DAEMON_URL = saved.URL
  await new Promise<void>((r) => server.close(() => r()))
  await rm(dir, { recursive: true, force: true })
})

describe("app daemon target consistency", () => {
  it("app list reads the daemon app_list on the configured port and displays the target identity", async () => {
    await writeFile(
      join(agentHome, "apps.json"),
      JSON.stringify({ apps: [{ appId: "@local/only", dir: "/apps/local", dataDir: "/data/local" }] }),
    )
    const { code, out, err } = await run(["app", "list"].slice(1))
    expect(code).toBe(0)
    expect(h.calls.find((c) => c.name === "app_list")?.url).toBe(`http://127.0.0.1:${port}/mcp`)
    expect(out).toContain("@daemon/only")
    expect(out).not.toContain("@local/only")
    const display = out + err
    expect(display).toContain(`127.0.0.1:${port}`)
    expect(display).toContain(agentHome)
    expect(display).toContain("/work/project")
  })

  it("app list and app uninstall target the same daemon", async () => {
    await run(["list"])
    await run(["uninstall", "@daemon/only", "--json"])
    const calls = h.calls.filter((c) => c.name === "app_list" || c.name === "app_uninstall")
    expect(calls.map((c) => c.name)).toEqual(["app_list", "app_uninstall"])
    expect(new Set(calls.map((c) => c.url)).size).toBe(1)
  })

  it("app install of a local dir guards and prints the target only once on the daemon path", async () => {
    const appDir = join(dir, "app")
    await mkdir(join(appDir, ".agentproto"), { recursive: true })
    await writeFile(join(appDir, ".agentproto", "APP.md"), "---\nid: @daemon/only\nversion: 1.0.0\nname: D\n---\n")
    h.responses.app_install = result({ appId: "@daemon/only", version: "1.0.0", dir: appDir, dataDir: "/data/daemon" })
    let healthHits = 0
    const prev = healthBody
    // count health requests through a fetch wrapper
    const origFetch = globalThis.fetch
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/health")) healthHits++
      return origFetch(input, init)
    }))
    try {
      const { code, err } = await run(["install", appDir])
      expect(code).toBe(0)
      expect(h.calls.map((c) => c.name)).toEqual(["app_install"])
      expect(err.match(/targeting daemon/g)?.length ?? 0).toBe(1)
      expect(healthHits).toBe(1)
    } finally {
      vi.unstubAllGlobals()
      healthBody = prev
    }
  })

  it("refuses app list and app uninstall before MCP when the daemon serves another home", async () => {
    healthBody = { status: "ok", home: join(dir, "foreign", ".agentproto"), workspace: "/work/other", instanceId: "inst-other" }
    const listed = await run(["list"])
    expect(listed.code).toBe(1)
    expect(listed.err).toContain("refusing")
    expect(listed.err).toContain(join(dir, "foreign", ".agentproto"))
    const uninstalled = await run(["uninstall", "@daemon/only"])
    expect(uninstalled.code).toBe(1)
    expect(uninstalled.err).toContain("refusing")
    expect(h.calls).toEqual([])
  })

  it("honors --daemon <port> over config/env for list and uninstall and displays it", async () => {
    let healthHits = 0
    const other = createServer((req, res) => {
      if (req.url === "/health") {
        healthHits++
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ status: "ok", home: "/some/other/home", instanceId: "inst-other" }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r))
    const otherPort = (other.address() as AddressInfo).port
    try {
      await writeFile(join(agentHome, "config.json"), JSON.stringify({ daemon: { port } }))
      const listed = await run(["--daemon", String(otherPort), "list"])
      expect(listed.code).toBe(0)
      expect(h.calls.find((c) => c.name === "app_list")?.url).toBe(`http://127.0.0.1:${otherPort}/mcp`)
      expect(listed.out + listed.err).toContain(`127.0.0.1:${otherPort}`)

      await run([`--daemon=http://127.0.0.1:${otherPort}`, "uninstall", "@daemon/only"])
      const calls = h.calls.filter((c) => c.name === "app_list" || c.name === "app_uninstall")
      expect(calls.map((c) => c.url)).toEqual([
        `http://127.0.0.1:${otherPort}/mcp`,
        `http://127.0.0.1:${otherPort}/mcp`,
      ])
      expect(healthHits).toBe(0)
    } finally {
      await new Promise<void>((r) => other.close(() => r()))
    }
  })
})
