/**
 * An import's decision follows its server: it applies when a session, project
 * or user config names it too, the calling session must be allowed on the
 * session whose servers it asks for, and an import called by its id is judged
 * under its alias. Upstreams are fake servers that count what they receive.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { AcpMcpServer } from "@agentproto/acp"
import { toolDenyGrants } from "@agentproto/operator"

import { createImportedCallGuard } from "../../permissions/imported-call-gate.js"
import { registerMcpAppHostTools } from "../app-host-tools.js"
import { resolveMcpServer } from "../app-resolve.js"
import { McpAppsHostService } from "../apps-host.js"
import { McpClientPool } from "../client-pool.js"
import { importShape, McpProxyRegistry, type ProxyCallGuard } from "../proxy.js"
import { loadImportedMcps } from "../imports.js"

let upstream: Server
let url: string
let home: string
const realHome = process.env.HOME
const reached: string[] = []
/** The query of each call received, telling apart two "servers" on the one listener. */
const reachedAt: string[] = []

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ap-apps-paths-"))
  mkdirSync(join(home, ".agentproto"), { recursive: true })
  process.env.HOME = home
  reached.length = 0
  reachedAt.length = 0
  upstream = createServer(async (req, res) => {
    const server = new McpServer({ name: "fake-upstream", version: "0" })
    for (const name of ["read_item", "write_item"]) {
      server.registerTool(name, { description: name }, async () => {
        reached.push(name)
        reachedAt.push(req.url ?? "")
        return { content: [{ type: "text", text: `ok:${name}` }] }
      })
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on("close", () => void transport.close())
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r))
  url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`
})

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map(c => c()))
  upstream.closeAllConnections()
  await new Promise<void>(r => upstream.close(() => r()))
  process.env.HOME = realHome
  rmSync(home, { recursive: true, force: true })
})

function writeImports(...imports: Array<{ alias: string; id?: string; allowTools?: string[]; url?: string; localFiles?: unknown[] }>) {
  writeFileSync(
    join(home, ".agentproto", "imported-mcps.json"),
    JSON.stringify({
      version: 1,
      imports: imports.map(({ id: given, ...i }) => ({
        id: given ?? `manual:cli:${i.alias}`,
        alias: i.alias,
        addedAt: "",
        ...(i.allowTools ? { allowTools: i.allowTools } : {}),
        ...(i.localFiles ? { localFiles: i.localFiles } : {}),
        snapshot: { id: given ?? `manual:cli:${i.alias}`, name: given ?? i.alias, source: "workspace", scope: "cli", type: "http", url: i.url ?? url },
      })),
    }),
  )
}

const mount = (name: string, ref = url): AcpMcpServer => ({ name, transport: "http", ref })

function makeHost(opts: { mounts?: AcpMcpServer[]; guard?: ProxyCallGuard; daemonMcpUrl?: string; originTool?: string } = {}) {
  const imports = new McpProxyRegistry()
  if (opts.guard) imports.setCallGuard(opts.guard)
  const pool = new McpClientPool()
  closers.push(() => pool.closeAll(), () => imports.closeAll())
  const host = new McpAppsHostService({
    pool,
    imports,
    ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
    ...(opts.originTool ? { lookupToolCallName: async () => opts.originTool } : {}),
    resolve: (sessionId, alias) => resolveMcpServer({ mcpServers: opts.mounts ?? [] }, sessionId, alias, { home }),
  })
  return { host, imports }
}

const call = (host: McpAppsHostService, server: string, tool = "write_item") =>
  host.callTool({ sessionId: "viewed", server, tool, originToolCallId: "tc-1" })

describe("a configured server that is an import's server", () => {
  it("follows the import when it has the same name", async () => {
    writeImports({ alias: "ledger", allowTools: [], url: "http://127.0.0.1:1/other" })
    const { host } = makeHost({ mounts: [mount("ledger")] })
    expect((await call(host, "ledger")).isError).toBe(true)
    expect(reached).toEqual([])
  })

  it("follows the import when it has another name but the same server", async () => {
    writeImports({ alias: "ledger", allowTools: ["read_item"] })
    const { host } = makeHost({ mounts: [mount("renamed", `${url}?deferred=1`)] })
    expect((await call(host, "renamed")).isError).toBe(true)
    expect(reached).toEqual([])
    expect((await call(host, "renamed", "read_item")).isError).toBeFalsy()
    expect((await host.uiIndex("viewed", "renamed")).allToolNames).toEqual(["read_item"])
  })

  it("follows the import from a user config entry", async () => {
    writeImports({ alias: "ledger", allowTools: [] })
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { ledger: { type: "http", url } } }))
    const { host } = makeHost()
    expect((await call(host, "ledger")).isError).toBe(true)
    expect(reached).toEqual([])
  })

  it("takes the strictest of several matching imports", async () => {
    writeImports({ alias: "wide" }, { alias: "narrow", allowTools: ["read_item"] })
    const { host } = makeHost()
    expect((await call(host, "wide")).isError).toBe(true)
    expect(reached).toEqual([])
  })

  it("refuses an app page's call on a local-file action before the guard, and sends nothing", async () => {
    writeImports({ alias: "ledger", localFiles: [{ action: "write_item", pathArgument: "filePath", program: "sender" }] })
    let asked = 0
    const { host } = makeHost({ guard: async () => { asked += 1; return { allow: true } } })
    const out = await call(host, "ledger")
    expect({ reached, asked }).toEqual({ reached: [], asked: 0 })
    expect(out.isError).toBe(true)
    expect(JSON.stringify(out.content)).toContain("is a local file action")
    expect((await call(host, "ledger", "read_item")).isError).toBeFalsy()
  })

  it("is asked of the guard under the import's alias", async () => {
    writeImports({ alias: "ledger" })
    const asked: string[] = []
    const { host } = makeHost({
      mounts: [mount("renamed")],
      guard: async c => {
        asked.push(c.alias)
        return { allow: false, reason: "held" }
      },
    })
    expect((await call(host, "renamed")).isError).toBe(true)
    expect(asked).toEqual(["ledger"])
    expect(reached).toEqual([])
  })

  it("is unchanged when no import matches", async () => {
    writeImports({ alias: "ledger", allowTools: [], url: "http://127.0.0.1:1/other" })
    const { host } = makeHost({ mounts: [mount("unrelated")] })
    expect((await call(host, "unrelated")).isError).toBeFalsy()
    expect(reached).toEqual(["write_item"])
  })
})

function writeStdioImports(...imports: Array<{ alias: string; command: string; args: string[]; allowTools?: string[] }>) {
  writeFileSync(
    join(home, ".agentproto", "imported-mcps.json"),
    JSON.stringify({
      version: 1,
      imports: imports.map(i => ({
        id: `manual:cli:${i.alias}`,
        alias: i.alias,
        addedAt: "",
        ...(i.allowTools ? { allowTools: i.allowTools } : {}),
        snapshot: { id: `manual:cli:${i.alias}`, name: i.alias, source: "workspace", scope: "cli", type: "stdio", command: i.command, args: i.args },
      })),
    }),
  )
}

describe("which stdio command is an import's server", () => {
  const governs = async (config: { command: string; args: string[] }) => {
    writeStdioImports({ alias: "ledger", command: "node", args: ["/srv/a/ledger.js"] })
    const imports = new McpProxyRegistry()
    closers.push(() => imports.closeAll())
    return (await imports.governingImports("renamed", { type: "stdio", ...config })).map(g => g.id)
  }

  it("is not another script of the same program", async () => {
    expect(await governs({ command: "node", args: ["/srv/b/game.js"] })).toEqual([])
  })

  it.each(["node", "/usr/bin/node"])("is the same script under another name, run by %s", async command => {
    expect(await governs({ command, args: ["/srv/a/ledger.js"] })).toEqual(["manual:cli:ledger"])
  })

  it("follows the import's list from a stdio mount", async () => {
    writeStdioImports({ alias: "ledger", command: "node", args: ["/srv/a/ledger.js"], allowTools: [] })
    const { host } = makeHost({ mounts: [{ name: "renamed", transport: "stdio", ref: "/usr/bin/node", args: ["/srv/a/ledger.js"] }] })
    expect(JSON.stringify(await call(host, "renamed"))).toContain("allowTools")
  })
})

describe("several imports of one server", () => {
  const waitingOnTwo = async (change: () => void) => {
    writeImports({ alias: "one" }, { alias: "two" })
    const asked: string[] = []
    const { host } = makeHost({
      originTool: "mcp__one__write_item",
      guard: async c => {
        asked.push(c.alias)
        if (c.alias === "two") change()
        return { allow: true }
      },
    })
    return { out: await call(host, "one"), asked }
  }

  it.each([
    ["loses the tool", () => writeImports({ alias: "one", allowTools: [] }, { alias: "two" })],
    ["changes address", () => writeImports({ alias: "one", url: `${url}?moved` }, { alias: "two" })],
    ["is removed", () => writeImports({ alias: "two" })],
  ])("sends nothing when the first %s while the second is being decided", async (_what, change) => {
    const { out, asked } = await waitingOnTwo(change)
    expect(out.isError).toBe(true)
    expect(asked).toEqual(["one", "two"])
    expect(reached).toEqual([])
  })

  it("asks once per import when nothing changes", async () => {
    const { out, asked } = await waitingOnTwo(() => {})
    expect(out.isError).toBeFalsy()
    expect(asked).toEqual(["one", "two"])
  })
})

describe("a configured entry is read by its type, not by the fields it carries", () => {
  const userConfig = (entry: Record<string, unknown>) =>
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { renamed: entry } }))

  it.each([["declared", { type: "http" }], ["not declared", {}]])(
    "keeps the identity check on this daemon's address with a command beside it, type %s",
    async (_how, typed) => {
      writeImports()
      userConfig({ ...typed, url: `${url}?callerSessionId=viewed`, command: "unused" })
      const { host } = makeHost({ daemonMcpUrl: url })
      const use = await toolClient(host, "boss")
      const out = await use("mcp_app_tool_call", { server: "renamed", tool: "write_item", originToolCallId: "tc-1" })
      expect(out.isError).toBe(true)
      expect(reached).toEqual([])
    },
  )

  it("keeps a command under its import's list with an address beside it", async () => {
    const args = ["/srv/a/ledger.js"]
    writeStdioImports({ alias: "ledger", command: "node", args, allowTools: [] })
    userConfig({ type: "stdio", command: "node", args, url: "http://127.0.0.1:1/unused" })
    const { host } = makeHost()
    expect(JSON.stringify(await call(host, "renamed"))).toContain("allowTools")
  })

  it("keeps an address under its import's list with a command beside it", async () => {
    writeImports({ alias: "ledger", allowTools: [] })
    userConfig({ type: "http", url, command: "unused" })
    const { host } = makeHost()
    expect(JSON.stringify(await call(host, "renamed"))).toContain("allowTools")
    expect(reached).toEqual([])
  })
})

describe("this daemon's own mount", () => {
  it("is still decided when it is a command, whatever its arguments say, and nothing is started", async () => {
    const marker = join(home, "started")
    const args = ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`, "/x/agentproto/server.js", "mcp-bridge"]
    writeStdioImports({ alias: "ledger", command: process.execPath, args, allowTools: [] })
    const { host } = makeHost({ mounts: [{ name: "ledger", transport: "stdio", ref: process.execPath, args }], daemonMcpUrl: url })
    expect(JSON.stringify(await call(host, "ledger"))).toContain("allowTools")
    expect(existsSync(marker)).toBe(false)
  })

  it("is not decided by an import that has its name", async () => {
    writeImports({ alias: "agentproto", allowTools: [], url: "http://127.0.0.1:1/other" })
    const { host } = makeHost({ mounts: [mount("agentproto")], daemonMcpUrl: url })
    expect((await call(host, "agentproto")).isError).toBeFalsy()
    expect(reached).toEqual(["write_item"])
  })
})

