/**
 * An empty tool list is an empty allowlist: `?allowTools=` present but empty admits nothing (absent changes nothing), the
 * authoring tools and `self_inspect` obey `allowTools` and `denyTools` like every other tool, and an agent that declares no
 * tool starts with no daemon gateway at all and still completes.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp as mkdtempP, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { compileWorkflow, runWorkflow } from "@agentproto/workflow-runtime"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { GatewayHandle } from "../index.js"
import { cdContractLine } from "../agents-md.js"
import { loadAgentManifestDefaults } from "../spawn/agent-manifest.js"
import { spawnAgentSession, buildDaemonSelfMountEntry, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { narrowImportMountRef } from "../spawn/session-spawn/mcp-mounts.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { SessionsRegistryAgentHost, agentStepMcpServers } from "../sessions/registry-agent-host.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { withToolExclusion, withToolSubset } from "../tools/tool-subset.js"
import { effectiveToolLists } from "../tools/session-restrictions/restrictions.js"
import { sessionRestrictionsFor } from "../tools/session-restrictions/record.js"

// A real gateway answers each call over HTTP; the default 5 s is too short on a loaded runner.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

let home = ""
let gateway: GatewayHandle
beforeAll(async () => {
  home = await mkdtempP(join(tmpdir(), "empty-tools-list-"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
})
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})
beforeEach(async () => {
  const workspace = await mkdtempP(join(home, "ws-"))
  const { createGateway } = await import("../index.js")
  gateway = await createGateway({
    workspace,
    specs: [],
    port: await freePort(),
    boot: false,
    persist: false,
    persistPath: join(home, "sessions.json"),
    resolveAgentAdapter: async () => null,
  })
})
afterEach(async () => {
  await gateway.stop()
})

const listed = async (query: string): Promise<string[]> => {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${query}`)))
  try {
    return (await client.listTools()).tools.map(t => t.name).sort()
  } finally {
    await client.close()
  }
}
const AUTHORING = ["create_agent", "create_tool", "created_tool_call", "delete_tool", "self_inspect"]

describe("the tools a /mcp mount lists", () => {
  it("no list at all: unchanged, authoring tools included", async () => {
    const all = await listed("")
    for (const name of [...AUTHORING, "daemon_health"]) expect(all).toContain(name)
  })

  it("`?allowTools=` present but empty lists no tool, and the mount still answers", async () => {
    expect(await listed("?allowTools=")).toEqual([])
    expect(await listed("?allowTools=,")).toEqual([])
  })

  it("an allowlist that names nothing the gateway has lists no tool", async () => {
    expect(await listed("?allowTools=no_such_tool,another_one")).toEqual([])
  })

  it("authoring tools not on the list are not offered; listed ones are kept", async () => {
    expect(await listed("?allowTools=daemon_health")).toEqual(["daemon_health"])
    expect(await listed("?allowTools=daemon_health,create_tool,self_inspect")).toEqual(["create_tool", "daemon_health", "self_inspect"])
  })

  it("denied authoring tools are not offered, the others stay", async () => {
    const out = await listed("?denyTools=create_tool,created_tool_call,delete_tool,self_inspect")
    for (const name of ["create_tool", "created_tool_call", "delete_tool", "self_inspect"]) expect(out).not.toContain(name)
    for (const name of ["create_agent", "daemon_health"]) expect(out).toContain(name)
  })
})

describe("deferred loading follows the allow and deny lists", () => {
  const session = async <T>(query: string, use: (c: Client) => Promise<T>): Promise<T> => {
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${query}`)))
    try {
      return await use(client)
    } finally {
      await client.close()
    }
  }
  const names = (query: string) => session(query, async c => (await c.listTools()).tools.map(t => t.name).sort())
  const text = (r: unknown): string => JSON.stringify(r)
  /** The tool names `tool_search` returns; none when the call is refused or answers something else. */
  const searched = async (c: Client, query: string): Promise<string[]> => {
    try {
      const r = (await c.callTool({ name: "tool_search", arguments: { query } })) as { isError?: boolean; content?: { text?: string }[] }
      if (r.isError === true) return []
      return (JSON.parse(r.content?.[0]?.text ?? "{}") as { tools?: { name: string }[] }).tools?.map(t => t.name) ?? []
    } catch {
      return []
    }
  }

  it("no list: the discovery tools are offered, as before", async () => {
    const out = await names("?deferred=1")
    expect(out).toContain("tool_search")
    expect(out).toContain("tool_call")
  })

  it("`?allowTools=` present but empty lists no tool, `tool_search` and `tool_call` included, and nothing is reachable", async () => {
    expect(await names("?deferred=1&allowTools=")).toEqual([])
    await session("?deferred=1&allowTools=", async c => {
      expect((await c.callTool({ name: "tool_call", arguments: { name: "role_list", arguments: {} } })).isError).toBe(true)
      expect((await c.callTool({ name: "tool_search", arguments: { query: "role" } })).isError).toBe(true)
    })
  })

  it("a list naming one hidden tool keeps `tool_search` and `tool_call`, and they reach that tool only", async () => {
    expect(await names("?deferred=1&allowTools=role_list")).toEqual(["tool_call", "tool_search"])
    await session("?deferred=1&allowTools=role_list", async c => {
      expect(await searched(c, "select:role_list,workflow_list")).toEqual(["role_list"])
      expect((await c.callTool({ name: "tool_call", arguments: { name: "role_list", arguments: {} } })).isError).not.toBe(true)
      const other = await c.callTool({ name: "tool_call", arguments: { name: "workflow_list", arguments: {} } })
      expect(other.isError).toBe(true)
      expect(text(other)).not.toContain('"workflows"')
      expect((await c.callTool({ name: "workflow_list", arguments: {} })).isError).toBe(true)
    })
  })

  it("a wildcard entry is a prefix here as on the eager gateway: the matching hidden tools are found and reachable, the others are not", async () => {
    expect(await names("?deferred=1&allowTools=role_*")).toEqual(["tool_call", "tool_search"])
    await session("?deferred=1&allowTools=role_*", async c => {
      expect(await searched(c, "select:role_list,workflow_list")).toEqual(["role_list"])
      expect((await c.callTool({ name: "tool_call", arguments: { name: "role_list", arguments: {} } })).isError).not.toBe(true)
      expect((await c.callTool({ name: "tool_call", arguments: { name: "workflow_list", arguments: {} } })).isError).toBe(true)
    })
  })

  it("naming `tool_search` or `tool_call` in the list offers it, and only it", async () => {
    expect(await names("?deferred=1&allowTools=tool_search")).toEqual(["tool_search"])
    expect(await names("?deferred=1&allowTools=tool_call")).toEqual(["tool_call"])
  })

  it("a prefix with an exact refusal on one of its tools: the refused tool is neither found nor reachable, its siblings stay", async () => {
    const query = "?deferred=1&allowTools=workflow_*&denyTools=workflow_list"
    await session(query, async c => {
      expect(await searched(c, "select:workflow_list,workflow_status")).toEqual(["workflow_status"])
      const refused = await c.callTool({ name: "tool_call", arguments: { name: "workflow_list", arguments: {} } })
      expect(refused.isError).toBe(true)
      expect(text(await c.callTool({ name: "tool_call", arguments: { name: "workflow_status", arguments: {} } }))).not.toContain("not found")
    })
  })

  it("`tool_call` alone in the list is offered and opens no other tool; `tool_search` alone finds nothing else", async () => {
    await session("?deferred=1&allowTools=tool_call", async c => {
      expect((await c.callTool({ name: "tool_call", arguments: { name: "role_list", arguments: {} } })).isError).toBe(true)
    })
    await session("?deferred=1&allowTools=tool_search", async c => {
      expect(await searched(c, "select:role_list")).toEqual([])
    })
  })

  it("the same lists reach the same tools in deferred mode as on the direct mount, and what is listed can be called", async () => {
    const probes = ["role_list", "daemon_health", "workflow_list", "session_list"]
    const lists = [
      "allowTools=",
      "allowTools=role_list",
      "allowTools=role_*",
      "allowTools=role_*&denyTools=role_list",
      "allowTools=workflow_list,daemon_health",
      "allowTools=tool_search",
      "allowTools=tool_call",
      "denyTools=role_list",
      "denyTools=tool_call,tool_search",
    ]
    const ok = async (c: Client, name: string, arguments_: Record<string, unknown>): Promise<boolean> => {
      try {
        return (await c.callTool({ name, arguments: arguments_ })).isError !== true
      } catch {
        return false
      }
    }
    for (const list of lists) {
      const direct = await session(`?${list}`, async c => (await Promise.all(probes.map(async t => ((await ok(c, t, {})) ? t : "")))).filter(Boolean))
      // One connection serves the deferred side: the listing, what `tool_search` finds, and what is reached.
      const { shown, found, reached } = await session(`?deferred=1&${list}`, async c => {
        const listing = (await c.listTools()).tools.map(t => t.name).sort()
        const search = listing.includes("tool_search") ? await searched(c, `select:${probes.join(",")}`) : []
        const got = (await Promise.all(probes.map(async t => ((await ok(c, t, {})) || (await ok(c, "tool_call", { name: t, arguments: {} })) ? t : "")))).filter(Boolean)
        return { shown: listing, found: search, reached: got }
      })
      const deferred = reached
      expect({ list, reached: deferred.sort() }).toEqual({ list, reached: direct.sort() })
      if (list === "allowTools=role_list") expect(direct).toEqual(["role_list"])
      if (list === "allowTools=") expect(direct).toEqual([])
      // What the deferred listing shows is callable: a probe it lists is reached, and `tool_call` is listed only when it works.
      // A hidden tool the list reaches is found by `tool_search` whenever `tool_search` is offered, and no other one is.
      if (shown.includes("tool_search")) {
        for (const t of probes.filter(p => !shown.includes(p))) expect({ list, hidden: t, found: found.includes(t) }).toEqual({ list, hidden: t, found: deferred.includes(t) })
      }
      for (const t of probes.filter(p => shown.includes(p))) expect({ list, shown: t, reached: deferred.includes(t) }).toEqual({ list, shown: t, reached: true })
    }
  })

  it("a list naming only an always-on tool offers neither discovery tool", async () => {
    expect(await names("?deferred=1&allowTools=daemon_health")).toEqual(["daemon_health"])
  })

  it("a denied tool is neither found nor reachable; a denied discovery tool is not offered or served", async () => {
    await session("?deferred=1&denyTools=role_list", async c => {
      expect(await searched(c, "select:role_list")).toEqual([])
      expect((await c.callTool({ name: "tool_call", arguments: { name: "role_list", arguments: {} } })).isError).toBe(true)
    })
    const out = await names("?deferred=1&denyTools=tool_call,tool_search")
    expect(out).not.toContain("tool_call")
    expect(out).not.toContain("tool_search")
    expect(out).toContain("daemon_health")
    await session("?deferred=1&denyTools=tool_call", async c => {
      expect((await c.callTool({ name: "tool_call", arguments: { name: "role_list", arguments: {} } })).isError).toBe(true)
    })
  })
})

