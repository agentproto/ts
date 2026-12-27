/**
 * The real daemon: what the session of an app is refused over `/mcp`, and what stays as it was for any other session.
 * Real `createGateway`, isolated HOME, a made-up app, a local witness server.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer as createHttpServer, type Server } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import matter from "gray-matter"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"

import type { GatewayHandle } from "../index.js"
import { boundaryFromMeta, boundaryMeta, buildAppBoundary, type AppBoundary } from "../apps/boundary.js"
import { withInheritedBoundary } from "../apps/session-refusals/lookup.js"
import { REFUSED_TO_APP_SESSIONS } from "../apps/session-refusals/refusal.js"
import { SESSION_TOOL_CHOICES, SESSION_TOOL_FAMILIES } from "../apps/session-refusals/session-tools.js"
import { REFUSABLE_ACT_IDS } from "../operator-proof/acts.js"
import { noteAnonymousOperatorChange } from "../operator-proof/policy.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../sessions/credentials.js"
import { stageSpawningCaller } from "../spawn/caller-context.js"
import { spawnAgentSession } from "../spawn/session-spawn.js"
import type { AgentSessionLike } from "../sessions/sessions.js"

// Each test makes dozens of calls to a real daemon, each on a connection of its own: on a loaded machine the usual 5 s is too close.
vi.setConfig({ testTimeout: 20_000 })

const APP = "@acme/app"
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

let home = "", workspace = "", appDir = "", dataDir = "", outside = ""
let gateway: GatewayHandle
let boundary: AppBoundary
let appSession = "", plainSession = ""

const agentSession = (): AgentSessionLike => ({
  sessionId: "acp_test",
  async *send() { yield { kind: "turn-end", reason: "completed" } as never },
  async cancel() {},
  async close() {},
})

const emitApp = async (id: string, dir: string): Promise<void> => {
  await defineApp({
    id, name: id,
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "Worker.", model: "claude-sonnet-5", workflows: [{ ref: "own" }, { ref: "own-forbidden" }] }), body: "Work." }],
    workflows: ["host_load", "config_set"].map((tool, i) => defineWorkflow({ id: i === 0 ? "own" : "own-forbidden", name: "Own", description: "Own.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "tool", tool, inputs: i === 0 ? {} : { key: "defaults.recap.enabled", value: true } }] })),
  } as never).emit(dir)
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "app-refusals-gw-"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  await import("../index.js") // the first load of the daemon is slow: it is paid here, not by the first test
}, 60_000)
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

beforeEach(async () => {
  workspace = await mkdtemp(join(home, "ws-"))
  dataDir = await mkdtemp(join(home, "data-"))
  outside = await mkdtemp(join(home, "outside-"))
  await mkdir(join(workspace, ".agentproto"), { recursive: true })
  await writeFile(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
  for (const f of ["config.json", "apps.json", "presets.json"]) await rm(join(process.env.AGENTPROTO_HOME as string, f), { force: true })
  const { initDataRoot } = await import("../apps/data-markers.js")
  initDataRoot(join(process.env.AGENTPROTO_HOME as string, "app-data"))
  appDir = await mkdtemp(join(home, "app-"))
  await emitApp(APP, appDir)
  await open()
}, 30_000)
afterEach(async () => { await gateway?.stop() })

async function open(extra: Record<string, unknown> = {}): Promise<void> {
  const { createGateway } = await import("../index.js")
  gateway = await createGateway({
    workspace, specs: [], port: await freePort(), boot: false, persist: false, persistPath: join(home, "sessions.json"),
    resolveAgentAdapter: async () => ({ startSession: async () => agentSession(), commandPreview: "mock", supportsFsZones: true }) as never,
    ...extra,
  })
  boundary = buildAppBoundary({ app: { appId: APP, dir: appDir, dataDir }, daemonWorkspace: workspace })
  const spawn = (cwd: string, meta?: Record<string, string>) => gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd, agentSession: agentSession(), adapterSlug: "mock", ...(meta ? { meta } : {}) }).id
  appSession = spawn(appDir, boundaryMeta(boundary))
  plainSession = spawn(workspace)
}

type Answer = { isError: boolean; text: string }
const call = async (name: string, args: Record<string, unknown>, sessionId?: string): Promise<Answer> => (await callAll([[name, args]], sessionId))[0]![1]

const connect = async (sessionId?: string, headers: Record<string, string> = {}): Promise<Client> => {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${sessionId ? `?callerSessionId=${sessionId}` : ""}`), { requestInit: { headers } }))
  return client
}

/** A session of another app, held in directories of its own. */
async function sessionOfOtherApp(): Promise<string> {
  const dir = await mkdtemp(join(home, "app-")), data = await mkdtemp(join(home, "data-"))
  const meta = boundaryMeta(buildAppBoundary({ app: { appId: "@acme/other", dir, dataDir: data }, daemonWorkspace: workspace }))
  return gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: dir, agentSession: agentSession(), adapterSlug: "mock", meta }).id
}

async function toolNames(sessionId: string): Promise<string[]> {
  const client = await connect(sessionId)
  try {
    const names: string[] = []
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor === undefined ? {} : { cursor })
      names.push(...page.tools.map(t => t.name))
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return names
  } finally { await client.close() }
}

/** Every call over one connection. */
async function callAll(calls: Array<[string, Record<string, unknown>]>, sessionId?: string, headers?: Record<string, string>): Promise<Array<[string, Answer]>> {
  const client = await connect(sessionId, headers)
  try {
    const answers: Array<[string, Answer]> = []
    for (const [name, args] of calls) {
      const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
      answers.push([name, { isError: r.isError === true, text: r.content.map(x => x.text).join("\n") }])
    }
    return answers
  } finally { await client.close() }
}
const refusedToApp = (r: { isError: boolean; text: string }) => r.isError && /"rule":"app-session"/.test(r.text)
const jsonOf = <T>(r: { isError: boolean; text: string }): T => { expect(r.isError, r.text).toBe(false); return JSON.parse(r.text) as T }
const workflowPath = async (dir: string, index = 0) =>
  join(dir, (matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }).workflows[index]!.path)

