import { beforeEach, describe, expect, it, vi } from "vitest"
import { continueAgentSessionFresh, resetContinueFreshMemoForTests } from "../lifecycle/continue-fresh.js"
import { performSessionHandoff } from "../orchestration/session-handoff.js"
import { carryNativeMcp, parseCodexMcpServers } from "../handoff/native-mcp.js"
import {
  SPAWN_REQUEST_META_KEY,
  handoffUnsupportedReason,
  recordSpawnRequest,
  snapshotSpawnRequest,
} from "../handoff/spawn-request.js"
import type { SessionDescriptor } from "../sessions/sessions.js"
import type { SpawnAgentSessionDeps, SpawnAgentSessionInput } from "../spawn/session-spawn.js"

vi.mock("../spawn/session-spawn.js", async importOriginal => {
  const mod = await importOriginal<typeof import("../spawn/session-spawn.js")>()
  return { ...mod, spawnAgentSession: vi.fn() }
})
import { spawnAgentSession } from "../spawn/session-spawn.js"

const REQUEST = {
  skills: ["review", "deploy"],
  secrets: { mode: "blind" as const, allow: ["GITHUB_TOKEN"], allowHosts: ["api.github.com"] },
  modelPolicy: { allow: ["claude-*"] },
  allowTools: ["Read", "Grep"],
  importToolFilters: { bureau: { allowTools: ["browser_list_instances"] } },
  contextSettings: { goal: false },
  costBudget: { maxUsd: 5 },
  maxCostUsd: 7,
  restartPolicy: { on: ["crash"], maxRestarts: 2 },
  orchestrator: { maxDepth: 2 },
}

let seq = 0
const makePrev = (over: Record<string, unknown> = {}): SessionDescriptor =>
  ({
    id: `sess_fid_${++seq}`,
    kind: "agent-cli",
    workspaceSlug: "ws",
    status: "running",
    startedAt: new Date().toISOString(),
    adapterSlug: "codex",
    harness: "codex",
    model: "gpt-x",
    cwd: "/tmp/repo",
    mcpServers: [{ name: "bureau", transport: "http", ref: "http://127.0.0.1:1/mcp/imported/bureau" }],
    meta: { [SPAWN_REQUEST_META_KEY]: JSON.stringify(REQUEST) },
    contextContinuity: {
      mode: "auto", warnAtPct: 55, compactAtPct: 65, continueFreshAtPct: 75, hardStopAtPct: 90,
      goal: true, plan: true, decisions: true, changedFiles: true, gitStatus: true, tests: true,
      errors: true, risks: true, nextStep: true, config: true, label: "auto",
    },
    ...over,
  }) as unknown as SessionDescriptor

const registry = {
  get: vi.fn(),
  markRetired: vi.fn(),
  setPromptPolicy: vi.fn(),
  setOperator: vi.fn(),
  setToolDenyGrants: vi.fn(),
  setExposedToolOptIn: vi.fn(),
  setPinned: vi.fn(() => ({ id: "sess_new" })),
} as unknown as SpawnAgentSessionDeps["registry"]