function fakeSession(reply = "done"): AgentSessionLike {
  return {
    sessionId: "acp_test",
    async *send(): AsyncIterable<AgentStreamEvent> {
      yield { type: "text", text: reply } as unknown as AgentStreamEvent
    },
    async cancel() {},
    async close() {},
  }
}

describe("a spawn with an empty allowlist", () => {
  const spawn = async (input: Record<string, unknown>) => {
    const dir = mkdtempSync(join(tmpdir(), "agp-empty-allow-"))
    try {
      const registry = createSessionsRegistry({ persist: false })
      const startSession = vi.fn(async () => fakeSession())
      const deps: SpawnAgentSessionDeps = {
        registry,
        resolveAgentAdapter: async () => ({ startSession: startSession as never, commandPreview: "mock-adapter" }),
        resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
        resolveWorkspaceRules: async () => ({}),
        loadDefaultsConfig: async () => ({}),
        daemonMcpUrl: "http://127.0.0.1:18790/mcp",
      }
      const res = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, ...input })
      if (!res.ok) throw new Error(res.message)
      const started = (startSession.mock.calls as unknown as unknown[][])[0]?.[0] as { mcpServers?: { name: string }[] } | undefined
      return { recorded: registry.get(res.descriptor.id)?.toolRestrictions, mounts: started?.mcpServers ?? [], warnings: res.warnings ?? [] }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it("starts normally with no daemon gateway mounted, and records the empty list", async () => {
    const out = await spawn({ allowTools: [] })
    expect(out.mounts.filter(m => m.name === "agentproto")).toEqual([])
    expect(out.recorded?.allowTools).toEqual([])
  })

  it("an absent list is unchanged: the default gateway is mounted and nothing is recorded", async () => {
    const out = await spawn({})
    expect(out.mounts.some(m => m.name === "agentproto")).toBe(true)
    expect(out.recorded?.allowTools).toBeUndefined()
  })

  it("a restart or fresh continuation that carries the empty list keeps it", async () => {
    const out = await spawn({ carriedAllowTools: [] })
    expect(out.recorded?.allowTools).toEqual([])
  })

  it("the mount entry an empty list would write admits nothing and does not drop the parameter", () => {
    const entry = buildDaemonSelfMountEntry("http://127.0.0.1:18790/mcp", { delegationDenied: false, callerSessionId: "sess_a", allowTools: [] }) as { ref: string }
    expect(new URL(entry.ref).searchParams.get("allowTools")).toBe("")
  })
})

