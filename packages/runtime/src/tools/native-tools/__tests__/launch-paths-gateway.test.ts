/**
 * An agent whose card limits its built-in tools (`nativeTools: none` or
 * `web-search`), on every path that starts it, through a real daemon: each
 * start either tells the harness how to run or is refused. Only the harness
 * itself is a double; it records what it was asked.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { defineAgent } from "@agentproto/agent"
import { defineApp } from "@agentproto/app"
import { NativeToolsUnenforceableError } from "@agentproto/harness"
import { defineWorkflow } from "@agentproto/workflow"
import type { GatewayHandle } from "../../../index.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { SessionsRegistryAgentHost } from "../../../sessions/registry-agent-host.js"
import type { AgentSessionLike, AgentStreamEvent } from "../../../sessions/sessions.js"
import { nativeToolsForLaunch } from "../enforce.js"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const APP = "@acme/clerk"
const REFUSED = /runs without built-in tools, and (hermes|acme-code) cannot be started that way/
const REFUSED_SEARCH = /keeps web search as its only built-in tool, and codex cannot be started that way/
const APP_SEARCH = "@acme/searcher"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo
      srv.close(() => resolve(port))
    })
  })

interface Start { harness: string; nativeTools?: unknown; mcpServers?: { name: string }[]; resumeSessionId?: string }

let home: string
let workspace: string
let gateway: GatewayHandle
let starts: Start[]
/** Harnesses whose turns end on a rate limit. */
let limited: Set<string>
/** The harness itself refuses at the start, as it does for a program the user substituted. */
let substituted: boolean
const UNSET = "Unset ACME_CLAUDE_BIN and restart agentproto"

/** Two harnesses that can run without their tools (only Claude Code keeps web search), and two that cannot. */
const resolveAgentAdapter = async (slug: string) => {
  if (!["claude-code", "codex", "hermes", "acme-code"].includes(slug)) return null
  return {
    commandPreview: `${slug} (test double)`,
    ...(["claude-code", "codex"].includes(slug) ? { nativeToolsOff: true as const } : {}),
    ...(slug === "claude-code" ? { nativeToolsWebSearch: true as const } : {}),
    async startSession(opts: Omit<Start, "harness">): Promise<AgentSessionLike> {
      if (substituted) throw new NativeToolsUnenforceableError(UNSET)
      starts.push({ harness: slug, nativeTools: opts.nativeTools, ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}), ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}) })
      const events: AgentStreamEvent[] = limited.has(slug)
        ? [{ kind: "error", error: { message: "rate limit reached (429)" } }, { kind: "turn-end", reason: "error" }]
        : [{ kind: "text-delta", text: "done" } as AgentStreamEvent, { kind: "turn-end", reason: "completed" }]
      return {
        sessionId: `acp-${starts.length}`,
        async *send() {
          yield* events
        },
        async cancel() {},
        async close() {},
      } as AgentSessionLike
    },
  }
}