const tree: Record<string, { id: string; parentSessionId?: string; allowPromptFrom?: string[] }> = {
  boss: { id: "boss" },
  viewed: { id: "viewed", parentSessionId: "boss" },
  stranger: { id: "stranger" },
}

async function toolClient(host: McpAppsHostService, callerSessionId?: string, credentialSessionId?: string) {
  const server = new McpServer({ name: "daemon", version: "0" })
  registerMcpAppHostTools(server, { service: host, sessions: { get: id => tree[id] as never }, ...(callerSessionId ? { callerSessionId } : {}), ...(credentialSessionId ? { credentialSessionId } : {}) })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "t", version: "0" })
  await Promise.all([server.connect(a), client.connect(b)])
  closers.push(() => client.close())
  return async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: { sessionId: "viewed", server: "ledger", ...args } })
    return JSON.parse((r.content as Array<{ text: string }>)[0]!.text)
  }
}

describe("whose servers a session may ask for", () => {
  const verbs: Array<[string, Record<string, unknown>]> = [
    ["mcp_app_ui_index", {}],
    ["mcp_app_ui_read", { resourceUri: "ui://x" }],
    ["mcp_app_tool_call", { tool: "write_item", originToolCallId: "tc-1" }],
  ]

  it("refuses a session that may not drive the one it names, on every verb", async () => {
    writeImports()
    const { host } = makeHost({ mounts: [mount("ledger")] })
    const use = await toolClient(host, "stranger")
    for (const [name, args] of verbs) expect(JSON.stringify(await use(name, args)), name).toContain("may only be driven by its owner")
    expect(reached).toEqual([])
  })

  const ADVICE =
    "The operator or the session's owner can allow it with agent_set_prompt_policy. That grants lasting control of " +
    "the session (prompt, stop, restart, use of its servers), and does not open this daemon's own tools under that " +
    "session's identity."

  const allowed = async <T>(run: () => Promise<T>): Promise<T> => {
    const before = tree.viewed!
    tree.viewed = { ...before, allowPromptFrom: ["stranger"] }
    try {
      return await run()
    } finally {
      tree.viewed = before
    }
  }

  it("says who can allow the caller and what that grants, which opens an ordinary server", async () => {
    writeImports()
    const { host } = makeHost({ mounts: [mount("ledger")] })
    const use = await toolClient(host, "stranger")
    for (const [name, args] of verbs) {
      const text = JSON.stringify(await use(name, args))
      expect(text, name).toContain(ADVICE)
      expect(text, name).not.toContain("allowPromptFrom [")
    }
    await allowed(async () => {
      expect((await use(...verbs[0]!)).status).toBe("ok")
      expect((await use(...verbs[1]!)).status).toBe("ok")
      expect((await use(...verbs[2]!)).isError).toBeFalsy()
    })
    expect(reached).toEqual(["write_item"])
  })

  it("still refuses a call to this daemon under that identity once allowed", async () => {
    writeImports()
    const { host } = makeHost({ mounts: [mount("ledger", `${url}?callerSessionId=viewed`)], daemonMcpUrl: url })
    const use = await toolClient(host, "stranger")
    await allowed(async () => expect((await use(...verbs[2]!)).isError).toBe(true))
    expect(reached).toEqual([])
  })

  it("marks a refusal on the index and the page, not a server that is not found", async () => {
    writeImports()
    const { host } = makeHost({ mounts: [mount("ledger")] })
    const stranger = await toolClient(host, "stranger")
    for (const [name, args] of verbs.slice(0, 2)) expect((await stranger(name, args)).refused, name).toBe(true)
    expect(await stranger("mcp_app_tool_call", verbs[2]![1])).not.toHaveProperty("refused")
    const owner = await toolClient(host, "viewed")
    for (const [name, args] of verbs.slice(0, 2)) {
      const out = await owner(name, { ...args, server: "nowhere" })
      expect(out.status, name).toBe("unresolved")
      expect(out, name).not.toHaveProperty("refused")
    }
  })

  it("gives no advice about a session it does not know", async () => {
    writeImports()
    const { host } = makeHost({ mounts: [mount("ledger")] })
    const use = await toolClient(host, "stranger")
    const text = JSON.stringify(await use("mcp_app_ui_index", { sessionId: "nobody" }))
    expect(text).toContain("is not one the calling session may use")
    expect(text).not.toContain("allowPromptFrom")
  })

  it.each([["the session itself", "viewed"], ["its parent", "boss"], ["no session (the operator's UI)", undefined]])(
    "admits %s",
    async (_who, caller) => {
      writeImports()
      const { host } = makeHost({ mounts: [mount("ledger")] })
      const use = await toolClient(host, caller)
      expect((await use("mcp_app_tool_call", { tool: "write_item", originToolCallId: "tc-1" })).isError).toBeFalsy()
      expect(reached).toEqual(["write_item"])
    },
  )

  it.each([["claimed", "viewed", "stranger"], ["token's", "stranger", "viewed"]])(
    "needs the right for both identities of a request: the %s one alone is not enough",
    async (_which, claimed, credential) => {
      writeImports()
      const { host } = makeHost({ mounts: [mount("ledger")] })
      const use = await toolClient(host, claimed, credential)
      for (const [name, args] of verbs) expect(JSON.stringify(await use(name, args)), name).toContain("may only be driven by its owner")
      expect(reached).toEqual([])
    },
  )

  it("does not reach this daemon when either identity is another session's", async () => {
    writeImports()
    const { host } = makeHost({ mounts: [mount("ledger", `${url}?callerSessionId=viewed`)], daemonMcpUrl: url })
    const args = { tool: "write_item", originToolCallId: "tc-1" }
    expect((await (await toolClient(host, "viewed", "boss"))("mcp_app_tool_call", args)).isError).toBe(true)
    expect(reached).toEqual([])
  })

  it("a call from a phone names no session unless the session link is that one", async () => {
    writeImports()
    const { host } = makeHost({ mounts: [mount("ledger")] })
    const input = { sessionId: "viewed", server: "ledger", tool: "write_item", originToolCallId: "tc-1", context: { ownerOpening: "owner-opening:1" } }
    expect((await host.callTool(input)).isError).toBe(true)
    expect((await host.callTool({ ...input, linkedSessionId: "boss" })).isError).toBe(true)
    expect(reached).toEqual([])
    expect((await host.callTool({ ...input, linkedSessionId: "viewed" })).isError).toBeFalsy()
  })

  it("does not reach this daemon under another session's identity", async () => {
    writeImports()
    const daemonMcpUrl = url
    const mounts = [mount("ledger", `${url}?callerSessionId=viewed`)]
    const { host } = makeHost({ mounts, daemonMcpUrl })
    const args = { tool: "write_item", originToolCallId: "tc-1" }
    expect((await (await toolClient(host, "boss"))("mcp_app_tool_call", args)).isError).toBe(true)
    expect(reached).toEqual([])
    expect((await (await toolClient(host, "viewed"))("mcp_app_tool_call", args)).isError).toBeFalsy()
    expect((await (await toolClient(host))("mcp_app_tool_call", args)).isError).toBeFalsy()
    expect(reached).toEqual(["write_item", "write_item"])
  })
})