describe("an empty list survives every place it is rewritten or read back", () => {
  it("the recorded restrictions keep an empty allowlist and read it as nothing admitted", () => {
    const record = sessionRestrictionsFor({ delegationDenied: false, allowTools: [] })
    expect(record).toEqual({ allowTools: [] })
    expect(effectiveToolLists({}, record).allowTools).toEqual(new Set())
    expect(effectiveToolLists({ allowTools: new Set(["a"]) }, record).allowTools).toEqual(new Set())
  })

  it("an imported-server mount that already admits nothing is never rewritten to admit everything", () => {
    expect(narrowImportMountRef("http://127.0.0.1:1/mcp/imported/x?allowTools=", {})).toBe("http://127.0.0.1:1/mcp/imported/x?allowTools=")
    expect(narrowImportMountRef("http://127.0.0.1:1/mcp/imported/x?allowTools=", { allowTools: ["a"] })).toBeNull()
  })
})

describe("a workflow agent step that declares no tool", () => {
  it("mounts no gateway, records the empty list and still completes", async () => {
    expect(agentStepMcpServers({ adapter: "claude-code", daemonMcpUrl: "http://127.0.0.1:1/mcp", sessionId: "s", agentTools: [] })).toBeUndefined()
    expect(agentStepMcpServers({ adapter: "claude-code", daemonMcpUrl: "http://127.0.0.1:1/mcp", sessionId: "s", agentTools: ["a"] })?.[0]?.ref).toContain("allowTools=a")

    const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
    const startSession = vi.fn(async () => fakeSession())
    const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({ startSession, commandPreview: "fake" }))
    const host = new SessionsRegistryAgentHost(registry, createSessionEventBus(), resolveAgentAdapter, { daemonMcpUrl: "http://127.0.0.1:1/mcp" })
    const spawned = vi.spyOn(registry, "spawnAgent")
    host.sendPromptAndWait = vi.fn(async () => {})
    const workflow = {
      id: "wf",
      name: "wf",
      steps: [{ id: "answer", kind: "agent", agent: { ref: "@app/plain" }, prompt: "say it" }],
    } as unknown as WorkflowHandle
    const compiled = compileWorkflow(workflow, { tools: {}, candidates: [], agentRefs: { "@app/plain": { adapter: "claude-code", tools: [] } } })
    await runWorkflow({ workflow: compiled, agents: host, input: {} })
    const recorded = spawned.mock.results[0]!.value as { toolRestrictions?: { allowTools?: string[] } }
    expect(recorded.toolRestrictions?.allowTools).toEqual([])
    expect((startSession.mock.calls[0] as unknown as [{ mcpServers?: unknown }])[0].mcpServers).toBeUndefined()
    registry.shutdown()
  })
})

