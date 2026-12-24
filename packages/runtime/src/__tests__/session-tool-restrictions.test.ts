/**
 * A session's tool restrictions follow the session identity, not the URL of
 * the MCP mount it was given: recorded at spawn on its descriptor, applied by
 * the gateway for the resolved caller on every request, composed with the URL
 * (deny = union, allow = intersection, so a URL only ever narrows).
 */

import { describe, it, expect, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { compileWorkflow, runWorkflow } from "@agentproto/workflow-runtime"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { IncomingMessage } from "node:http"

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { cdContractLine } from "../agents-md.js"
import { startHttpServer } from "../http/http-server.js"
import { resolveAppUiCaller } from "../http/routes/app-operator.js"
import { createRuntimeEvents } from "../events.js"
import { DELEGATION_TOOL_NAMES } from "../orchestration/role.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { SessionsRegistryAgentHost } from "../sessions/registry-agent-host.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { stageSpawningCaller } from "../spawn/caller-context.js"
import { effectiveToolLists } from "../tools/session-restrictions/restrictions.js"
import { sessionRestrictionsFor } from "../tools/session-restrictions/record.js"
import { withSessionRestrictions } from "../tools/session-restrictions/gateway.js"
import type { SessionToolRestrictions } from "../tools/session-restrictions/types.js"
import { gatewayToolRefusal } from "../tools/tool-deny-gate.js"
import { withToolExclusion, withToolSubset } from "../tools/tool-subset.js"
import { resolveToolProfileAllowSet, parseToolProfileList } from "../tools/tool-profiles.js"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

const noopConversations = () => ({
  async open() {},
  async appendTurn() {},
  async read() {
    return { meta: {} as never, turns: [] }
  },
  async list() {
    return []
  },
  pathFor: (id: string) => id,
})

const PROBES = ["agent_start", "agent_prompt", "command_execute", "file_read", "branch_gc"]

/** Stand-in for the daemon's `mcpServerFactory` (index.ts): the same deny, profile and allow wraps, in the same order. */
async function standInFactory(
  denyTools?: ReadonlySet<string>,
  _callerSessionId?: string,
  _origin?: string,
  _deferred?: boolean,
  allowTools?: ReadonlySet<string>,
  _surface?: string,
  _credentialSessionId?: string,
  profile?: readonly string[],
) {
  const { server: raw } = await createMcpServer({ specs: [], name: "main", version: "0" })
  let server = raw
  const profileTools = resolveToolProfileAllowSet(parseToolProfileList(profile))
  if (profileTools) server = withToolSubset(server, profileTools)
  if (denyTools && denyTools.size > 0) server = withToolExclusion(server, denyTools)
  if (allowTools && allowTools.size > 0) server = withToolSubset(server, allowTools)
  for (const name of PROBES) {
    server.tool(name, `probe ${name}`, {}, async () => ({ content: [{ type: "text", text: `called ${name}` }] }))
  }
  return server
}

async function withGateway<T>(
  sessions: { get(id: string): { toolRestrictions?: SessionToolRestrictions } | undefined },
  run: (listTools: (query: string) => Promise<string[]>, call: (query: string, name: string) => Promise<boolean>) => Promise<T>,
): Promise<T> {
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: withSessionRestrictions(standInFactory, sessions),
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: { start() {}, stop() {}, async fireNow() {} },
    meta: { workspace: process.cwd(), registered: [] },
  })
  const connect = async (query: string) => {
    const client = new Client({ name: "session-restrictions-test", version: "0.0.1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp${query}`)))
    return client
  }
  try {
    return await run(
      async query => {
        const client = await connect(query)
        const { tools } = await client.listTools()
        await client.close()
        return tools.map(t => t.name).sort()
      },
      async (query, name) => {
        const client = await connect(query)
        try {
          const res = await client.callTool({ name, arguments: {} })
          return res.isError !== true
        } catch {
          return false
        } finally {
          await client.close()
        }
      },
    )
  } finally {
    await http.stop()
  }
}

const executor: SessionToolRestrictions = { denyTools: [...DELEGATION_TOOL_NAMES] }
const sessionsOf = (rows: Record<string, SessionToolRestrictions | undefined>) => ({
  get: (id: string) => (id in rows ? { toolRestrictions: rows[id] } : undefined),
})
const ALL = [...PROBES].sort()
const WITHOUT_DELEGATION = ["branch_gc", "command_execute", "file_read"]

describe("effective tool lists", () => {
  it("denied names are the union, allowed names the intersection", () => {
    const lists = effectiveToolLists(
      { denyTools: new Set(["a"]), allowTools: new Set(["x", "y", "p_*"]) },
      { denyTools: ["b"], allowTools: ["y", "z", "p_one"] },
    )
    expect([...lists.denyTools!].sort()).toEqual(["a", "b"])
    expect([...lists.allowTools!].sort()).toEqual(["p_one", "y"])
  })

  it("a URL can only narrow: no URL list leaves the recorded one, a wider URL list does not widen it", () => {
    expect([...effectiveToolLists({}, { allowTools: ["x"] }).allowTools!]).toEqual(["x"])
    expect([...effectiveToolLists({ allowTools: new Set(["x", "agent_start"]) }, { allowTools: ["x"] }).allowTools!]).toEqual(["x"])
    expect(effectiveToolLists({ denyTools: new Set(["a"]) }, { denyTools: ["agent_start"] }).denyTools!.has("agent_start")).toBe(true)
  })

  it("prefix entries intersect by the longer prefix, and a disjoint intersection is an empty (admit nothing) set", () => {
    expect([...effectiveToolLists({ allowTools: new Set(["app_*"]) }, { allowTools: ["app_ui_*"] }).allowTools!]).toEqual(["app_ui_*"])
    expect(effectiveToolLists({ allowTools: new Set(["a"]) }, { allowTools: ["b"] }).allowTools!.size).toBe(0)
  })

  it("a recorded profile narrows like an allowlist; no record returns the URL lists untouched", () => {
    const url = { allowTools: new Set(["agent_start", "tool_help"]) }
    const lists = effectiveToolLists(url, { profile: "core" })
    expect(lists.allowTools!.has("tool_help")).toBe(true)
    expect(effectiveToolLists(url, undefined)).toBe(url)
    expect(effectiveToolLists({}, { profile: "full" }).allowTools).toBeUndefined()
  })

  it("records nothing when the spawn decided nothing, and never a loading option", () => {
    expect(sessionRestrictionsFor({ delegationDenied: false })).toBeUndefined()
    expect(sessionRestrictionsFor({ delegationDenied: true })).toEqual(executor)
    expect(sessionRestrictionsFor({ delegationDenied: false, allowTools: ["a"], profile: "antigravity" })).toEqual({
      allowTools: ["a"],
      profile: "antigravity",
    })
  })
})

describe("/mcp applies the recorded restrictions to the resolved caller session", () => {
  const sessions = sessionsOf({ sess_exec: executor, sess_super: undefined })

  it("a role that may not delegate has no agent_start or agent_prompt with NO query parameter, and cannot call them", async () => {
    await withGateway(sessions, async (list, call) => {
      expect(await list("?callerSessionId=sess_exec")).toEqual(WITHOUT_DELEGATION)
      expect(await call("?callerSessionId=sess_exec", "agent_start")).toBe(false)
      expect(await call("?callerSessionId=sess_exec", "agent_prompt")).toBe(false)
      expect(await call("?callerSessionId=sess_exec", "command_execute")).toBe(true)
    })
  })

  it("a URL that tries to widen does not bring the tools back", async () => {
    await withGateway(sessions, async (list, call) => {
      expect(await call("?callerSessionId=sess_exec&allowTools=agent_start", "agent_start")).toBe(false)
      expect(await list("?callerSessionId=sess_exec&profile=full")).toEqual(WITHOUT_DELEGATION)
      expect(await list("?callerSessionId=sess_exec&denyTools=file_read")).toEqual(["branch_gc", "command_execute"])
    })
  })

  it("a workflow step limited to three tools reaches only those three without the parameter", async () => {
    const step = sessionsOf({ sess_step: { allowTools: ["branch_gc", "command_execute", "file_read"] } })
    await withGateway(step, async list => {
      expect(await list("?callerSessionId=sess_step")).toEqual(["branch_gc", "command_execute", "file_read"])
      expect(await list("?callerSessionId=sess_step&allowTools=agent_start,file_read")).toEqual(["file_read"])
    })
  })

  it("a recorded profile applies without the URL naming it", async () => {
    await withGateway(sessionsOf({ sess_p: { profile: "core" } }), async list => {
      // `core` does not carry the admin-only probe, which the unrestricted surface does.
      expect(await list("?callerSessionId=sess_p")).toEqual(ALL.filter(n => n !== "branch_gc"))
    })
  })

  it("a supervisor, an old session with no record, an unknown id and an anonymous caller see the same list as before", async () => {
    await withGateway(sessions, async list => {
      expect(await list("?callerSessionId=sess_super")).toEqual(ALL)
      expect(await list("?callerSessionId=sess_old_without_record")).toEqual(ALL)
      expect(await list("")).toEqual(ALL)
    })
  })

  it("a session proved by its token alone, with no claimed caller id, is restricted too", async () => {
    const seen: unknown[][] = []
    const wrapped = withSessionRestrictions(async (...args) => {
      seen.push(args)
    }, sessionsOf({ sess_exec: executor }))
    await wrapped(undefined, undefined, undefined, undefined, undefined, undefined, "sess_exec")
    expect([...(seen[0]![0] as Set<string>)].sort()).toEqual(["agent_prompt", "agent_start"])
  })

  it("a recorded profile outranks the daemon-wide default profile but never widens a URL that names another", async () => {
    const seen: unknown[][] = []
    const wrapped = withSessionRestrictions(async (...args) => {
      seen.push(args)
    }, sessionsOf({ sess_p: { profile: "core" } }))
    await wrapped(undefined, "sess_p")
    expect(seen[0]![7]).toEqual(["core"])
    await wrapped(undefined, "sess_p", undefined, undefined, undefined, undefined, undefined, ["full"])
    expect(seen[1]![7]).toEqual(["full"])
    expect((seen[1]![4] as Set<string>).has("agent_start")).toBe(true)
    expect((seen[1]![4] as Set<string>).has("branch_gc")).toBe(false)
  })

  it("applies while the session is still starting, from the staged context", async () => {
    const unstage = stageSpawningCaller("sess_starting", { toolRestrictions: executor })
    try {
      await withGateway(sessionsOf({}), async list => {
        expect(await list("?callerSessionId=sess_starting")).toEqual(WITHOUT_DELEGATION)
      })
    } finally {
      unstage()
    }
    await withGateway(sessionsOf({}), async list => {
      expect(await list("?callerSessionId=sess_starting")).toEqual(ALL)
    })
  })
})

describe("the app tool-call route refuses what /mcp refuses for that session", () => {
  const req = (url: string) => ({ url, headers: {} }) as unknown as IncomingMessage
  const parse = (url: string, key: "allowTools" | "denyTools") => {
    const raw = new URLSearchParams(url.split("?")[1] ?? "").get(key)
    return raw ? new Set(raw.split(",")) : undefined
  }
  const resolve = (url: string, rows: Record<string, SessionToolRestrictions | undefined>, caller: string | undefined, scoped = false, credential?: string) =>
    resolveAppUiCaller(req(url), "crm", true, () => true, scoped, () => caller, parse, id => rows[id], credential)

  it("a session's recorded denials reach the lists the route applies", () => {
    const { toolLists } = resolve("/apps/crm/tool-call", { sess_exec: executor }, "sess_exec")
    expect(gatewayToolRefusal("agent_start", toolLists)).toContain("denyTools/allowTools")
    expect(gatewayToolRefusal("crm_list", toolLists)).toBeUndefined()
  })

  it("a session proved by its token alone is restricted on the route too, a scoped caller never is", () => {
    const rows = { sess_exec: executor }
    const proved = resolve("/apps/crm/tool-call", rows, undefined, false, "sess_exec")
    expect(gatewayToolRefusal("agent_start", proved.toolLists)).toBeDefined()
    expect(gatewayToolRefusal("agent_start", resolve("/apps/crm/tool-call", rows, undefined, true, "sess_exec").toolLists)).toBeUndefined()
  })

  it("callers that name no session (own UI, public link, paired device) get exactly the URL lists", () => {
    const rows = { sess_exec: executor }
    expect(resolve("/apps/crm/tool-call", rows, undefined).toolLists).toEqual({ allowTools: undefined, denyTools: undefined })
    expect(resolve("/apps/crm/tool-call", rows, "sess_exec", true).toolLists.denyTools).toBeUndefined()
    expect(resolve("/apps/crm/tool-call?denyTools=x", {}, "sess_old").toolLists.denyTools).toEqual(new Set(["x"]))
  })
})

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: "acp_test",
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

describe("a workflow agent step records its declared tools on its session", () => {
  it("the step reaches only its declared tools on a mount that carries no allowTools parameter", async () => {
    const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
    const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({
      startSession: vi.fn(async () => fakeAgentSession()),
      commandPreview: "fake",
    }))
    const host = new SessionsRegistryAgentHost(registry, createSessionEventBus(), resolveAgentAdapter, {
      daemonMcpUrl: "http://127.0.0.1:1/mcp",
    })
    const spawned = vi.spyOn(registry, "spawnAgent")
    host.sendPromptAndWait = vi.fn(async () => {})
    const workflow = {
      id: "wf",
      name: "wf",
      steps: [{ id: "review", kind: "agent", agent: { ref: "@app/reviewer" }, prompt: "review it" }],
    } as unknown as WorkflowHandle
    const compiled = compileWorkflow(workflow, {
      tools: {},
      candidates: [],
      agentRefs: { "@app/reviewer": { adapter: "claude-code", tools: ["branch_gc", "command_execute", "file_read"] } },
    })
    await runWorkflow({ workflow: compiled, agents: host, input: {} })
    // The host releases a finished step's session, so read what it recorded at spawn.
    const recorded = spawned.mock.results[0]!.value as { id: string; toolRestrictions?: SessionToolRestrictions }
    expect(recorded.toolRestrictions).toEqual({ allowTools: ["branch_gc", "command_execute", "file_read"] })
    await withGateway({ get: id => (id === recorded.id ? recorded : undefined) }, async list => {
      expect(await list(`?callerSessionId=${recorded.id}`)).toEqual(["branch_gc", "command_execute", "file_read"])
    })
    registry.shutdown()
  })
})