describe("handoff fidelity", () => {
  beforeEach(() => {
    resetContinueFreshMemoForTests()
    vi.mocked(spawnAgentSession).mockReset()
    vi.mocked(spawnAgentSession).mockResolvedValue({ ok: true, descriptor: { id: "sess_new" } as SessionDescriptor } as never)
  })

  it("snapshots and replays the original spawn request across a harness change", async () => {
    const prev = makePrev()
    await continueAgentSessionFresh(
      { registry, resolveAgentAdapter: vi.fn() },
      prev,
      { baseDir: "/tmp/checkpoints", harness: "claude-code", readNativeMcp: async () => ({ servers: [] }) },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.harness).toBe("claude-code")
    for (const key of Object.keys(REQUEST) as (keyof typeof REQUEST)[]) {
      expect(input[key], key).toEqual(REQUEST[key])
    }
  })

  it("carries the write scope, with the mode it rides on, onto the fresh session", async () => {
    const prev = makePrev({ commandSandbox: "strict", commandSandboxWrites: "workspace" })
    await continueAgentSessionFresh(
      { registry, resolveAgentAdapter: vi.fn() },
      prev,
      { baseDir: "/tmp/checkpoints", readNativeMcp: async () => ({ servers: [] }) },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.commandSandboxWrites).toBe("workspace")
    expect(input.commandSandbox).toBe("strict")
  })

  it("carries the closed paths with the mode onto the fresh session", async () => {
    await continueAgentSessionFresh(
      { registry, resolveAgentAdapter: vi.fn() },
      makePrev({ commandSandbox: "workspace", commandSandboxUnreadable: ["/opt/secret"] }),
      { baseDir: "/tmp/checkpoints", readNativeMcp: async () => ({ servers: [] }) },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.commandSandboxUnreadable).toEqual(["/opt/secret"])
    expect(input.commandSandbox).toBe("workspace")
  })

  it("carries a bare confinement mode, and no write scope the source did not have", async () => {
    await continueAgentSessionFresh(
      { registry, resolveAgentAdapter: vi.fn() },
      makePrev({ commandSandbox: "strict" }),
      { baseDir: "/tmp/checkpoints", readNativeMcp: async () => ({ servers: [] }) },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.commandSandboxWrites).toBeUndefined()
    expect(input.commandSandbox).toBe("strict")
  })

  it("prefers the resolved descriptor skills and fills policy fields of an older row", async () => {
    const prev = makePrev({
      meta: undefined,
      skills: ["a", "b"],
      modelPolicy: { allow: ["x"] },
      restartPolicy: { on: ["crash"] },
    })
    await continueAgentSessionFresh(
      { registry, resolveAgentAdapter: vi.fn() },
      prev,
      { baseDir: "/tmp/checkpoints", readNativeMcp: async () => ({ servers: [] }) },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.skills).toEqual(["a", "b"])
    expect(input.modelPolicy).toEqual({ allow: ["x"] })
    expect(input.restartPolicy).toEqual({ on: ["crash"] })
  })

  it("records the replayable fields on a freshly spawned session", () => {
    const mergeMeta = vi.fn()
    const input = { adapter: "codex", prompt: "secret ask", ...REQUEST } as unknown as SpawnAgentSessionInput
    recordSpawnRequest({ mergeMeta }, input, { ok: true, descriptor: { id: "sess_x" } })
    const stored = JSON.parse(mergeMeta.mock.calls[0]![1][SPAWN_REQUEST_META_KEY])
    expect(stored).toEqual(REQUEST)
    expect(snapshotSpawnRequest({ adapter: "codex" } as SpawnAgentSessionInput)).toBeUndefined()
  })

  it("keeps the daemon-imported MCP mount and adds the source harness's native servers", async () => {
    const prev = makePrev()
    await continueAgentSessionFresh(
      { registry, resolveAgentAdapter: vi.fn() },
      prev,
      {
        baseDir: "/tmp/checkpoints",
        harness: "claude-code",
        readNativeMcp: async () => ({
          servers: [
            { name: "bureau", transport: "http", ref: "http://native/duplicate" },
            { name: "arcade", transport: "stdio", ref: "arcade-mcp" },
          ],
        }),
      },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.mcpServers?.map(s => s.name)).toEqual(["bureau", "arcade"])
    expect(input.mcpServers?.[0]?.ref).toContain("/mcp/imported/bureau")
  })

  it("warns instead of carrying native servers a target harness cannot take", async () => {
    const r = await carryNativeMcp({
      fromHarness: "codex",
      toHarness: "opencode",
      cwd: undefined,
      existing: [],
      read: async () => ({ servers: [{ name: "arcade", transport: "stdio", ref: "x" }] }),
    })
    expect(r.mounts).toEqual([])
    expect(r.warnings.join(" ")).toContain("arcade")
  })

  it("parses codex mcp_servers tables", () => {
    const servers = parseCodexMcpServers(`
[mcp_servers.arcade]
command = "arcade-mcp"
args = ["--port", "1"]

[mcp_servers.arcade.env]
TOKEN = "t"

[mcp_servers.remote]
url = "https://x/mcp"

[mcp_servers.off]
command = "x"
enabled = false
`)
    expect(servers).toEqual([
      { name: "arcade", transport: "stdio", ref: "arcade-mcp", args: ["--port", "1"], env: { TOKEN: "t" } },
      { name: "remote", transport: "http", ref: "https://x/mcp" },
    ])
  })

  it("refuses a sandbox session with a pointer to `sessions migrate`", async () => {
    const prev = makePrev({ sandboxProvider: "e2b", sandboxId: "box_1" })
    expect(handoffUnsupportedReason(prev)).toContain("sessions migrate")
    await expect(
      performSessionHandoff({ spawn: { registry, resolveAgentAdapter: vi.fn() } as never }, prev, { harness: "claude-code" }),
    ).rejects.toMatchObject({ code: "session_needs_migrate" })
    expect(spawnAgentSession).not.toHaveBeenCalled()
  })

  it("stops the source once the successor runs, and re-points crons and orchestrator scopes", async () => {
    const prev = makePrev()
    const rows = new Map<string, SessionDescriptor>([[prev.id, prev]])
    const kill = vi.fn(() => true)
    const transferOrchestratorScopes = vi.fn()
    const reg = { ...registry, get: (id: string) => rows.get(id), kill, transferOrchestratorScopes } as never
    const rearmCrons = vi.fn(() => ["cron_1"])
    const continueFresh = vi.fn(async () => {
      const fresh = { id: "sess_new", status: "running" } as SessionDescriptor
      rows.set(fresh.id, fresh)
      return { ok: true as const, descriptor: fresh, checkpoint: { checkpointId: "c", checkpointPath: "/p" } as never, continuedFrom: prev.id }
    })
    const r = await performSessionHandoff(
      { spawn: { registry: reg, resolveAgentAdapter: vi.fn() } as never, continueFresh: continueFresh as never, rearmCrons, sleep: async () => {}, pollMs: 1 },
      prev,
      { harness: "claude-code" },
    )
    expect(kill).toHaveBeenCalledWith(prev.id, "SIGTERM", "restarted")
    expect(r).toMatchObject({ sourceClosed: true, rearmedCrons: ["cron_1"], checkpointPath: "/p" })
    expect(transferOrchestratorScopes).toHaveBeenCalledWith(prev.id, "sess_new")
  })
})