describe("an AGENT.md manifest read at launch", () => {
  const manifest = async (tools: string): Promise<Awaited<ReturnType<typeof loadAgentManifestDefaults>>> => {
    const dir = mkdtempSync(join(tmpdir(), "agp-manifest-tools-"))
    try {
      const path = join(dir, "AGENT.md")
      writeFileSync(path, `---\nschema: agent/v1\nid: plain-agent\ndescription: Answers questions.\nmodel: claude-sonnet-5\n${tools}---\nAnswer.\n`)
      return await loadAgentManifestDefaults(path, { adapter: "claude-code" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it("`tools: []` carries an empty allowlist and says so in the launch warnings", async () => {
    const out = await manifest("tools: []\n")
    expect(out.ok && out.defaults.tools).toEqual([])
    expect(out.ok && out.defaults.warnings.join("\n")).toMatch(/admits no daemon tool.*the session gets none/)
  })

  it("no `tools` key carries no list and no such warning", async () => {
    const out = await manifest("")
    expect(out.ok && out.defaults.tools).toBeUndefined()
    expect(out.ok && out.defaults.warnings.join("\n")).not.toMatch(/daemon tool/)
  })

  it("a `tools:` key with no value is refused by the loader, so it never reads as no list", async () => {
    const out = await manifest("tools:\n")
    expect(out.ok).toBe(false)
  })

  it("a list of names is carried as before", async () => {
    const out = await manifest("tools:\n  - file_read\n")
    expect(out.ok && out.defaults.tools).toEqual(["file_read"])
  })
})

describe("removing tools already registered", () => {
  it("fails loudly when the SDK no longer exposes its registered-tools map, or a tool cannot be removed", () => {
    expect(() => withToolSubset({} as never, new Set(["a"]), { prune: true })).toThrow(/no _registeredTools map/)
    const noRemove = { _registeredTools: { b: {} } } as never
    expect(() => withToolSubset(noRemove, new Set(["a"]), { prune: true })).toThrow(/"b" has no remove/)
    expect(() => withToolExclusion(noRemove, new Set(["b"]), { prune: true })).toThrow(/"b" has no remove/)
    // an admitted tool is never touched, so nothing needs `remove`
    expect(() => withToolSubset(noRemove, new Set(["b"]), { prune: true })).not.toThrow()
  })
})
