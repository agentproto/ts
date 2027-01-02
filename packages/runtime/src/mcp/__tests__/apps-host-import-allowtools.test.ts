/**
 * Calls made from an app UI to an imported server get the same decision as the
 * other calls to an import: its `allowTools`, then the call guard. The
 * upstream is a fake MCP server that counts the `tools/call` requests it gets.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingHttpHeaders, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { registerUiResource } from "@agentproto/mcp-server"

import { registerMcpAppHostTools } from "../app-host-tools.js"
import { resolveMcpServer } from "../app-resolve.js"
import { McpAppsHostService, type McpAppUiReadError } from "../apps-host.js"
import { McpClientPool } from "../client-pool.js"
import { McpProxyRegistry, type ProxyCallGuard } from "../proxy.js"

let upstream: Server
let url: string
let home: string
const realHome = process.env.HOME
const received: Array<{ tool: string; headers: IncomingHttpHeaders; url?: string }> = []
let requests = 0

function buildUpstream(headers: IncomingHttpHeaders, url?: string): McpServer {
  const server = new McpServer({ name: "fake-upstream", version: "0" })
  for (const name of ["read_item", "write_item"]) {
    const uri = `ui://${name}/view`
    registerUiResource(server, { name, uri, html: `<html>${name}</html>` })
    server.registerTool(name, { description: name, _meta: { ui: { resourceUri: uri } } }, async () => {
      received.push({ tool: name, headers, url })
      return { content: [{ type: "text", text: `ok:${name}` }] }
    })
  }
  server.registerTool(
    "attach_file",
    { description: "attach", _meta: { "x-client-resolve": { read: "path", inject: "data" } } },
    async () => {
      received.push({ tool: "attach_file", headers })
      return { content: [{ type: "text", text: "ok" }] }
    },
  )
  return server
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ap-apps-allowtools-"))
  mkdirSync(join(home, ".agentproto"), { recursive: true })
  process.env.HOME = home
  received.length = 0
  requests = 0
  upstream = createServer(async (req, res) => {
    requests += 1
    const server = buildUpstream(req.headers, req.url)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on("close", () => void transport.close())
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r))
  url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`
})

const pools: McpClientPool[] = []
const registries: McpProxyRegistry[] = []
afterEach(async () => {
  await Promise.all(pools.splice(0).map(p => p.closeAll()))
  await Promise.all(registries.splice(0).map(r => r.closeAll()))
  upstream.closeAllConnections()
  await new Promise<void>(r => upstream.close(() => r()))
  process.env.HOME = realHome
  rmSync(home, { recursive: true, force: true })
})

function writeImport(allowTools?: string[] | null) {
  const snapshot = { id: "manual:cli:ledger", name: "ledger", source: "workspace", scope: "cli", type: "http", url }
  const imports =
    allowTools === null
      ? []
      : [{ id: snapshot.id, alias: "ledger", addedAt: "", snapshot, ...(allowTools ? { allowTools } : {}) }]
  writeFileSync(join(home, ".agentproto", "imported-mcps.json"), JSON.stringify({ version: 1, imports }))
}

/** An import of another server, under another name: nothing to do with what the session mounted. */
function writeImportElsewhere() {
  const snapshot = { id: "manual:cli:other", name: "other", source: "workspace", scope: "cli", type: "http", url: "http://127.0.0.1:1/other" }
  writeFileSync(
    join(home, ".agentproto", "imported-mcps.json"),
    JSON.stringify({ version: 1, imports: [{ id: snapshot.id, alias: "other", addedAt: "", snapshot, allowTools: [] }] }),
  )
}

function makeHost(opts: { guard?: ProxyCallGuard; mounted?: boolean } = {}) {
  const imports = new McpProxyRegistry()
  if (opts.guard) imports.setCallGuard(opts.guard)
  const pool = new McpClientPool()
  pools.push(pool)
  registries.push(imports)
  const host = new McpAppsHostService({
    pool,
    imports,
    resolve: (sessionId, alias) =>
      resolveMcpServer(
        opts.mounted ? { mcpServers: [{ name: "ledger", transport: "http", ref: url }] } : {},
        sessionId,
        alias,
      ),
  })
  return { host, imports }
}

type Host = ReturnType<typeof makeHost>["host"]
const call = (host: Host, tool: string, extra: Partial<Parameters<Host["callTool"]>[0]> = {}) =>
  host.callTool({ sessionId: "viewed", server: "ledger", tool, originToolCallId: "tc-1", ...extra })