describe("the session of an app on a real daemon", () => {
  it("is refused every tool of the list, by the daemon itself, before the tool runs", async () => {
    await gateway.stop()
    // The tools a daemon only has with these options. The proxy's program does not exist: nothing is started.
    vi.stubEnv("LLM_ENDPOINT_BIN", join(home, "no-such-program"))
    const none = { shutdown: async () => {}, list: () => [] } as never
    const { driverSpec } = await import("@agentproto/driver")
    await open({ specs: [driverSpec], llmEndpoint: true, pairingRegistry: none, hostRegistry: none, joinTokens: none })
    // Arguments each tool accepts, so that what answers is the refusal and not the check of the arguments.
    const args: Record<string, Record<string, unknown>> = {
      config_set: { key: "defaults.recap.enabled", value: true },
      app_install: { dir: join(outside, "some-app") }, app_apply: { appId: APP }, app_resync: { appId: APP }, app_unapply: { appId: APP }, app_install_plan_apply: { planToken: "x" }, app_uninstall: { appId: APP },
      app_data_purge: { path: join(outside, "some-data") }, app_data_relocate: { appId: APP },
      harness_install: { slug: "x" }, adapter_install: { slug: "x" }, mcp_import: { sourceMcpId: "x:y" }, user_preset_save: { id: "x", label: "x" }, user_preset_delete: { id: "x" }, harness_preset_create: { harnessSlug: "x", id: "x", name: "x" }, harness_preset_delete: { id: "x" }, harness_preset_set_default: { harnessSlug: "x", presetId: "x" }, skill_import: { path: join(outside, "some-skill") }, skill_get: { name: "x" }, capability_discover: { query: "mail" },
      sandbox_exec: { provider: "none", command: "true" }, review_run: { cwd: join(outside, "some-repo") }, decision_run_review: { policy: "x", select: {}, cwd: outside },
      policy_attach: { sessionId: "sess_x", then: "emit" }, policy_ack: { policyId: "x", approve: false }, terminal_start: { argv: ["true"] },
      created_tool_call: { id: "x" }, mcp_app_tool_call: { sessionId: "sess_x", server: "x", tool: "x", originToolCallId: "x" },
      inbound_watcher_start: { alias: "x", source: "x", promptTemplate: "x" }, tunnel_create: { targetPort: 1 },
      pair_confirm: { target: "x" }, join_token_create: { name: "x" }, device_offer: { apps: "*" }, app_link_mint: { appId: APP, telegramUserId: "1" },
      desktop_conversation_read: { app: "claude", id: "x" }, desktop_conversation_create: { app: "claude", cwd: outside, prompt: "x" }, desktop_conversation_ask: { app: "claude", id: "x", text: "x" },
      auth_profile_create: { id: "x", endpoint: "openrouter", method: "api-key", credential: "x" }, auth_profile_delete: { id: "x" }, auth_profile_import: { origin: "env", endpoint: "openrouter" }, auth_profile_update: { id: "x" },
      auth_profile_set_enabled: { id: "x", enabled: false }, auth_profile_set_models: { id: "x", mode: "all" }, auth_profile_refresh_models: { id: "x" }, agent_set_posture: { sessionId: "sess_x", posture: "plan" },
      decision_stage_escalate: { policy: "x", evidence: {}, classify: {}, rules: {} }, session_migrate: { sessionId: "sess_x" },
      conversation_export: { sessionId: "sess_x", target: "claude-code" }, conversation_locate: { sessionId: "sess_x", target: "claude-code" },
      create_driver: { params: {}, dir: outside }, load_driver: { path: join(outside, "x.md") }, list_driver: { dir: outside }, update_driver: { path: join(outside, "x.md"), patch: {} },
      resolve_driver: { block: { file: "x.md" } }, delete_driver: { path: join(outside, "x.md") },
    }
    // A tool that was renamed or removed must leave the list: each one exists for a session of no app.
    const offered = await toolNames(plainSession)
    expect(REFUSED_TO_APP_SESSIONS.filter(tool => !offered.includes(tool))).toEqual([])
    const answers = await callAll(REFUSED_TO_APP_SESSIONS.map(tool => [tool, args[tool] ?? {}]), appSession)
    // The terminals are not even offered to a session of an app.
    const absent = (tool: string, r: Answer) => tool.startsWith("terminal_") && r.isError && r.text.includes(`Tool ${tool} not found`)
    expect(answers.filter(([tool, r]) => !refusedToApp(r) && !absent(tool, r)).map(([tool, r]) => `${tool}: ${r.text.slice(0, 200)}`)).toEqual([])
    expect(answers).toHaveLength(REFUSED_TO_APP_SESSIONS.length)
  })

  it("has a written choice for every session, conversation and transcript tool the daemon mounts", async () => {
    const mounted = (await toolNames(plainSession)).filter(tool => SESSION_TOOL_FAMILIES.test(tool))
    expect(mounted.filter(tool => !Object.hasOwn(SESSION_TOOL_CHOICES, tool)), "add a line in apps/session-refusals/session-tools.ts").toEqual([])
    expect(Object.keys(SESSION_TOOL_CHOICES).filter(tool => !mounted.includes(tool)), "no such tool any more").toEqual([])
    const chosen = Object.keys(SESSION_TOOL_CHOICES).filter(tool => SESSION_TOOL_CHOICES[tool] === "refused").sort()
    expect(REFUSED_TO_APP_SESSIONS.filter(tool => SESSION_TOOL_FAMILIES.test(tool)).sort()).toEqual(chosen)
  })

  it("changes the sessions of its app only, named by their id; another session changes any", async () => {
    const other = await sessionOfOtherApp()
    const more: Record<string, Record<string, unknown>> = {
      session_artifact_add: { key: "k", kind: "file", label: "l", sourceRef: "x", bytes: "eA==" }, session_artifact_pin: { key: "k", pinned: true }, session_mark_completed: { verdict: "done", summary: "x" },
      session_queue_promote: { queueId: "x" }, session_rename: { label: "renamed" }, session_role_watch: { enabled: false }, session_set_pinned: { pinned: true },
    }
    const tools = Object.keys(SESSION_TOOL_CHOICES).filter(tool => SESSION_TOOL_CHOICES[tool] === "own-session")
    const on = (target: Record<string, unknown>) => tools.map((tool): [string, Record<string, unknown>] => [tool, { ...more[tool], ...target }])
    for (const target of [{ sessionId: other }, { idOrName: plainSession }, { slug: "some-name" }]) {
      expect((await callAll(on(target), appSession)).filter(([, r]) => !refusedToApp(r)).map(([tool, r]) => `${tool}: ${r.text.slice(0, 200)}`)).toEqual([])
    }
    expect((await callAll(on({ sessionId: appSession }), appSession)).filter(([, r]) => refusedToApp(r)).map(([tool]) => tool)).toEqual([])
    expect((await callAll(on({ sessionId: other }), plainSession)).filter(([, r]) => refusedToApp(r)).map(([tool]) => tool)).toEqual([])
    expect((await call("session_rename", { sessionId: other, label: "renamed" }, plainSession)).isError).toBe(false)
  })

  it("cannot delete a driver file outside its app; another session can", async () => {
    await gateway.stop()
    const { driverSpec } = await import("@agentproto/driver")
    await open({ specs: [driverSpec] })
    const file = join(outside, "witness.md")
    await writeFile(file, "witness")
    expect(refusedToApp(await call("delete_driver", { path: file }, appSession))).toBe(true)
    expect(await readFile(file, "utf8")).toBe("witness")
    expect((await call("delete_driver", { path: file }, plainSession)).isError).toBe(false)
    await expect(readFile(file, "utf8")).rejects.toThrow()
  })

  it("is refused the same when the daemon also refuses callers without proof, and keeps the tools it has", async () => {
    await writeFile(join(process.env.AGENTPROTO_HOME as string, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: { refuse: REFUSABLE_ACT_IDS } } } }))
    noteAnonymousOperatorChange()
    try {
      // The setting is on: a caller with no session and no proof is refused by it, not by the app's rule.
      expect((await call("daemon_health", {})).text).toMatch(/operator_proof_required/)
      const token = { [SESSION_TOKEN_HEADER]: mintSessionToken(appSession) }
      for (const headers of [{}, token]) {
        const [[, refused], [, served]] = (await callAll([["config_set", { key: "defaults.recap.enabled", value: true }], ["daemon_health", {}]], appSession, headers)) as [[string, Answer], [string, Answer]]
        expect(refusedToApp(refused), refused.text).toBe(true)
        expect(served.isError, served.text).toBe(false)
      }
    } finally {
      await rm(join(process.env.AGENTPROTO_HOME as string, "config.json"), { force: true })
      noteAnonymousOperatorChange()
    }
  })

  it.each([
    ["app_install", { url: "http://127.0.0.1:1/some.agentapp" }],
    ["mcp_app_tool_call", { sessionId: "sess_none", server: "x", tool: "x", originToolCallId: "x" }],
  ] as Array<[string, Record<string, unknown>]>)("the page of an app that lists %s still calls it; a session of the same app does not", async (tool, args) => {
    const ui = join(appDir, "ui.html")
    await writeFile(ui, "<html></html>")
    const manifest = join(appDir, ".agentproto", "APP.md")
    const app = matter(await readFile(manifest, "utf8"))
    await writeFile(manifest, matter.stringify(app.content, { ...app.data, ui: { path: "ui.html", tools: [tool] } }))
    jsonOf(await call("app_install", { dir: appDir }))
    const fromPage = async (input: Record<string, unknown>) => {
      const res = await fetch(`${gateway.url}/apps/${encodeURIComponent(APP)}/tool-call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool, args: input }) })
      expect(res.status).toBe(200)
      return res.text()
    }
    let answer = await fromPage(args)
    // An install asked by a page is first shown, then confirmed.
    const confirm = /confirm\\*":\s*\\*"([0-9a-f]{32})/.exec(answer)?.[1]
    if (tool === "app_install") expect(confirm, answer).toBeDefined()
    if (confirm !== undefined) answer = await fromPage({ ...args, confirm })
    // The tool itself answered: it could not download the app, or knows no such session.
    expect(answer).toMatch(tool === "app_install" ? /app_install: / : /isError/)
    expect(answer).not.toMatch(/app-session|not available to a session of an app|allowlist|Input validation/)
    expect(refusedToApp(await call(tool, args, appSession))).toBe(true)
    expect((await call("app_tool_call", { appId: APP, tool, args: confirm === undefined ? args : { dir: "/nonexistent" } }, appSession)).text).toMatch(/not available to a session of an app/)
  })

  // Arguments that fail in the tool itself: the answer is the tool's own, not the refusal.
  it.each([
    ["config_set", { key: "no.such.key", value: true }],
    ["app_install", { dir: "/nonexistent/app" }],
    ["app_apply", { appId: "@acme/none" }],
    ["review_run", { cwd: "/nonexistent/repo" }],
    ["policy_attach", { then: "emit" }],
    ["mcp_import", { sourceMcpId: "x:y" }],
    ["maintain_run", {}],
    ["sandbox_exec", { provider: "none", command: "true" }],
    ["desktop_conversation_list", {}],
    ["desktop_conversation_read", { app: "claude", id: "x" }],
  ] as Array<[string, Record<string, unknown>]>)("leaves %s to a session of no app", async (tool, args) => {
    const r = await call(tool, args, plainSession)
    expect(r.text).not.toMatch(/app-session|Input validation error|tool_denied/)
  })

  it("cannot make a cron job that runs a command, nor turn one of its jobs into one; another session can", async () => {
    const command = { kind: "command", command: "node", args: ["-e", "0"] }
    const schedule = "0 0 1 1 *"
    expect((await call("cron_create", { schedule, action: command }, appSession)).text).toMatch(/cannot run a command/)
    const own = await call("cron_create", { schedule, action: { kind: "tool", tool: "app_run", inputs: { appId: APP } } }, appSession)
    expect(own.isError, own.text).toBe(false)
    const jobId = (JSON.parse(own.text) as { jobId: string }).jobId
    expect((await call("cron_update", { jobId, action: command }, appSession)).text).toMatch(/cannot run a command/)
    expect((await call("cron_create", { schedule, action: { kind: "tool", tool: "file_read", inputs: { path: "x" } } }, appSession)).text).toMatch(/can only call/)
    expect((await call("cron_create", { schedule, action: { kind: "prompt-session", sessionId: plainSession, prompt: "x" } }, appSession)).text).toMatch(/can only prompt/)
    const other = await call("cron_create", { schedule, action: command }, plainSession)
    expect(other.isError, other.text).toBe(false)
    const foreign = (JSON.parse(other.text) as { jobId: string }).jobId
    for (const [tool, args] of [["cron_run", {}], ["cron_update", { active: false }], ["cron_delete", {}]] as const) {
      expect((await call(tool, { jobId: foreign, ...args }, appSession)).text, tool).toMatch(/only act on the cron jobs of that app/)
    }
    expect((await call("cron_delete", { jobId }, appSession)).isError).toBe(false)
  })

  it("reads the cron jobs of its app only; another session reads them all", async () => {
    const schedule = "0 0 1 1 *"
    const make = async (sessionId: string) => jsonOf<{ jobId: string }>(await call("cron_create", { schedule, action: { kind: "agent", harness: "mock", prompt: "x" } }, sessionId)).jobId
    const own = await make(appSession), foreign = await make(plainSession)
    const listed = async (sessionId: string) => jsonOf<{ jobs: Array<{ id: string }> }>(await call("cron_list", {}, sessionId)).jobs.map(j => j.id)
    expect(await listed(appSession)).toEqual([own])
    expect((await listed(plainSession)).sort()).toEqual([own, foreign].sort())
    for (const tool of ["cron_get", "cron_runs"]) {
      expect((await call(tool, { jobId: own }, appSession)).isError, tool).toBe(false)
      expect((await call(tool, { jobId: foreign }, appSession)).text, tool).toMatch(/of that app/)
      expect((await call(tool, { jobId: own }, plainSession)).isError, tool).toBe(false)
    }
    expect((await call("cron_runs", {}, appSession)).text).toMatch(/one job at a time/)
    expect((await call("cron_runs", {}, plainSession)).isError).toBe(false)
    // The history outlives the job, and then says no more whose it was.
    expect((await call("cron_delete", { jobId: foreign }, plainSession)).isError).toBe(false)
    expect((await call("cron_runs", { jobId: foreign }, appSession)).isError).toBe(true)
  })

  it("cannot put a workflow, or a run of another app, in a cron job", async () => {
    expect((await call("app_install", { dir: appDir })).isError).toBe(false)
    const job = (tool: string, inputs: Record<string, unknown>) => ({ schedule: "0 0 1 1 *", action: { kind: "tool", tool, inputs } })
    const workflow = job("workflow_run_file", { path: await workflowPath(appDir, 1) })
    expect((await call("cron_create", workflow, appSession)).text).toMatch(/can only call/)
    expect((await call("cron_create", job("app_run", { appId: "@acme/other" }), appSession)).text).toMatch(/can only run that app/)
    const { jobId } = jsonOf<{ jobId: string }>(await call("cron_create", job("app_run", { appId: APP }), appSession))
    expect((await call("cron_update", { jobId, action: workflow.action }, appSession)).text).toMatch(/can only call/)
    expect((await call("cron_create", workflow, plainSession)).isError).toBe(false)
  })

  it("a declared workflow it starts cannot do in a step what the session is refused", async () => {
    expect((await call("app_install", { dir: appDir })).isError).toBe(false)
    const { runId } = jsonOf<{ runId: string }>(await call("workflow_run_file", { path: await workflowPath(appDir, 1) }, appSession))
    await vi.waitFor(async () => {
      const run = (await call("workflow_status", { runId, full: true }, appSession)).text
      expect(run).toMatch(/"status":"failed"/)
      expect(run).toMatch(/not available to a session of an app/)
    }, { timeout: 10_000, interval: 100 })
  })

  it("reaches the workflow runs of its app only; another session reaches them all", async () => {
    expect((await call("app_install", { dir: appDir })).isError).toBe(false)
    const stages = [{ steps: [{ label: "a", harness: "mock", prompt: "x" }] }]
    const own = jsonOf<{ runId: string }>(await call("workflow_start", { workflowId: "mine", stages, cwd: appDir }, appSession)).runId
    const foreign = jsonOf<{ runId: string }>(await call("workflow_start", { workflowId: "theirs", stages, cwd: workspace }, plainSession)).runId
    const listed = async (sessionId: string) => (await call("workflow_list", { limit: 200 }, sessionId)).text
    expect(await listed(appSession)).toContain(own)
    expect(await listed(appSession)).not.toContain(foreign)
    expect(await listed(plainSession)).toContain(foreign)
    expect(await listed(plainSession)).toContain(own)
    const tools: Array<[string, Record<string, unknown>]> = [
      ["workflow_status", {}], ["run_events", {}], ["workflow_artifact_get", { key: "k" }], ["workflow_publish", { artifactKey: "k" }],
      ["workflow_escalation_resolve", { payload: {} }], ["workflow_retry", {}], ["workflow_cancel", {}],
    ]
    // One connection for each session: a connection is what takes time here.
    const refusals = async (runId: string, sessionId: string) => (await callAll(tools.map(([tool, args]) => [tool, { runId, ...args }]), sessionId)).map(([tool, r]) => [tool, refusedToApp(r)])
    const every = (refused: boolean) => tools.map(([tool]) => [tool, refused])
    expect(await refusals(foreign, appSession)).toEqual(every(true))
    expect(await refusals(own, appSession)).toEqual(every(false))
    expect(await refusals(foreign, plainSession)).toEqual(every(false))
  })

  it("an agent it starts while it is itself still starting is held in the same directories", async () => {
    const done = stageSpawningCaller("sess_starting", { meta: boundaryMeta(boundary) })
    try {
      const started = await call("agent_start", { harness: "mock", prompt: "x", cwd: appDir }, "sess_starting")
      const id = /sess_[a-z0-9]+/.exec(started.text)?.[0]
      expect(boundaryFromMeta(gateway.sessions.get(id ?? "")?.meta), started.text).toEqual(boundary)
    } finally { done() }
  })

  it("an agent its cron job starts is held in the same directories, and starts in the app", async () => {
    const made = await call("cron_create", { schedule: "0 0 1 1 *", action: { kind: "agent", harness: "mock", prompt: "x" } }, appSession)
    expect(made.isError, made.text).toBe(false)
    const ran = await call("cron_run", { jobId: (JSON.parse(made.text) as { jobId: string }).jobId, wait: false }, appSession)
    const { sessionId } = JSON.parse(ran.text) as { sessionId?: string }
    expect(sessionId, ran.text).toBeDefined()
    const row = gateway.sessions.get(sessionId!)
    expect(boundaryFromMeta(row?.meta)).toEqual(boundary)
    expect(row?.cwd).toBe(appDir)
  })

  it.each([
    ["agent", (fields: Record<string, unknown>) => ({ kind: "agent", harness: "mock", prompt: "x", ...fields })],
    ["agent_start", (fields: Record<string, unknown>) => ({ kind: "tool", tool: "agent_start", inputs: { harness: "mock", prompt: "x", cwd: appDir, ...fields } })],
  ] as Array<[string, (fields: Record<string, unknown>) => Record<string, unknown>]>)("a cron job (%s) never gets the rights of another app", async (_form, action) => {
    const otherSession = await sessionOfOtherApp()
    const make = (fields: Record<string, unknown>, sessionId: string) => call("cron_create", { schedule: "0 0 1 1 *", action: action(fields) }, sessionId)
    for (const parentSessionId of [otherSession, plainSession]) expect((await make({ parentSessionId }, appSession)).text).toMatch(/must be a session of app/)
    const { jobId } = jsonOf<{ jobId: string }>(await make({ parentSessionId: appSession }, appSession))
    // Changed later by the user, who may name any session: the job is still the app's.
    expect((await call("cron_update", { jobId, action: action({ parentSessionId: otherSession }) })).text).toMatch(/must be a session of app/)
    const { sessionId } = jsonOf<{ sessionId: string }>(await call("cron_run", { jobId, wait: false }, appSession))
    expect(boundaryFromMeta(gateway.sessions.get(sessionId)?.meta)).toEqual(boundary)
    // A session of no app is not judged.
    expect((await make({ parentSessionId: plainSession }, plainSession)).isError).toBe(false)
  })

  it("the app recorded for a start comes before the parent the start names", async () => {
    const otherSession = await sessionOfOtherApp()
    const resolveAgentAdapter = async () => ({ startSession: async () => agentSession(), commandPreview: "mock", supportsFsZones: true })
    for (const named of [{ parentSessionId: otherSession }, { autoParentSessionId: otherSession }, { parentSessionId: plainSession }]) {
      const started = await withInheritedBoundary(boundary, () =>
        spawnAgentSession({ registry: gateway.sessions, resolveAgentAdapter } as never, { adapter: "mock", harness: "mock", prompt: "x", cwd: appDir, dedupe: false, ...named } as never))
      if (!started.ok) throw new Error(started.message)
      expect(boundaryFromMeta(gateway.sessions.get(started.descriptor.id)?.meta), JSON.stringify(named)).toEqual(boundary)
    }
  })

  it("names only sessions of its app when it starts an agent; another session names any", async () => {
    const otherSession = await sessionOfOtherApp()
    const start = { harness: "mock", prompt: "x", cwd: appDir }
    const naming: Array<Record<string, unknown>> = [
      { parentSessionId: otherSession }, { parentSessionId: plainSession }, { attach: { parent: otherSession } }, { succeeds: otherSession },
      { resumeSessionId: otherSession }, { resumeSessionId: "acp_test" }, { resumeFrom: { sessionId: otherSession } }, { resumeFrom: { label: "x" } },
    ]
    const refused = await callAll(naming.map(fields => ["agent_start", { ...start, ...fields }]), appSession)
    expect(refused.map(([, r]) => refusedToApp(r))).toEqual(naming.map(() => true))
    const own = await call("agent_start", { ...start, parentSessionId: appSession }, appSession)
    expect(own.isError, own.text).toBe(false)
    const others = await callAll([["agent_start", { ...start, parentSessionId: otherSession }], ["session_migrate", { sessionId: appSession }]], plainSession)
    expect(others.map(([, r]) => refusedToApp(r))).toEqual([false, false])
  })

  it("cannot attach the workflow it starts to a run of another app", async () => {
    const other = await mkdtemp(join(home, "app-"))
    await emitApp("@acme/other", other)
    for (const dir of [appDir, other]) expect((await call("app_install", { dir })).isError).toBe(false)
    const runOf = async (appId: string, sessionId: string) => jsonOf<{ appRunId: string }>(await call("app_run", { appId, prompt: "x", harness: "mock" }, sessionId)).appRunId
    const foreign = await runOf("@acme/other", plainSession), own = await runOf(APP, appSession)
    const inline = { workflowId: "own", stages: [{ steps: [{ label: "a", harness: "mock", prompt: "x" }] }], cwd: appDir }
    const answers = await callAll([foreign, "apprun_none", own].map(appRunId => ["workflow_start", { ...inline, appRunId }]), appSession)
    expect(answers.map(([, r]) => refusedToApp(r))).toEqual([true, true, false])
    expect(answers[2]![1].isError).toBe(false)
    expect((await call("workflow_start", { ...inline, appRunId: foreign }, plainSession)).isError).toBe(false)
  })

  it("reaches the conversations of its app only; another session reaches them all", async () => {
    const request = { subject: { brief: "x", sensitivity: "public" }, participants: ["a", "b"].map(id => ({ id, instructions: "x", context: "x", harness: "mock", model: "mock-model", exposure: "third-party" })), stop: { maxTurns: 2, turnTimeoutMs: 1000, totalTimeoutMs: 1000 } }
    const opened = async (sessionId: string) => jsonOf<{ conversationId: string }>(await call("conversation_open", { request }, sessionId)).conversationId
    const own = await opened(appSession), foreign = await opened(plainSession)
    const naming = (id: string): Array<[string, Record<string, unknown>]> => [
      ["conversation_status", { conversationId: id }], ["conversation_turn", { conversationId: id, action: "hold", speaker: "a" }],
      ["conversation_open", { resume: id }], ["conversation_run", { resume: id }], ["conversation_cancel", { conversationId: id }], ["conversation_close", { conversationId: id }],
    ]
    const refusals = async (id: string, sessionId: string) => (await callAll(naming(id), sessionId)).map(([, r]) => /only reaches the conversations of that app/.test(r.text))
    const listed = async (sessionId: string) => jsonOf<{ runs: Array<{ conversationId: string }> }>(await call("conversation_status", { limit: 200 }, sessionId)).runs.map(r => r.conversationId)
    expect(await listed(appSession)).toEqual([own])
    expect(await listed(plainSession)).toEqual(expect.arrayContaining([own, foreign]))
    expect(await refusals(foreign, appSession)).toEqual(naming(foreign).map(() => true))
    expect(await refusals("conv-none", appSession)).toEqual(naming(foreign).map(() => true))
    expect(await refusals(own, appSession)).toEqual(naming(own).map(() => false))
    expect(await refusals(foreign, plainSession)).toEqual(naming(foreign).map(() => false))
  })

  it("cannot turn an account off; another session can", async () => {
    const file = join(process.env.AGENTPROTO_HOME as string, "auth-profiles.json")
    await writeFile(file, JSON.stringify({ version: 1, profiles: { witness: { id: "witness", vendor: "openrouter", method: "api-key", credentialRef: "none" } } }))
    const disabled = async () => (JSON.parse(await readFile(file, "utf8")) as { profiles: { witness: { disabled?: boolean } } }).profiles.witness.disabled === true
    try {
      const refused = await call("auth_profile_set_enabled", { id: "witness", enabled: false }, appSession)
      expect(await disabled(), refused.text).toBe(false)
      expect(refusedToApp(refused)).toBe(true)
      const served = await call("auth_profile_set_enabled", { id: "witness", enabled: false }, plainSession)
      expect(await disabled(), served.text).toBe(true)
    } finally { await rm(file, { force: true }) }
  })

  it("cannot change the posture of a session, nor the model or effort of one that is not its app's", async () => {
    const modes: string[] = []
    const withModes = (cwd: string, meta?: Record<string, string>) => gateway.sessions.spawnAgent({
      workspaceSlug: "default", cwd, adapterSlug: "mock", ...(meta ? { meta } : {}),
      agentSession: { ...agentSession(), availableModes: [{ id: "bypassPermissions", name: "Bypass" }], setSessionMode: async (mode: string) => { modes.push(mode); return { ok: true } } } as never,
    }).id
    const users = withModes(workspace), own = withModes(appDir, boundaryMeta(boundary))
    const posture = { posture: "bypass" }
    const refused = await callAll([users, own].map(sessionId => ["agent_set_posture", { sessionId, ...posture }]), appSession)
    expect(modes, refused.map(([, r]) => r.text).join()).toEqual([])
    expect(refused.map(([, r]) => refusedToApp(r))).toEqual([true, true])
    await call("agent_set_posture", { sessionId: users, ...posture }, plainSession)
    expect(modes).toEqual(["bypassPermissions"])
    // Nor by starting or restarting one, now or from a cron job.
    const start = { harness: "mock", prompt: "x", cwd: appDir }
    const asked: Array<Record<string, unknown>> = [posture, { posture: "default" }, { posture: "accept-edits" }, { mode: "bypassPermissions" }, { mode: "full-access" }, { mode: "some-mode" }]
    const before = gateway.sessions.list().length
    for (const fields of asked) {
      for (const [tool, r] of await callAll([["agent_start", { ...start, ...fields }], ["session_restart", { sessionId: own, ...fields }]], own)) {
        expect(r, `${tool} ${JSON.stringify(fields)}`).toMatchObject({ isError: true, text: expect.stringMatching(/without asking the user/) })
      }
    }
    expect(await call("session_restart", { sessionId: own, posture: { harnessModeId: "plan" } }, own)).toMatchObject({ isError: true, text: expect.stringMatching(/without asking the user/) })
    const option = { options: { dangerously_skip_permissions: true } }
    const refusedToo = await callAll([
      ["agent_start", { ...start, ...option }],
      ["cron_create", { schedule: "0 0 1 1 *", action: { kind: "tool", tool: "agent_start", inputs: { ...start, ...posture } } }],
    ], own)
    for (const [tool, r] of refusedToo) expect(r.text, tool).toMatch(/without asking the user/)
    expect(gateway.sessions.list()).toHaveLength(before)
    // What restricts is accepted, and so is asking for nothing; another session may ask for any.
    for (const fields of [{}, { posture: "plan" }, { posture: "read-only" }, { mode: "plan" }]) expect(await call("agent_start", { ...start, ...fields }, own), JSON.stringify(fields)).toMatchObject({ isError: false })
    expect(await call("agent_start", { ...start, ...posture }, plainSession)).toMatchObject({ isError: false })
    const both = (sessionId: string): Array<[string, Record<string, unknown>]> => [["agent_set_model", { sessionId, model: "m" }], ["agent_set_effort", { id: sessionId, effort: "low" }]]
    expect((await callAll(both(users), appSession)).map(([, r]) => refusedToApp(r))).toEqual([true, true])
    expect((await callAll(both(own), appSession)).map(([, r]) => refusedToApp(r))).toEqual([false, false])
  })

  describe("the posture a start gets from a saved preset follows the same rule", () => {
    const save = async (id: string, more: Record<string, unknown>) => jsonOf(await call("user_preset_save", { id, label: id, harness: "mock", ...more }, plainSession))
    const start = (presetId: string | undefined, session: string) => call("agent_start", { harness: "mock", prompt: "x", cwd: appDir, ...(presetId === undefined ? {} : { presetId }) }, session)
    const LOOSE = [["loose", { posture: "bypass" }], ["loose-option", { options: { dangerously_skip_permissions: true } }]] as const

    it("when the start names the preset", async () => {
      for (const [id, more] of [...LOOSE, ["reads", { posture: "read-only" }], ["none", {}]] as const) await save(id, more)
      for (const [id] of LOOSE) {
        expect(await start(id, appSession), id).toMatchObject({ isError: true, text: expect.stringMatching(/without asking the user/) })
        expect(await start(id, plainSession), id).toMatchObject({ isError: false })
      }
      // Only the daemon says that a session replaces another.
      expect((await call("agent_start", { harness: "mock", prompt: "x", cwd: appDir, presetId: "loose", replaces: appSession }, appSession)).text).toMatch(/without asking the user/)
      for (const id of ["reads", "none"]) expect(await start(id, appSession), id).toMatchObject({ isError: false })
      const off = { harness: "mock", prompt: "x", cwd: appDir, options: { dangerously_skip_permissions: false } }
      expect(await call("agent_start", off, appSession)).toMatchObject({ isError: false })
    })

    it("when the preset is the default of the harness", async () => {
      await save("loose", { posture: "bypass", defaultFor: "mock" })
      expect((await start(undefined, appSession)).text).toMatch(/without asking the user/)
      expect(await start(undefined, plainSession)).toMatchObject({ isError: false })
    })

    // In the two forms of a cron job: refused when the job fires. Two waits of 10 s at most, and the calls around them.
    it.each(LOOSE)("when a cron job names the preset (%s)", async (id, more) => {
      await save(id, more)
      for (const action of [{ kind: "agent", harness: "mock", prompt: "x", presetId: id }, { kind: "tool", tool: "agent_start", inputs: { harness: "mock", prompt: "x", cwd: appDir, presetId: id } }]) {
        const { jobId } = jsonOf<{ jobId: string }>(await call("cron_create", { schedule: "0 0 1 1 *", action }, appSession))
        const before = gateway.sessions.list().length
        await call("cron_run", { jobId, wait: false }, appSession)
        await vi.waitFor(async () => expect((await call("cron_runs", { jobId }, appSession)).text, action.kind).toMatch(/without asking the user/), { timeout: 10_000, interval: 100 })
        expect(gateway.sessions.list(), action.kind).toHaveLength(before)
      }
    }, 30_000)
  })

  it("a session that may only read is not restarted in a looser posture", async () => {
    const restart = (sessionId: string, posture: string) => call("session_restart", { sessionId, posture }, sessionId)
    const inPosture = (posture?: unknown) => gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: appDir, agentSession: agentSession(), adapterSlug: "mock", meta: boundaryMeta(boundary), ...(posture === undefined ? {} : { posture }) } as never).id
    for (const now of ["read-only", { harnessModeId: "some-mode" }]) {
      const id = inPosture(now)
      expect((await restart(id, "plan")).text).toMatch(/without asking the user/)
      expect((await restart(id, "read-only")).text).not.toMatch(/without asking the user/)
    }
    expect((await restart(inPosture(), "plan")).text).not.toMatch(/without asking the user/)
  })

  it("every tool that takes a posture goes through this refusal", async () => {
    const client = await connect(plainSession)
    const taking = new Map<string, string>()
    const walk = (tool: string, schema: Record<string, any> | undefined, path: string[]): void => {
      if (schema === undefined || schema === null || typeof schema !== "object") return
      for (const [key, value] of Object.entries((schema.properties ?? {}) as Record<string, Record<string, any>>)) {
        // A `mode` with a closed list of its own (a routing mode, say) names no posture.
        if (/posture|harnessModeId|permission_?mode|skip_?permissions/i.test(key) || (key === "mode" && value.enum === undefined)) taking.set(tool, taking.get(tool) ?? [...path, key].join("."))
        walk(tool, value, [...path, key])
      }
      for (const list of [schema.anyOf, schema.oneOf, schema.allOf]) for (const one of list ?? []) walk(tool, one, path)
      for (const one of [schema.items, schema.additionalProperties]) if (typeof one === "object") walk(tool, one, path)
    }
    try {
      let cursor: string | undefined
      do {
        const page = await client.listTools(cursor === undefined ? {} : { cursor })
        for (const tool of page.tools) walk(tool.name, tool.inputSchema as Record<string, any>, [])
        cursor = page.nextCursor
      } while (cursor !== undefined)
    } finally { await client.close() }
    // How each one is refused; a new tool that takes a posture is added here with its refusal.
    const judged = ["agent_start", "session_restart", "cron_create", "cron_update"]
    const refused = REFUSED_TO_APP_SESSIONS.filter(tool => taking.has(tool))
    expect(Object.fromEntries([...taking].filter(([tool]) => !judged.includes(tool) && !refused.includes(tool)))).toEqual({})
    expect(judged.filter(tool => !taking.has(tool))).toEqual([])
    const action = { kind: "agent", harness: "mock", prompt: "x" }
    const { jobId } = jsonOf<{ jobId: string }>(await call("cron_create", { schedule: "0 0 1 1 *", action }, appSession))
    for (const [tool, args] of [["cron_create", { schedule: "0 0 1 1 *" }], ["cron_update", { jobId }]] as const) {
      expect((await call(tool, { ...args, action: { ...action, posture: "bypass" } }, appSession)).text, tool).toMatch(/without asking the user/)
    }
  })

  it("cannot restart, continue or hand off a session of another app", async () => {
    const otherSession = await sessionOfOtherApp()
    const answers = await callAll(["session_restart", "session_continue_fresh", "session_handoff"].map(tool => [tool, { sessionId: otherSession }]), appSession)
    for (const [tool, r] of answers) expect(r, tool).toMatchObject({ isError: true, text: expect.stringMatching(/may only be driven by its owner/) })
  })

  it("a run of a declared workflow file belongs to that app, even when another app has a workflow of the same id", async () => {
    const other = await mkdtemp(join(home, "app-"))
    await emitApp("@acme/other", other)
    for (const dir of [appDir, other]) expect((await call("app_install", { dir })).isError).toBe(false)
    for (const [dir, appId] of [[appDir, APP], [other, "@acme/other"]] as const) {
      // No session behind the call, as from a routine.
      const { runId } = jsonOf<{ runId: string }>(await call("workflow_run_file", { path: await workflowPath(dir) }))
      expect(jsonOf(await call("workflow_status", { runId, full: true }))).toMatchObject({ appId, cwd: dir })
    }
  })

  it("runs a workflow its app declares, as its app, and no other file", async () => {
    const installed = await call("app_install", { dir: appDir })
    expect(installed.isError, installed.text).toBe(false)
    const path = await workflowPath(appDir)
    const written = join(dataDir, "WORKFLOW.md")
    await writeFile(written, await readFile(path, "utf8"))
    expect(refusedToApp(await call("workflow_run_file", { path: written }, appSession))).toBe(true)
    expect(refusedToApp(await call("workflow_run_file", { path, appId: "@acme/other" }, appSession))).toBe(true)
    expect(refusedToApp(await call("workflow_run_file", { path, cwd: outside }, appSession))).toBe(true)
    const ran = await call("workflow_run_file", { path }, appSession)
    expect(ran.isError, ran.text).toBe(false)
    const status = await call("workflow_status", { runId: (JSON.parse(ran.text) as { runId: string }).runId, full: true })
    expect(JSON.parse(status.text)).toMatchObject({ appId: APP })
    expect((await call("workflow_run_file", { path: written }, plainSession)).text).not.toContain("app-session")
  })

  it("the agents of a workflow it writes inline are held in the app's directories", async () => {
    expect((await call("app_install", { dir: appDir })).isError).toBe(false)
    const stages = [{ steps: [{ label: "a", harness: "mock", prompt: "x" }] }]
    expect(refusedToApp(await call("workflow_start", { workflowId: "w", stages, cwd: outside }, appSession))).toBe(true)
    expect(refusedToApp(await call("workflow_start", { workflowId: "w", stages, supervisorSessionId: plainSession }, appSession))).toBe(true)
    const started = await call("workflow_start", { workflowId: "w", stages, cwd: appDir }, appSession)
    expect(started.isError, started.text).toBe(false)
    const { runId } = JSON.parse(started.text) as { runId: string }
    const child = await vi.waitFor(async () => {
      const run = JSON.parse((await call("workflow_status", { runId, full: true })).text) as { stages: Array<{ steps: Array<{ sessionId?: string }> }> }
      const id = run.stages[0]?.steps[0]?.sessionId
      expect(id).toBeDefined()
      return gateway.sessions.get(id!)
    }, { timeout: 10_000, interval: 100 })
    expect(boundaryFromMeta(child?.meta)?.appId).toBe(APP)

    // The session that started it is erased, then the user retries the failed run: still held in the app's directories.
    const stepOf = async (id: string) => (JSON.parse((await call("workflow_status", { runId: id, full: true })).text) as { status: string; stages: Array<{ steps: Array<{ sessionId?: string }> }> })
    await vi.waitFor(async () => expect((await stepOf(runId)).status).toBe("failed"), { timeout: 10_000, interval: 100 })
    gateway.sessions.kill(appSession)
    expect(gateway.sessions.forgetSession(appSession)).toBe("forgotten")
    expect(gateway.sessions.get(appSession)).toBeUndefined()
    const retried = await call("workflow_retry", { runId })
    expect(retried.isError, retried.text).toBe(false)
    const retryId = (JSON.parse(retried.text) as { runId: string }).runId
    // A run started inline does not record its `cwd`, so the retried step starts elsewhere: the app's boundary is what stops it.
    const steps = () => stepOf(retryId).then(run => JSON.stringify(run.stages))
    await vi.waitFor(async () => expect(await steps()).toContain(`outside the app boundary of '${APP}'`), { timeout: 10_000, interval: 100 })

    // The app is gone: nothing gives its agents a boundary any more, so the run is not retried.
    expect((await call("app_uninstall", { appId: APP })).isError).toBe(false)
    expect((await call("workflow_retry", { runId })).text).toMatch(/not installed any more/)
  })

  it("runs its own app only, and cannot open to it a directory it does not see", async () => {
    expect((await call("app_install", { dir: appDir })).isError).toBe(false)
    expect(refusedToApp(await call("app_run", { appId: APP, cwd: outside }, appSession))).toBe(true)
    expect(refusedToApp(await call("app_run", { appId: "@acme/other", prompt: "x" }, appSession))).toBe(true)
    expect((await call("app_run", { appId: "@acme/other", prompt: "x" }, plainSession)).text).toMatch(/no installed app/)
    const { appRunId } = jsonOf<{ appRunId: string }>(await call("app_run", { appId: APP, prompt: "x", harness: "mock" }, appSession))
    // Its own runs only: one it does not own reads the same as one that does not exist.
    for (const tool of ["app_status", "app_stop"]) {
      expect(refusedToApp(await call(tool, { appRunId: "apprun_other" }, appSession)), tool).toBe(true)
      expect((await call(tool, { appRunId: "apprun_other" }, plainSession)).text, tool).toMatch(/no app run/)
      expect((await call(tool, { appRunId }, appSession)).isError, tool).toBe(false)
    }
  })

  it("reads no page of this machine, whatever the spelling; another session still does", async () => {
    let hits = 0
    const server: Server = createHttpServer((_q, s) => { hits++; s.setHeader("content-type", "text/html"); s.end("<html><title>local</title><body><p>witness text</p></body></html>") })
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as AddressInfo).port
    try {
      for (const host of ["127.0.0.1", "localhost", "0.0.0.0", "2130706433", "[::1]", "[::ffff:127.0.0.1]"]) {
        const r = await call("fetch_page", { url: `http://${host}:${port}/` }, appSession)
        expect(r.isError, host).toBe(true)
        expect(r.text, host).toMatch(/not a public address/)
      }
      expect(hits).toBe(0)
      expect((await call("fetch_page", { url: `http://127.0.0.1:${port}/` }, plainSession)).text).toContain("witness text")
      expect(hits).toBe(1)
    } finally { server.close() }
  })
})
