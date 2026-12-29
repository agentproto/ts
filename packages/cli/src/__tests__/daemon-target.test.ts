/**
 * Shared daemon target resolution and the foreign-home write guard.
 *
 * Port precedence mirrors `serve`: explicit flag > AGENTPROTO_DAEMON_PORT >
 * config.json daemon.port > 18790. The guard asks the answering daemon's
 * /health which home it serves and refuses a write from another home unless
 * the target was given explicitly.
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const h = vi.hoisted(() => ({
  callTool: vi.fn(),
  resolveDaemonMcpUrl: vi.fn(async () => "http://127.0.0.1:18790/mcp"),
}))
vi.mock("../app-serve.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../app-serve.js")>()
  return {
    ...mod,
    resolveDaemonMcpUrl: h.resolveDaemonMcpUrl,
    createDaemonMcpClientGetter: vi.fn(() => async () => ({
      callTool: h.callTool,
      close: async () => {},
    })),
  }
})

import {
  DEFAULT_DAEMON_PORT,
  parseDaemonPort,
  resolveDaemonPort,
  resolveDaemonTarget,
  resolveDaemonTargetSync,
  checkDaemonWriteHome,
  daemonTargetExplicit,
  createForwardGuard,
  refusedToolResult,
  InvalidDaemonTargetError,
  foreignDaemonRefusal,
} from "../daemon-target.js"

const servers: Server[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  h.callTool.mockReset()
  h.resolveDaemonMcpUrl.mockClear()
  for (const server of servers.splice(0)) await new Promise<void>(r => server.close(() => r()))
})

async function healthServer(body: Record<string, unknown>): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
      return
    }
    res.writeHead(404)
    res.end()
  })
  servers.push(server)
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

describe("resolveDaemonPort", () => {
  it("uses flag > AGENTPROTO_DAEMON_PORT > config > 18790", () => {
    expect(DEFAULT_DAEMON_PORT).toBe(18790)
    expect(resolveDaemonPort({ flagPort: "19001", env: { AGENTPROTO_DAEMON_PORT: "19002" }, configPort: 19003 })).toMatchObject({ port: 19001, explicit: true, source: "flag" })
    expect(resolveDaemonPort({ env: { AGENTPROTO_DAEMON_PORT: "19002" }, configPort: 19003 })).toMatchObject({ port: 19002, explicit: true, source: "env" })
    expect(resolveDaemonPort({ env: {}, configPort: 19003 })).toMatchObject({ port: 19003, explicit: false, source: "config" })
    expect(resolveDaemonPort({ env: {} })).toMatchObject({ port: 18790, explicit: false, source: "default" })
  })

  it("treats a blank AGENTPROTO_DAEMON_PORT as unset and rejects invalid ports", () => {
    expect(resolveDaemonPort({ env: { AGENTPROTO_DAEMON_PORT: "  " }, configPort: 19003 }).port).toBe(19003)
    expect(() => resolveDaemonPort({ flagPort: "abc", env: {} })).toThrow(/--port/)
    expect(() => resolveDaemonPort({ env: { AGENTPROTO_DAEMON_PORT: "70000" } })).toThrow(/AGENTPROTO_DAEMON_PORT/)
    expect(parseDaemonPort("18790")).toBe(18790)
    expect(parseDaemonPort("0")).toBeUndefined()
    expect(parseDaemonPort("80.5")).toBeUndefined()
  })
})

describe("resolveDaemonTarget", () => {
  it("resolves an explicit URL before any port source", () => {
    const target = resolveDaemonTargetSync({
      env: { AGENTPROTO_DAEMON_URL: "http://127.0.0.1:19999/", AGENTPROTO_DAEMON_PORT: "19002" },
      configPort: 19003,
    })
    expect(target).toMatchObject({ baseUrl: "http://127.0.0.1:19999", port: 19999, explicit: true, source: "url" })
    expect(target.mcpUrl).toBe("http://127.0.0.1:19999/mcp")
  })

  it("builds a loopback base and /mcp URL from the resolved port", () => {
    const target = resolveDaemonTargetSync({ env: { AGENTPROTO_DAEMON_PORT: "19002" }, configPort: 19003 })
    expect(target.baseUrl).toBe("http://127.0.0.1:19002")
    expect(target.mcpUrl).toBe("http://127.0.0.1:19002/mcp")
    expect(target.explicit).toBe(true)
  })

  it("reads config.json when no flag or env port is given", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agp-target-"))
    try {
      await mkdir(join(dir, ".agentproto"), { recursive: true })
      await writeFile(join(dir, ".agentproto", "config.json"), JSON.stringify({ daemon: { port: 19111 } }))
      const prevHome = process.env.AGENTPROTO_HOME
      process.env.AGENTPROTO_HOME = join(dir, ".agentproto")
      try {
        const target = await resolveDaemonTarget({ env: {} })
        expect(target).toMatchObject({ port: 19111, explicit: false, source: "config" })
      } finally {
        if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
        else process.env.AGENTPROTO_HOME = prevHome
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("checkDaemonWriteHome", () => {
  it("allows a write when the daemon serves the caller's home", async () => {
    const base = await healthServer({ status: "ok", home: "/tmp/caller-home/.agentproto" })
    const result = await checkDaemonWriteHome(`${base}/mcp`, {
      env: { HOME: "/tmp/caller-home" },
      callerHome: "/tmp/caller-home/.agentproto",
    })
    expect(result).toMatchObject({ ok: true, daemonHome: "/tmp/caller-home/.agentproto" })
  })

  it("refuses a write when the daemon serves another home, naming both homes and how to target explicitly", async () => {
    const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
    const result = await checkDaemonWriteHome(`${base}/mcp`, {
      env: { HOME: "/tmp/fresh" },
      callerHome: "/tmp/fresh/.agentproto",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain("/home/main/.agentproto")
    expect(result.message).toContain("/tmp/fresh/.agentproto")
    expect(result.message).toContain("refusing")
    expect(result.message).toContain("AGENTPROTO_DAEMON_PORT")
    expect(result.message).toContain("AGENTPROTO_DAEMON_URL")
  })

  it("allows a write when the target was given explicitly via AGENTPROTO_DAEMON_PORT or AGENTPROTO_DAEMON_URL, without probing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
    expect(
      await checkDaemonWriteHome(`${base}/mcp`, {
        env: { HOME: "/tmp/fresh", AGENTPROTO_DAEMON_PORT: "18790" },
        callerHome: "/tmp/fresh/.agentproto",
      }),
    ).toEqual({ ok: true })
    expect(
      await checkDaemonWriteHome(`${base}/mcp`, {
        env: { HOME: "/tmp/fresh", AGENTPROTO_DAEMON_URL: base },
        callerHome: "/tmp/fresh/.agentproto",
      }),
    ).toEqual({ ok: true })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("does not treat AGENTPROTO_MCP_URL or a worktree service's AGENTPROTO_PORT as an explicit daemon target", async () => {
    const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
    for (const env of [
      { HOME: "/tmp/fresh", AGENTPROTO_MCP_URL: `${base}/mcp` },
      { HOME: "/tmp/fresh", AGENTPROTO_PORT: "18790" },
    ]) {
      expect(daemonTargetExplicit(env)).toBe(false)
      const result = await checkDaemonWriteHome(`${base}/mcp`, { env, callerHome: "/tmp/fresh/.agentproto" })
      expect(result.ok).toBe(false)
    }
    expect(resolveDaemonPort({ env: { AGENTPROTO_PORT: "19999" }, configPort: 19003 })).toMatchObject({ port: 19003, source: "config" })
  })

  it("a forwarding guard refuses a foreign home once per burst, lets reads and explicit targets through", async () => {
    const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const env = { HOME: "/tmp/fresh" }
    const guard = createForwardGuard(`${base}/mcp`, { env, callerHome: "/tmp/fresh/.agentproto", verb: "mcp-bridge" })
    expect(await guard(true)).toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()
    const first = await guard()
    expect(first).toContain("refusing")
    expect(first).toContain("/home/main/.agentproto")
    expect(await guard()).toBe(first)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(refusedToolResult(first!)).toMatchObject({ isError: true, content: [{ type: "text", text: first }] })
    const explicit = createForwardGuard(`${base}/mcp`, { env, callerHome: "/tmp/fresh/.agentproto", explicit: true })
    expect(await explicit()).toBeUndefined()
    const same = createForwardGuard(`${base}/mcp`, { env, callerHome: "/home/main/.agentproto" })
    expect(await same()).toBeUndefined()
  })

  it("an invalid AGENTPROTO_DAEMON_PORT is a plain validation error, not a crash", () => {
    expect(() => resolveDaemonPort({ env: { AGENTPROTO_DAEMON_PORT: "abc" } })).toThrow(InvalidDaemonTargetError)
    expect(() => resolveDaemonPort({ env: { AGENTPROTO_DAEMON_PORT: "abc" } })).toThrow(/AGENTPROTO_DAEMON_PORT "abc"/)
  })

  it("derives the caller home from the passed env when no explicit callerHome is given", async () => {
    const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
    const result = await checkDaemonWriteHome(`${base}/mcp`, { env: { HOME: "/work/fresh" } })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.callerHome).toBe("/work/fresh/.agentproto")
  })

  it("allows a write when /health has no home field or cannot be reached (older daemon / offline)", async () => {
    const noHome = await healthServer({ status: "ok" })
    expect(
      await checkDaemonWriteHome(`${noHome}/mcp`, {
        env: { HOME: "/tmp/fresh" },
        callerHome: "/tmp/fresh/.agentproto",
      }),
    ).toEqual({ ok: true })
    expect(
      await checkDaemonWriteHome("http://127.0.0.1:1/mcp", {
        env: { HOME: "/tmp/fresh" },
        callerHome: "/tmp/fresh/.agentproto",
      }),
    ).toEqual({ ok: true })
  })
})

describe("app commands refuse a foreign-home daemon", () => {
  it("refuses app install of a local dir before calling app_install", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agp-install-guard-"))
    try {
      const appDir = join(dir, "app")
      await mkdir(join(appDir, ".agentproto"), { recursive: true })
      await writeFile(join(appDir, ".agentproto", "APP.md"), "---\nid: @a/b\nversion: 0.1.0\nname: B\n---\n")
      const base = await healthServer({ status: "ok", home: join(dir, "foreign-home", ".agentproto") })
      h.resolveDaemonMcpUrl.mockResolvedValue(`${base}/mcp`)
      h.callTool.mockResolvedValue({ content: [{ type: "text", text: "{}" }] })
      const prevHome = process.env.AGENTPROTO_HOME
      process.env.AGENTPROTO_HOME = join(dir, "caller-home", ".agentproto")
      const writes: string[] = []
      vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
        writes.push(String(chunk))
        return true
      })
      try {
        const { runAppInstall } = await import("../commands/app.js")
        const code = await runAppInstall([appDir])
        expect(code).toBe(1)
        expect(h.callTool).not.toHaveBeenCalled()
        const err = writes.join("")
        expect(err).toContain("refusing")
        expect(err).toContain(join(dir, "foreign-home", ".agentproto"))
        expect(err).toContain(join(dir, "caller-home", ".agentproto"))
      } finally {
        if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
        else process.env.AGENTPROTO_HOME = prevHome
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("foreignDaemonRefusal", () => {
  it("is a stable refusal message", () => {
    const text = foreignDaemonRefusal("app install", "http://127.0.0.1:18790/mcp", "/caller/.agentproto", "/main/.agentproto")
    expect(text).toContain("refusing")
    expect(text).toContain("/caller/.agentproto")
    expect(text).toContain("/main/.agentproto")
  })
})