async function boot(sessions: unknown[] = []): Promise<void> {
  const persistPath = join(home, "sessions.json")
  await writeFile(persistPath, JSON.stringify({ savedAt: "2026-07-23T00:00:00Z", sessions }))
  const { initDataRoot } = await import("../../../apps/data-markers.js")
  initDataRoot(join(home, ".agentproto", "app-data"))
  const { createGateway } = await import("../../../index.js")
  gateway = await createGateway({
    workspace, specs: [], port: await freePort(), boot: false, persist: true, persistPath, resolveAgentAdapter: resolveAgentAdapter as never,
  })
}

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; body: any }> {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`)))
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    const text = r.content.map(c => c.text).join("\n")
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      // A plain sentence.
    }
    return { isError: r.isError === true, text, body }
  } finally {
    await client.close()
  }
}

/** The app, emitted and installed: one agent with limited built-in tools and one workflow that uses it. Returns its AGENT.md. */
async function installApp(agentproto: Record<string, unknown> = { nativeTools: "none" }, tools: string[] | undefined = ["daemon_health"], appId = APP) {
  const dir = await mkdtemp(join(home, "app-"))
  await defineApp({
    id: appId,
    name: "Clerk",
    agents: [
      {
        agent: defineAgent({
          schema: "agent/v1", id: "clerk", description: "Files things.", model: "claude-sonnet-5", workflows: [{ ref: "file-it" }],
          ...(tools ? { tools } : {}), metadata: { harness: "claude-code", agentproto },
        }),
        body: "File things.",
      },
    ],
    workflows: [
      defineWorkflow({
        id: "file-it", name: "File it", description: "Files.", version: "0.1.0", inputs: {}, outputs: {},
        steps: [{ id: "draft", kind: "agent", agent: { ref: "clerk" }, prompt: "File it." } as never],
      }),
    ],
  }).emit(dir)
  const installed = await call("app_install", { dir })
  expect(installed.isError, installed.text).toBe(false)
  return join(dir, ".agentproto", "agents", "clerk", "AGENT.md")
}

const startAgent = async (agentPath: string, extra: Record<string, unknown> = {}) => {
  const started = await call("agent_start", { harness: "claude-code", agentPath, cwd: workspace, ...extra })
  expect(started.isError, started.text).toBe(false)
  return started.body.id as string
}
const recorded = (id: string) => gateway.sessions.get(id)?.toolRestrictions?.native
const onlyMode = (harness: string, mode: "none" | "web-search") => {
  expect(starts.map(s => [s.harness, s.nativeTools])).toEqual([[harness, mode]])
  return starts[0]!
}
const only = (harness: string) => onlyMode(harness, "none")

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "native-tools-paths-"))
  workspace = join(home, "ws")
  await mkdir(workspace)
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  await mkdir(join(home, ".agentproto"), { recursive: true })
  starts = []
  limited = new Set()
  substituted = false
})
afterEach(async () => {
  await gateway?.stop().catch(() => {})
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe("an agent whose card gives it no built-in tool", () => {
  it("app_run: applied, recorded, and still offered its daemon tools; refused on a harness that cannot", async () => {
    await boot()
    await installApp()
    const run = await call("app_run", { appId: APP, cwd: workspace })
    expect(run.isError, run.text).toBe(false)
    expect(only("claude-code").mcpServers?.map(s => s.name)).toContain("agentproto")
    expect(recorded(run.body.sessions[0].sessionId)).toBe("none")

    starts = []
    const refused = await call("app_run", { appId: APP, cwd: workspace, harness: "acme-code" })
    expect(refused.text).toMatch(REFUSED)
    // Hermes is refused before that, for any app.
    const hermes = await call("app_run", { appId: APP, cwd: workspace, harness: "hermes" })
    expect(hermes.text).toMatch(/hermes/i)
    expect(hermes.body.sessions ?? []).toEqual([])
    expect(starts).toEqual([])
  })

  it("workflow agent step: applied and recorded; the step fails on a harness that cannot", async () => {
    await boot()
    const agentPath = await installApp()
    const run = await call("workflow_run_file", { path: join(agentPath, "..", "..", "..", "workflows", "file-it", "WORKFLOW.md") })
    expect(run.isError, run.text).toBe(false)
    await vi.waitFor(() => expect(starts.length).toBeGreaterThan(0), 20_000)
    only("claude-code")
    await vi.waitFor(() => {
      // A finished step's session is archived at once.
      const step = gateway.sessions.list({ includeArchived: true }).find(s => s.origin === "workflow")
      expect(step?.toolRestrictions).toEqual({ allowTools: ["daemon_health"], native: "none" })
    }, 20_000)

    starts = []
    const host = new SessionsRegistryAgentHost(gateway.sessions, createSessionEventBus(), resolveAgentAdapter as never, { cwd: workspace })
    await expect(host.spawn("hermes", { stepId: "draft", agentNativeTools: "none" })).rejects.toThrow(REFUSED)
    await expect(host.spawn("claude-code", { stepId: "draft", agentNativeTools: "none", sandbox: "e2b" })).rejects.toThrow(/only works on this machine/)
    expect(starts).toEqual([])
  })

  it("agent_start with the agent: applied; refused on a harness that cannot, and in a sandbox", async () => {
    await boot()
    const agentPath = await installApp()
    const id = await startAgent(agentPath)
    only("claude-code")
    expect(recorded(id)).toBe("none")

    starts = []
    const refused = await call("agent_start", { harness: "hermes", agentPath, cwd: workspace })
    expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(REFUSED) })
    const boxed = await call("agent_start", { harness: "claude-code", agentPath, cwd: workspace, sandbox: "e2b" })
    expect(boxed).toMatchObject({ isError: true, text: expect.stringMatching(/only works on this machine/) })
    expect(starts).toEqual([])
  })

  it("a session it starts itself has none either", async () => {
    await boot()
    const parentSessionId = await startAgent(await installApp())
    starts = []
    const child = await call("agent_start", { harness: "claude-code", cwd: workspace, parentSessionId, attach: true })
    expect(child.isError, child.text).toBe(false)
    only("claude-code")
    expect((await call("agent_start", { harness: "hermes", cwd: workspace, parentSessionId, attach: true })).text).toMatch(REFUSED)
  })

  it("scheduled task: applied; the run fails on a harness that cannot", async () => {
    await boot()
    const agentPath = await installApp()
    const schedule = async (harness: string) => {
      const job = await call("cron_create", {
        name: `nightly-${harness}`, schedule: "0 3 * * *", action: { kind: "agent", harness, agentPath, cwd: workspace, prompt: "File it." },
      })
      expect(job.isError, job.text).toBe(false)
      return call("cron_run", { jobId: job.body.jobId ?? job.body.id ?? job.body.job?.id })
    }
    await schedule("claude-code")
    await vi.waitFor(() => expect(starts.length).toBe(1), 20_000)
    only("claude-code")
    starts = []
    expect((await schedule("hermes")).text).toMatch(REFUSED)
    expect(starts).toEqual([])
  })

  it("session_restart: applied again", async () => {
    await boot()
    const id = await startAgent(await installApp())
    starts = []
    const restarted = await call("session_restart", { sessionId: id })
    expect(restarted.isError, restarted.text).toBe(false)
    only("claude-code")
    expect(recorded(restarted.body.id ?? restarted.body.sessionId)).toBe("none")
  })

  it("session_continue_fresh: applied to the new session", async () => {
    await boot()
    const id = await startAgent(await installApp())
    starts = []
    const fresh = await call("session_continue_fresh", { sessionId: id, askSource: false })
    expect(fresh.isError, fresh.text).toBe(false)
    only("claude-code")
    expect(recorded(gateway.sessions.get(id)!.continuedTo!)).toBe("none")
  })

  it("session_handoff: applied on the new harness, refused when it cannot", async () => {
    await boot()
    const id = await startAgent(await installApp())
    starts = []
    expect((await call("session_handoff", { sessionId: id, harness: "hermes", askSource: false })).text).toMatch(REFUSED)
    expect(starts).toEqual([])
    const handed = await call("session_handoff", { sessionId: id, harness: "codex", askSource: false })
    expect(handed.isError, handed.text).toBe(false)
    only("codex")
  })

  it("automatic fallback: skips the harness that cannot, applied on the next one", async () => {
    await boot()
    limited.add("claude-code")
    await startAgent(await installApp(), {
      prompt: "File it.",
      turnRetry: { on: ["rate-limit"], maxRetries: 1, baseDelayMs: 5, factor: 1, maxDelayMs: 5, fallback: [{ harness: "hermes" }, { harness: "codex" }] },
    })
    await vi.waitFor(() => expect(starts.map(s => s.harness)).toContain("codex"), 30_000)
    expect(starts.map(s => s.nativeTools)).toEqual(starts.map(() => "none"))
    expect(starts.map(s => s.harness)).not.toContain("hermes")
  })

  it("a prompt to a session stopped with the daemon: applied to the resume, refused when the harness no longer can", async () => {
    const row = (id: string, adapterSlug: string) => ({
      id, kind: "agent-cli", workspaceSlug: "default", command: `${adapterSlug} (agent)`, pid: null, status: "running",
      startedAt: "2026-07-23T00:00:00Z", busy: false, adapterSlug, harness: adapterSlug, adapterSessionId: `acp-${id}`, cwd: workspace,
      toolRestrictions: { allowTools: ["daemon_health"], native: "none" },
    })
    await boot([row("sess_ok", "claude-code"), row("sess_no", "acme-code")])
    await gateway.sessions.sendPrompt("sess_ok", "go on")
    expect(only("claude-code").resumeSessionId).toBe("acp-sess_ok")
    await expect(gateway.sessions.sendPrompt("sess_no", "go on")).rejects.toThrow(REFUSED)
    expect(starts).toHaveLength(1)
  })
})

describe("an agent whose card keeps only web search", () => {
  it("app_run and agent_start: applied and recorded; refused on a harness that cannot, and in a sandbox", async () => {
    await boot()
    const agentPath = await installApp({ nativeTools: "web-search" }, ["daemon_health"], APP_SEARCH)
    const run = await call("app_run", { appId: APP_SEARCH, cwd: workspace })
    expect(run.isError, run.text).toBe(false)
    onlyMode("claude-code", "web-search")
    expect(recorded(run.body.sessions[0].sessionId)).toBe("web-search")

    starts = []
    const id = await startAgent(agentPath)
    onlyMode("claude-code", "web-search")
    expect(recorded(id)).toBe("web-search")

    starts = []
    const refused = await call("agent_start", { harness: "codex", agentPath, cwd: workspace })
    expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(REFUSED_SEARCH) })
    const boxed = await call("agent_start", { harness: "claude-code", agentPath, cwd: workspace, sandbox: "e2b" })
    expect(boxed).toMatchObject({ isError: true, text: expect.stringMatching(/keeps web search as its only built-in tool, which only works on this machine/) })
    expect(starts).toEqual([])
  })

  it("restart, handoff, continuation and resume keep web-search; a stricter parent stays stricter", async () => {
    await boot()
    const agentPath = await installApp({ nativeTools: "web-search" }, ["daemon_health"], APP_SEARCH)
    const id = await startAgent(agentPath)
    starts = []
    const restarted = await call("session_restart", { sessionId: id })
    expect(restarted.isError, restarted.text).toBe(false)
    onlyMode("claude-code", "web-search")
    const restartedId = restarted.body.id ?? restarted.body.sessionId
    expect(recorded(restartedId)).toBe("web-search")

    starts = []
    expect((await call("session_handoff", { sessionId: restartedId, harness: "codex", askSource: false })).text).toMatch(REFUSED_SEARCH)
    expect(starts).toEqual([])

    const fresh = await call("session_continue_fresh", { sessionId: restartedId, askSource: false })
    expect(fresh.isError, fresh.text).toBe(false)
    onlyMode("claude-code", "web-search")
    expect(recorded(gateway.sessions.get(restartedId)!.continuedTo!)).toBe("web-search")

    // The child of a `none` session cannot gain web search.
    const nonePath = await installApp({ nativeTools: "none" }, ["daemon_health"], APP)
    const parentSessionId = await startAgent(nonePath)
    starts = []
    const child = await call("agent_start", { harness: "claude-code", agentPath, cwd: workspace, parentSessionId, attach: true })
    expect(child.isError, child.text).toBe(false)
    onlyMode("claude-code", "none")
    expect(recorded(child.body.id)).toBe("none")
  })

  it("a prompt to a stopped session resumes with web-search, or is refused when the harness cannot", async () => {
    const row = (id: string, adapterSlug: string) => ({
      id, kind: "agent-cli", workspaceSlug: "default", command: `${adapterSlug} (agent)`, pid: null, status: "running",
      startedAt: "2026-07-23T00:00:00Z", busy: false, adapterSlug, harness: adapterSlug, adapterSessionId: `acp-${id}`, cwd: workspace,
      toolRestrictions: { allowTools: ["daemon_health"], native: "web-search" },
    })
    await boot([row("sess_web", "claude-code"), row("sess_codex", "codex")])
    await gateway.sessions.sendPrompt("sess_web", "go on")
    expect(onlyMode("claude-code", "web-search").resumeSessionId).toBe("acp-sess_web")
    await expect(gateway.sessions.sendPrompt("sess_codex", "go on")).rejects.toThrow(REFUSED_SEARCH)
    expect(starts).toHaveLength(1)
  })
})

describe("nativeToolsForLaunch", () => {
  const parent = (native: "none" | "web-search") => ({ toolRestrictions: { native } })
  it("carries web-search and never lets a child soften a stricter parent", () => {
    expect(nativeToolsForLaunch("web-search", [])).toBe("web-search")
    expect(nativeToolsForLaunch("web-search", [parent("none")])).toBe("none")
    expect(nativeToolsForLaunch("none", [parent("web-search")])).toBe("none")
    expect(nativeToolsForLaunch(undefined, [parent("web-search")])).toBe("web-search")
    expect(nativeToolsForLaunch(undefined, [parent("web-search"), parent("none")])).toBe("none")
  })
})

describe("a refusal by the harness itself, at the start", () => {
  const CODE = "native_tools_unenforceable"
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${gateway.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${gateway.token}` }, body: JSON.stringify(body) })
    return { status: res.status, body: (await res.json()) as any }
  }

  it("a launch says what to do, with its own code and status 400 over HTTP", async () => {
    await boot()
    const agentPath = await installApp()
    substituted = true
    const spawned = await post("/sessions/agent", { harness: "claude-code", agentPath, cwd: workspace })
    expect(spawned).toMatchObject({ status: 400, body: { error: CODE, message: expect.stringContaining(UNSET) } })
    for (const refused of [
      await call("agent_start", { harness: "claude-code", agentPath, cwd: workspace }),
      await call("app_run", { appId: APP, cwd: workspace }),
    ].map(r => r.text)) expect(refused).toContain(UNSET)
  })

  it("so do a restart and a prompt that has to resume the session", async () => {
    const row = (id: string) => ({
      id, kind: "agent-cli", workspaceSlug: "default", command: "claude-code (agent)", pid: null, status: "running",
      startedAt: "2026-07-23T00:00:00Z", busy: false, adapterSlug: "claude-code", harness: "claude-code", adapterSessionId: `acp-${id}`, cwd: workspace,
      toolRestrictions: { allowTools: ["daemon_health"], native: "none" },
    })
    await boot(["a", "b", "c", "d", "e"].map(n => row(`sess_${n}`)))
    substituted = true
    expect(await post("/sessions/sess_a/restart", {})).toMatchObject({ status: 400, body: { error: { code: CODE, reason: UNSET }, message: UNSET } })
    expect((await call("session_restart", { sessionId: "sess_b" })).body).toMatchObject({ ok: false, status: 400, error: { code: CODE } })
    const prompted = { status: 400, body: { error: CODE, message: UNSET } }
    expect(await post("/sessions/sess_c/prompt", { prompt: "go on" })).toMatchObject(prompted)
    expect(await post("/sessions/sess_d/prompt?wait=false", { prompt: "go on" })).toMatchObject(prompted)
    expect((await call("agent_prompt", { sessionId: "sess_e", prompt: "go on" })).body).toMatchObject({ ok: false, ...prompted.body })
  })
})

describe("cards the daemon does not take", () => {
  it("another value, or no `tools` list: refused with the fix, never started with everything on", async () => {
    await boot()
    const wrongValue = await installApp({ nativeTools: "off" })
    expect((await call("agent_start", { harness: "claude-code", agentPath: wrongValue, cwd: workspace })).text).toMatch(/must be \\?"none\\?"/)
    expect((await call("app_run", { appId: APP, cwd: workspace })).text).toMatch(/must be/)
    expect((await call("agent_start", { harness: "claude-code", agentPath: wrongValue, cwd: workspace })).text).toMatch(/web-search/)
    expect(starts).toEqual([])
  })

  it("an agent that declares nothing keeps the harness's tools", async () => {
    await boot()
    const id = await startAgent(await installApp({}))
    expect(starts.map(s => s.nativeTools)).toEqual([undefined])
    expect(recorded(id)).toBeUndefined()
  })
})