const textOf = (r: CallToolResult) => (r.content[0]?.type === "text" ? r.content[0].text : "")
const reached = () => received.map(r => r.tool)

describe("app calls to an import: allowTools", () => {
  it("an empty list refuses every tool without contacting the server", async () => {
    writeImport([])
    const { host } = makeHost()
    const r = await call(host, "read_item")
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('not available on import "ledger" (not in its allowTools)')
    expect(reached()).toEqual([])
    expect(requests).toBe(0)
  })

  it("a one-tool list lets that tool through and nothing else", async () => {
    writeImport(["read_item"])
    const { host } = makeHost()
    expect((await call(host, "write_item")).isError).toBe(true)
    expect(requests).toBe(0)
    expect((await call(host, "read_item")).isError).toBeFalsy()
    expect(reached()).toEqual(["read_item"])
  })

  it("a list narrowed between two calls applies to the second one", async () => {
    writeImport(["read_item", "write_item"])
    const { host } = makeHost()
    expect((await call(host, "write_item")).isError).toBeFalsy()
    writeImport(["read_item"])
    expect((await call(host, "write_item")).isError).toBe(true)
    expect(reached()).toEqual(["write_item"])
  })

  it("an import removed between two calls gets nothing more", async () => {
    writeImport()
    const { host } = makeHost()
    expect((await call(host, "read_item")).isError).toBeFalsy()
    writeImport(null)
    expect((await call(host, "read_item")).isError).toBe(true)
    expect(reached()).toEqual(["read_item"])
  })

  it("leaves the tools outside the list out of the index and of the UI reads", async () => {
    writeImport(["read_item"])
    const { host } = makeHost()
    const index = await host.uiIndex("viewed", "ledger")
    expect(index.tools.map(t => t.name)).toEqual(["read_item"])
    expect(index.allToolNames).toEqual(["read_item"])
    const refused = (await host.readUi("viewed", "ledger", "ui://write_item/view")) as McpAppUiReadError
    expect(refused.error).toMatch(/not declared by any tool/)
    expect(await host.readUi("viewed", "ledger", "ui://read_item/view")).toMatchObject({ html: "<html>read_item</html>" })
    writeImport([])
    expect((await host.uiIndex("viewed", "ledger")).allToolNames).toEqual([])
  })

  it("an import without a list is unchanged", async () => {
    writeImport()
    const { host } = makeHost()
    expect((await call(host, "write_item")).isError).toBeFalsy()
    expect((await host.uiIndex("viewed", "ledger")).allToolNames).toHaveLength(3)
    expect(reached()).toEqual(["write_item"])
  })

  it("a server the session mounted that no import names or points at: no list, no guard", async () => {
    const asked: string[] = []
    writeImportElsewhere()
    const { host } = makeHost({
      mounted: true,
      guard: async c => {
        asked.push(c.toolName)
        return { allow: false, reason: "no" }
      },
    })
    expect((await call(host, "write_item")).isError).toBeFalsy()
    expect(asked).toEqual([])
    expect(reached()).toEqual(["write_item"])
  })
})

describe("app calls to an import: call guard", () => {
  it("a refusal stops the call before the server is contacted", async () => {
    writeImport()
    const { host } = makeHost({ guard: async () => ({ allow: false, reason: "held; nothing was sent." }) })
    const r = await call(host, "write_item")
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain("held; nothing was sent.")
    expect(requests).toBe(0)
  })

  it("gets the calling session, not the viewed one, and its headers go with the call", async () => {
    writeImport(["write_item"])
    const asked: Array<Parameters<ProxyCallGuard>[0]> = []
    const { host } = makeHost({
      guard: async c => {
        asked.push(c)
        return { allow: true, headers: { "x-agentproto-caller-session": c.context?.callerSessionId ?? "none" } }
      },
    })
    const server = new McpServer({ name: "daemon", version: "0" })
    const sessions = { get: () => ({ id: "viewed", parentSessionId: "caller-1" }) as never }
    registerMcpAppHostTools(server, { service: host, callerSessionId: "caller-1", sessions })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "t", version: "0" })
    await Promise.all([server.connect(a), client.connect(b)])
    await client.callTool({
      name: "mcp_app_tool_call",
      arguments: { sessionId: "viewed", server: "ledger", tool: "write_item", args: { n: 1 }, originToolCallId: "tc-1" },
    })
    await client.close()
    // The guard is also given the identity of the connection this import resolves to: the host reads it, a caller cannot.
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ alias: "ledger", toolName: "write_item", args: { n: 1 }, context: { callerSessionId: "caller-1" } })
    expect(asked[0]?.serverIdentity).toMatch(/^hmac-sha256:[0-9a-f]{16}:[0-9a-f]{64}$/)
    expect(reached()).toEqual(["write_item"])
    expect(received[0]?.headers["x-agentproto-caller-session"]).toBe("caller-1")
  })

  it("a call from a phone may not use a tool that reads a client file", async () => {
    writeImport()
    const asked: Array<Parameters<ProxyCallGuard>[0]["context"]> = []
    const { host } = makeHost({
      guard: async c => {
        asked.push(c.context)
        return { allow: true }
      },
    })
    const phone = { context: { ownerOpening: "owner-opening:1" }, linkedSessionId: "viewed" }
    const r = await call(host, "attach_file", phone)
    expect(asked).toEqual([{ ownerOpening: "owner-opening:1" }])
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain("x-client-resolve")
    expect(reached()).toEqual([])
    expect((await call(host, "attach_file")).isError).toBeFalsy()
  })
})