describe("recordSpawnRequest dedupe", () => {
  it("leaves the original snapshot intact when the spawn was deduped", () => {
    const mergeMeta = vi.fn()
    recordSpawnRequest({ mergeMeta }, { adapter: "codex", skills: ["x"] } as SpawnAgentSessionInput, {
      ok: true,
      deduped: true,
      descriptor: { id: "sess_orig" },
    } as never)
    expect(mergeMeta).not.toHaveBeenCalled()
  })
})

describe("MCP transport filtering on handoff", () => {
  beforeEach(() => {
    resetContinueFreshMemoForTests()
    vi.mocked(spawnAgentSession).mockReset()
    vi.mocked(spawnAgentSession).mockResolvedValue({ ok: true, descriptor: { id: "sess_new" } as SessionDescriptor } as never)
  })

  it("drops native SSE servers for a target that does not support SSE and warns", async () => {
    const r = await carryNativeMcp({
      fromHarness: "claude-code",
      toHarness: "codex",
      cwd: undefined,
      existing: [],
      read: async () => ({
        servers: [
          { name: "events", transport: "sse", ref: "https://example.test/sse" },
          { name: "local", transport: "stdio", ref: "node", args: ["srv.js"] },
        ],
      }),
      supportedTransports: ["stdio", "http"],
    })
    expect(r.mounts).toEqual([{ name: "local", transport: "stdio", ref: "node", args: ["srv.js"] }])
    expect(r.refused).toBeUndefined()
    expect(r.warnings.join("\n")).toContain("events")
    expect(r.warnings.join("\n")).toContain("sse")
    expect(r.warnings.join("\n")).toContain("NOT carried")
  })

  it("refuses native SSE servers in strict mode when the target cannot carry them", async () => {
    const r = await carryNativeMcp({
      fromHarness: "claude-code",
      toHarness: "codex",
      cwd: undefined,
      existing: [],
      read: async () => ({ servers: [{ name: "events", transport: "sse", ref: "https://example.test/sse" }] }),
      supportedTransports: ["stdio", "http"],
      strictMcp: true,
    })
    expect(r.mounts).toEqual([])
    expect(r.refused).toContain("events")
    expect(r.refused).toContain("sse")
  })

  it("drops mounted SSE servers before handoff to a target that cannot carry them and warns", async () => {
    const prev = makePrev({
      mcpServers: [
        { name: "events", transport: "sse", ref: "https://example.test/sse" },
        { name: "bureau", transport: "http", ref: "http://127.0.0.1:1/mcp/imported/bureau" },
      ],
    })
    const resolveAgentAdapter = vi.fn(async () => ({ mcpTransports: ["stdio", "http"] as const }))
    const result = await continueAgentSessionFresh(
      { registry, resolveAgentAdapter } as never,
      prev,
      { baseDir: "/tmp/checkpoints", harness: "codex", readNativeMcp: async () => ({ servers: [] }) },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.mcpServers?.map(s => s.name)).toEqual(["bureau"])
    expect(result.warnings?.join("\n")).toContain("events")
    expect(result.warnings?.join("\n")).toContain("NOT carried")
  })

  it("refuses the handoff in strict mode when a mounted MCP server cannot be carried", async () => {
    const prev = makePrev({
      mcpServers: [{ name: "events", transport: "sse", ref: "https://example.test/sse" }],
    })
    const resolveAgentAdapter = vi.fn(async () => ({ mcpTransports: ["stdio", "http"] as const }))
    await expect(
      continueAgentSessionFresh(
        { registry, resolveAgentAdapter } as never,
        prev,
        { baseDir: "/tmp/checkpoints", harness: "codex", strictMcp: true, readNativeMcp: async () => ({ servers: [] }) },
      ),
    ).rejects.toMatchObject({ name: "ContinueFreshSpawnError", code: "mcp_transport_unsupported" })
    expect(spawnAgentSession).not.toHaveBeenCalled()
  })

  it("keeps SSE servers when the target declares SSE support", async () => {
    const prev = makePrev({
      mcpServers: [{ name: "events", transport: "sse", ref: "https://example.test/sse" }],
    })
    const resolveAgentAdapter = vi.fn(async () => ({ mcpTransports: ["stdio", "http", "sse"] as const }))
    const result = await continueAgentSessionFresh(
      { registry, resolveAgentAdapter } as never,
      prev,
      { baseDir: "/tmp/checkpoints", harness: "claude-code", readNativeMcp: async () => ({ servers: [] }) },
    )
    const [, input] = vi.mocked(spawnAgentSession).mock.calls[0]!
    expect(input.mcpServers?.map(s => s.name)).toEqual(["events"])
    expect(result.warnings).toBeUndefined()
  })

  it("treats an explicit empty mcpTransports list as accepting no MCP transports", async () => {
    const prev = makePrev({
      mcpServers: [{ name: "bureau", transport: "http", ref: "http://127.0.0.1:1/mcp/imported/bureau" }],
    })
    const resolveAgentAdapter = vi.fn(async () => ({ mcpTransports: [] as const }))
    await expect(
      continueAgentSessionFresh(
        { registry, resolveAgentAdapter } as never,
        prev,
        { baseDir: "/tmp/checkpoints", harness: "codex", strictMcp: true, readNativeMcp: async () => ({ servers: [] }) },
      ),
    ).rejects.toMatchObject({ name: "ContinueFreshSpawnError", code: "mcp_transport_unsupported" })
    expect(spawnAgentSession).not.toHaveBeenCalled()
  })
})
