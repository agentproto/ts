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
import { forwardBridgeTool } from "../commands/mcp-bridge-call.js"
import { callScopedTool } from "../commands/mcp-app.js"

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
  checkDaemonIdentity,
  fetchDaemonHealthInfo,
  daemonTargetOptionFromValue,
  withDaemonTargetOption,
  daemonTargetExplicit,
  createForwardGuard,
  guardClientCalls,
  isReadOnlyTool,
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

  describe("forwarding paths (table: caller, access, target -> verdict)", () => {
    const listing = {
      listTools: async () => ({
        tools: [
          { name: "quota_status", annotations: { readOnlyHint: true } },
          { name: "app_install", annotations: { readOnlyHint: false } },
        ],
      }),
    }
    const fakeClient = () => ({ ...listing, callTool: vi.fn(async (_p: { name: string }) => ({ content: [{ type: "text", text: "sent" }] })) })
    const env = { HOME: "/tmp/fresh" }
    const text = (r: unknown): string => (r as { content: { text: string }[] }).content[0]!.text

    it("app serve / app dev, local daemon, a tool listed read-only -> passes, no probe", async () => {
      const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
      const client = guardClientCalls(fakeClient(), `${base}/mcp`, "app serve", { env, callerHome: "/tmp/fresh/.agentproto" })
      expect(text(await client.callTool({ name: "quota_status" }))).toBe("sent")
    })

    it("app serve / app dev, local daemon, a tool listed as a write -> refused when the daemon serves another home", async () => {
      const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
      const inner = fakeClient()
      const spy = inner.callTool
      const client = guardClientCalls(inner, `${base}/mcp`, "app serve", { env, callerHome: "/tmp/fresh/.agentproto" })
      const result = (await client.callTool({ name: "app_install" })) as { isError?: boolean }
      expect(result.isError).toBe(true)
      expect(text(result)).toContain("refusing")
      expect(spy).not.toHaveBeenCalled()
    })

    it("app serve / app dev, a tool the daemon does not list, or a listing that fails -> treated as a write", async () => {
      const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
      const client = guardClientCalls(fakeClient(), `${base}/mcp`, "app serve", { env, callerHome: "/tmp/fresh/.agentproto" })
      expect(text(await client.callTool({ name: "something_new" }))).toContain("refusing")
      const broken = { listTools: async () => { throw new Error("down") } }
      expect(await isReadOnlyTool(broken, "quota_status")).toBe(false)
    })

    it("app serve / app dev, same home or explicit target -> passes", async () => {
      const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
      const same = guardClientCalls(fakeClient(), `${base}/mcp`, "app serve", { env, callerHome: "/home/main/.agentproto" })
      expect(text(await same.callTool({ name: "app_install" }))).toBe("sent")
      const explicit = guardClientCalls(fakeClient(), `${base}/mcp`, "app serve", { env, explicit: true })
      expect(text(await explicit.callTool({ name: "app_install" }))).toBe("sent")
    })

    it("mcp-bridge, tool declared read-only -> passes from another home; write or unknown -> refused; AGENTPROTO_MCP_URL names the target", async () => {
      const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
      vi.stubEnv("HOME", "/tmp/fresh")
      vi.stubEnv("AGENTPROTO_HOME", "")
      vi.stubEnv("AGENTPROTO_MCP_URL", "")
      const root = fakeClient()
      const url = `${base}/mcp`
      expect(text(await forwardBridgeTool(root as never, url, { name: "quota_status" }))).toBe("sent")
      expect(text(await forwardBridgeTool(root as never, url, { name: "app_install" }))).toContain("refusing")
      expect(text(await forwardBridgeTool(root as never, url, { name: "never_listed" }))).toContain("refusing")
      const base2 = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
      vi.stubEnv("AGENTPROTO_MCP_URL", `${base2}/mcp`)
      expect(text(await forwardBridgeTool(root as never, `${base2}/mcp`, { name: "app_install" }))).toBe("sent")
    })

    it("mcp-app, read tool -> passes; write tool -> refused from another home", async () => {
      const base = await healthServer({ status: "ok", home: "/home/main/.agentproto" })
      const url = `${base}/apps/x/tool-call`
      const refused = await callScopedTool(url, "t", {}, env, undefined, false)
      expect(refused.isError).toBe(true)
      expect(JSON.stringify(refused)).toContain("refusing")
      const read = await callScopedTool(url, "t", {}, env, undefined, true)
      expect(JSON.stringify(read)).not.toContain("refusing")
    })

    it("a verdict taken while the daemon was unreachable is not kept", async () => {
      let up = false
      const fetchImpl = (async () => {
        if (!up) throw new Error("ECONNREFUSED")
        return new Response(JSON.stringify({ home: "/home/main/.agentproto" }), { status: 200 })
      }) as unknown as typeof fetch
      const guard = createForwardGuard("http://127.0.0.1:1/mcp", { env, callerHome: "/tmp/fresh/.agentproto", fetchImpl })
      expect(await guard()).toBeUndefined()
      up = true
      expect(await guard()).toContain("refusing")
    })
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


describe("health identity parsing and new target paths", () => {
  it("drops blank and non-string /health fields instead of leaking raw values", async () => {
    const base = await healthServer({ status: "ok", home: "   ", instanceId: 123, workspace: 456 })
    expect(await fetchDaemonHealthInfo(base)).toEqual({ url: base, status: "ok" })
    const result = await checkDaemonWriteHome(`${base}/mcp`, {
      env: { HOME: "/tmp/fresh" },
      callerHome: "/tmp/fresh/.agentproto",
    })
    expect(result).toEqual({ ok: true })
    const direct = await checkDaemonIdentity(`${base}/mcp`, {
      env: { HOME: "/tmp/fresh" },
      callerHome: "/tmp/fresh/.agentproto",
      health: { url: base, home: "   ", workspace: 123, instanceId: 456 } as never,
    })
    expect(direct).toEqual({ ok: true })
  })

  it("refuses an instance-id-only mismatch with accurate wording", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agp-instance-"))
    try {
      await writeFile(join(dir, "instance-id"), "inst-caller\n")
      const base = await healthServer({ status: "ok", instanceId: "inst-daemon" })
      const result = await checkDaemonWriteHome(`${base}/mcp`, { env: { HOME: dir }, callerHome: dir })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.message).toContain("different daemon instance")
        expect(result.message).not.toContain("another agentproto home")
        expect(result.message).toContain("inst-daemon")
        expect(result.message).toContain("inst-caller")
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("refuses a workspace mismatch with accurate wording", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agp-workspace-"))
    try {
      const base = await healthServer({ status: "ok", home: dir, workspace: "/work/actual" })
      const result = await checkDaemonIdentity(`${base}/mcp`, {
        env: { HOME: "/tmp/fresh" },
        callerHome: dir,
        expectedWorkspace: "/work/expected",
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.message).toContain("different workspace")
        expect(result.message).not.toContain("another agentproto home")
        expect(result.message).toContain("/work/actual")
        expect(result.message).toContain("/work/expected")
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("parses --daemon values and lets a caller flagPort win over an ambient flagUrl", async () => {
    expect(daemonTargetOptionFromValue("19001")).toEqual({ flagPort: "19001" })
    expect(daemonTargetOptionFromValue("http://127.0.0.1:19001/")).toEqual({ flagUrl: "http://127.0.0.1:19001" })
    expect(daemonTargetOptionFromValue("127.0.0.1:19001")).toEqual({ flagUrl: "http://127.0.0.1:19001" })
    expect(() => daemonTargetOptionFromValue("")).toThrow(/--daemon/)
    expect(() => daemonTargetOptionFromValue("0")).toThrow(/invalid --daemon port/)
    expect(() => daemonTargetOptionFromValue("ftp://x")).toThrow(/invalid --daemon URL/)
    await withDaemonTargetOption({ flagUrl: "http://127.0.0.1:19009" }, async () => {
      expect(resolveDaemonTargetSync({ flagPort: "19001" })).toMatchObject({ port: 19001, source: "flag", explicit: true })
      const resolved = await resolveDaemonTarget({ flagPort: "19001", env: {} })
      expect(resolved).toMatchObject({ port: 19001, source: "flag" })
      expect(await resolveDaemonTarget({ env: {} })).toMatchObject({ port: 19009, source: "url" })
    })
    await withDaemonTargetOption({ flagPort: "19002" }, async () => {
      expect(resolveDaemonTargetSync({})).toMatchObject({ port: 19002, source: "flag", explicit: true })
    })
  })
})