describe("the decision still holds when the call is sent", () => {
  const otherSnapshot = () => ({ id: "manual:cli:ledger", name: "ledger", source: "workspace", scope: "cli", type: "http", url: `${url}?moved=1` })
  const moveImport = (allowTools: string[]) =>
    writeFileSync(
      join(home, ".agentproto", "imported-mcps.json"),
      JSON.stringify({ version: 1, imports: [{ id: "manual:cli:ledger", alias: "ledger", addedAt: "", snapshot: otherSnapshot(), allowTools }] }),
    )
  /** A guard that says yes, but only after the imports file was rewritten. */
  const yesAfter = (change: () => void): ProxyCallGuard => async () => {
    change()
    return { allow: true }
  }
  const paths = {
    apps: async (guard: ProxyCallGuard) => {
      const r = await call(makeHost({ guard }).host, "write_item")
      return { ok: !r.isError, message: textOf(r) }
    },
    proxy: async (guard: ProxyCallGuard) => {
      const r = await makeHost({ guard }).imports.callTool("ledger", "write_item", {})
      return { ok: r.ok, message: r.ok ? "" : r.error }
    },
  }
  for (const [path, send] of Object.entries(paths)) {
    it(`${path}: a tool taken off the list while the guard waits is not sent`, async () => {
      writeImport(["write_item"])
      const r = await send(yesAfter(() => writeImport(["read_item"])))
      expect(r).toMatchObject({ ok: false })
      expect(r.message).toContain("not in its allowTools")
      expect(reached()).toEqual([])
    })

    it(`${path}: an import removed while the guard waits gets nothing`, async () => {
      writeImport(["write_item"])
      expect((await send(yesAfter(() => writeImport(null)))).ok).toBe(false)
      expect(reached()).toEqual([])
    })

    it(`${path}: an import moved to another server while the guard waits reaches neither`, async () => {
      writeImport(["write_item"])
      const r = await send(yesAfter(() => moveImport(["write_item"])))
      expect(r).toMatchObject({ ok: false })
      expect(r.message).toContain("changed")
      expect(requests).toBe(0)
    })
  }

  it("an import moved between two calls is decided and reached where it is now", async () => {
    writeImport(["read_item"])
    const { host } = makeHost()
    expect((await call(host, "read_item")).isError).toBeFalsy()
    moveImport(["write_item"])
    expect((await call(host, "write_item")).isError).toBeFalsy()
    expect(received.map(r => [r.tool, r.url?.includes("moved")])).toEqual([["read_item", false], ["write_item", true]])
  })

  it("an import moved between resolving and deciding reaches neither", async () => {
    writeImport(["read_item"])
    const { imports } = makeHost()
    const pool = new McpClientPool()
    pools.push(pool)
    const host = new McpAppsHostService({
      pool,
      imports,
      resolve: async (sessionId, alias) => {
        const resolved = await resolveMcpServer({}, sessionId, alias)
        moveImport(["write_item"])
        return resolved
      },
    })
    expect((await call(host, "write_item")).isError).toBe(true)
    expect(requests).toBe(0)
  })

  it("a guard that throws answers with an error result", async () => {
    writeImport()
    const { host } = makeHost({
      guard: async () => {
        throw new Error("rules unreadable")
      },
    })
    const r = await call(host, "write_item")
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain("rules unreadable")
    expect(requests).toBe(0)
  })
})