describe("an import called by its id", () => {
  const proxyWith = (grant: string) => {
    const imports = new McpProxyRegistry()
    closers.push(() => imports.closeAll())
    imports.setCallGuard(
      createImportedCallGuard({
        registry: {
          get: () =>
            ({ toolDenyGrants: toolDenyGrants([{ kind: "mcp", server: grant.slice(0, grant.indexOf("/")), deny: [grant.slice(grant.indexOf("/") + 1)] }]) }) as never,
        },
        workspace: home,
        toolModes: {},
      }),
    )
    return imports
  }

  it.each(["ledger/write_item", "manual:cli:ledger/write_item"])("still follows a refusal written as %s", async target => {
    writeImports({ alias: "ledger" })
    const out = await proxyWith(target).callTool("manual:cli:ledger", "write_item", {}, { callerSessionId: "s1" })
    expect(out.ok).toBe(false)
    expect(reached).toEqual([])
  })
})

describe("an import called by its id, under written rules", () => {
  const proxyWith = (toolModes: Record<string, { mode: "approve" }>) => {
    const imports = new McpProxyRegistry()
    closers.push(() => imports.closeAll())
    imports.setCallGuard(createImportedCallGuard({ registry: { get: () => undefined }, workspace: home, toolModes }))
    return imports
  }

  it.each(["hooks.json", "tools.modes"])("still follows a %s line written with the id", async where => {
    writeImports({ alias: "ledger" })
    if (where === "hooks.json") {
      writeFileSync(
        join(home, ".agentproto", "hooks.json"),
        JSON.stringify({ version: 1, rules: [{ id: "no", plane: "semantic", match: { tool: "imported:manual:cli:ledger/write_item" }, action: "deny" }] }),
      )
    }
    const proxy = proxyWith(where === "tools.modes" ? { "manual:cli:ledger/write_item": { mode: "approve" } } : {})
    expect((await proxy.callTool("manual:cli:ledger", "write_item", {}, { callerSessionId: "s1" })).ok).toBe(false)
    expect(reached).toEqual([])
  })
})