describe("the allowlist warning on a spawn that mounts none itself", () => {
  const spawnWith = async (carriedAllowTools: string[] | undefined) => {
    const dir = mkdtempSync(join(tmpdir(), "agp-allow-warning-"))
    try {
      const registry = createSessionsRegistry({ persist: false })
      const deps: SpawnAgentSessionDeps = {
        registry,
        resolveAgentAdapter: async () => ({ startSession: (async () => fakeAgentSession()) as never, commandPreview: "mock-adapter" }),
        resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
        resolveWorkspaceRules: async () => ({}),
        loadDefaultsConfig: async () => ({}),
        daemonMcpUrl: "http://127.0.0.1:18790/mcp",
      }
      const res = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: dir,
        allowTools: ["file_read"],
        mcpServers: [{ name: "agentproto", transport: "http", ref: "http://127.0.0.1:18790/mcp?allowTools=file_read" }],
        ...(carriedAllowTools ? { carriedAllowTools } : {}),
      })
      if (!res.ok) throw new Error(res.message)
      return { warnings: res.warnings ?? [], recorded: registry.get(res.descriptor.id)?.toolRestrictions }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it("is not emitted when the carried allowlist is the same list, and the record keeps it", async () => {
    const out = await spawnWith(["file_read"])
    expect(out.warnings.filter(w => w.includes("tools allowlist"))).toEqual([])
    expect(out.recorded?.allowTools).toEqual(["file_read"])
  })

  it("is still emitted for a caller-supplied mount with no carried list, or a different one", async () => {
    for (const carried of [undefined, ["other"]]) {
      const out = await spawnWith(carried)
      expect(out.warnings.some(w => w.includes("tools allowlist (file_read) not applied")), String(carried)).toBe(true)
    }
  })
})