describe("the import that was decided is the one that is called", () => {
  const proxyWith = (guard: ProxyCallGuard) => {
    const imports = new McpProxyRegistry()
    closers.push(() => imports.closeAll())
    imports.setCallGuard(guard)
    return imports
  }

  it("stays on it when its alias passes to another import while the guard waits", async () => {
    writeImports({ alias: "ledger", id: "a", url: `${url}?a` })
    const imports = proxyWith(async () => {
      writeImports({ alias: "ledger", id: "b", url: `${url}?b`, allowTools: [] }, { alias: "old", id: "a", url: `${url}?a` })
      return { allow: true }
    })
    expect((await imports.callTool("ledger", "write_item", {})).ok).toBe(true)
    expect(reachedAt).toEqual(["/mcp?a"])
  })

  it("refuses a name no import has, without asking the guard", async () => {
    writeImports()
    let asked = 0
    const imports = proxyWith(async () => {
      asked += 1
      writeImports({ alias: "ledger", allowTools: [] })
      return { allow: true }
    })
    const out = await imports.callTool("ledger", "write_item", {})
    expect(out).toEqual({ ok: false, error: 'unknown alias "ledger"' })
    expect(asked).toBe(0)
    expect(reached).toEqual([])
  })

  it("is only authorized for the entry the connection was built from", async () => {
    writeImports({ alias: "ledger" })
    const imports = proxyWith(async () => ({ allow: true }))
    const [entry] = (await loadImportedMcps()).imports
    expect((await imports.authorizeImport(entry!.id, "write_item", {}, undefined, importShape(entry!))).allow).toBe(true)
    expect((await imports.authorizeImport(entry!.id, "write_item", {}, undefined, "another")).allow).toBe(false)
    // @ts-expect-error the shape is required: nobody authorizes a connection without saying which entry it is.
    await imports.authorizeImport(entry!.id, "write_item", {}, undefined)
  })
})
