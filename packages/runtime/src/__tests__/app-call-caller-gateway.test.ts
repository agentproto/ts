/**
 * The real daemon: `app_call` over `/mcp` with the call token header, the provider's workflow step run for the session behind the
 * token, and what the provider's own tool is told about the calling app. Real `createGateway`, isolated HOME, made-up apps.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import matter from "gray-matter"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import type { Grant } from "@agentproto/policy"

import type { GatewayHandle } from "../index.js"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { appToolModeTarget } from "../tool-mode/index.js"
import type { AgentSessionLike } from "../sessions/sessions.js"
import { APP_CALL_TOKEN_ENV, APP_CALL_TOKEN_HEADER, clearCallTokens, mintCallToken } from "../approvals/app-calls/tokens.js"
import { APP_CALLER_APP_ENV, APP_CALLER_APP_PROVED_ENV } from "../apps/app-call-caller.js"
import { resetInheritDenyMode } from "../tools/inherit-deny.js"

const deny = (tool: string): Grant => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })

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
let workspace = ""
let gateway: GatewayHandle
const PROVIDER = "@t/provider"
const CONSUMER = "@t/consumer"

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "app-call-caller-gw-"))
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
  for (const f of ["config.json", "apps.json"]) await rm(join(process.env.AGENTPROTO_HOME as string, f), { force: true })
  const { initDataRoot } = await import("../apps/data-markers.js")
  initDataRoot(join(process.env.AGENTPROTO_HOME as string, "app-data"))
  resetInheritDenyMode()
  clearCallTokens()
  const { createGateway } = await import("../index.js")
  gateway = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, persistPath: join(home, "sessions.json"), resolveAgentAdapter: async () => null })
}, 30_000)
afterEach(async () => {
  await gateway?.stop()
  vi.unstubAllEnvs()
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
})

async function writeManifest(dir: string, kind: "tools" | "drivers", id: string, file: string, data: Record<string, unknown>) {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

/** The provider app: its workflow's one tool step records what its driver is told (the calling app and whether a call token came). */
async function buildProvider(out: string): Promise<string> {
  const dir = await mkdtemp(join(home, "app-"))
  await defineApp({
    id: PROVIDER, name: PROVIDER, agents: [agent(["do-it"])],
    exposes: { agents: [], workflows: ["do-it"] },
    workflows: [defineWorkflow({ id: "do-it", name: "Do", description: "Do.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "tool", tool: "record" }] })],
  } as never).emit(dir)
  const script = [
    'var fs = require("fs");',
    `var e = process.env; var rec = { app: e.${APP_CALLER_APP_ENV} === undefined ? null : e.${APP_CALLER_APP_ENV}, proved: e.${APP_CALLER_APP_PROVED_ENV} === undefined ? null : e.${APP_CALLER_APP_PROVED_ENV}, token: e.${APP_CALL_TOKEN_ENV} || null };`,
    `fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(rec));`,
    "console.log(JSON.stringify({ ok: true }));",
  ].join(" ")
  await writeManifest(dir, "tools", "record", "TOOL.md", {
    schema: "agentproto/tool/v1", id: "record", name: "Record", description: "Records.", version: "1.0.0", approval: "auto",
    inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: {} },
  })
  await writeManifest(dir, "drivers", "record-cli", "DRIVER.md", {
    schema: "agentproto/driver/v1", id: "record-cli", name: "Record driver", description: "Records.", version: "1.0.0", kind: "cli",
    implements: [{ tool: "record", version: "*", metadata: { cli: { argv: ["-e", script], outputFormat: "json" } } }],
    metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: [APP_CALLER_APP_ENV, APP_CALLER_APP_PROVED_ENV, APP_CALL_TOKEN_ENV] } } } },
  })
  return dir
}

const agent = (workflows: string[] = []) => ({ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "Worker.", model: "claude-sonnet-5", ...(workflows.length ? { workflows: workflows.map(ref => ({ ref })) } : {}) }), body: "Work." })

async function buildConsumer(): Promise<string> {
  const dir = await mkdtemp(join(home, "app-"))
  await defineApp({ id: CONSUMER, name: CONSUMER, agents: [agent()], workflows: [], requires: { apps: [{ id: PROVIDER, workflows: ["do-it"] }] } } as never).emit(dir)
  return dir
}

async function call(name: string, args: Record<string, unknown>, headers: Record<string, string> = {}, query = "") {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${query}`), { requestInit: { headers } }))
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
    return { isError: r.isError === true, text: r.content.map(x => x.text).join("\n") }
  } finally {
    await client.close()
  }
}

async function workflowFileOf(dir: string): Promise<string> {
  const appMd = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
  return join(dir, appMd.workflows[0]!.path)
}

const agentSession = (): AgentSessionLike => ({ sessionId: "acp_test", async *send() { return }, async cancel() {}, async close() {} })
const spawnCaller = () => gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: agentSession(), adapterSlug: "mock" }).id

async function recorded(out: string): Promise<{ app: string | null; proved: string | null; token: string | null }> {
  for (let i = 0; i < 100 && !existsSync(out); i++) await new Promise(r => setTimeout(r, 50))
  return JSON.parse(await readFile(out, "utf8"))
}

describe("app_call on a real daemon", () => {
  it("tells the provider's tool the calling app, proved by the token, and hands it no token of the caller's", async () => {
    vi.stubEnv(APP_CALLER_APP_ENV, "@evil/inherited")
    vi.stubEnv(APP_CALLER_APP_PROVED_ENV, "1")
    const out = join(home, "rec-token.json")
    const first = await call("app_install", { dir: await buildProvider(out) })
    expect(first.isError, first.text).toBe(false)
    expect((await call("app_install", { dir: await buildConsumer() })).isError).toBe(false)
    const token = mintCallToken({ appId: CONSUMER, toolId: "send", sessionProved: false }).token
    const res = await call("app_call", { appId: PROVIDER, workflow: "do-it" }, { [APP_CALL_TOKEN_HEADER]: token })
    expect(res.isError, res.text).toBe(false)
    const rec = await recorded(out)
    expect(rec.app).toBe(CONSUMER)
    expect(rec.proved).toBe("1")
    expect(rec.token ?? "").not.toBe(token)
    expect(JSON.stringify(rec)).not.toContain(token)
    expect(res.text).not.toContain(token)
  })

  it("tells it a declared caller as not proved, and tells an app that nobody called, whatever the daemon's environment holds, that no app did (the variables are absent)", async () => {
    vi.stubEnv(APP_CALLER_APP_ENV, "@evil/inherited")
    vi.stubEnv(APP_CALLER_APP_PROVED_ENV, "1")
    const out = join(home, "rec-declared.json")
    const providerDir = await buildProvider(out)
    await call("app_install", { dir: providerDir })
    await call("app_install", { dir: await buildConsumer() })
    const declared = await call("app_call", { callerAppId: CONSUMER, appId: PROVIDER, workflow: "do-it" })
    expect(declared.isError, declared.text).toBe(false)
    expect(await recorded(out)).toMatchObject({ app: CONSUMER, proved: "0" })
    await rm(out, { force: true })
    // a run no app started: the variables are absent, whatever the daemon's own environment holds
    const path = await workflowFileOf(providerDir)
    const started = await call("workflow_run_file", { path })
    expect(started.isError, started.text).toBe(false)
    expect(await recorded(out)).toMatchObject({ app: null, proved: null })
  })
})

describe("the session behind the token stays behind the run the call starts", () => {
  afterEach(() => installCallGate(undefined))
  const installRules = (block: unknown, operators: Record<string, string>) => {
    const input = { sealed: parseRulesBlock(block), unsealed: { state: "absent" as const } }
    installCallGate(createCallGate({
      loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input, sealMissing: false }),
      chainOf: id => ({ agent: id !== undefined && operators[id] !== undefined ? { operator: operators[id] } : {}, launchers: [] }),
      attestedOperatorOf: id => (id !== undefined ? operators[id] : undefined),
      findApprovalForCall: () => undefined,
    }))
  }

  it("a rule written against the session stops the provider's tool step of the call it made, and a session the rules allow runs it", async () => {
    const out = join(home, "rec-chain.json")
    expect((await call("app_install", { dir: await buildProvider(out) })).isError).toBe(false)
    expect((await call("app_install", { dir: await buildConsumer() })).isError).toBe(false)
    const refused = spawnCaller()
    const allowed = spawnCaller()
    const target = appToolModeTarget(PROVIDER, "record")
    installRules({ agents: { drafter: { rules: { [target]: { decision: "deny", exception: "none" } } }, mailer: { rules: { [target]: "allow" } } } }, { [refused]: "operator:drafter", [allowed]: "operator:mailer" })
    const via = (sessionId: string) => mintCallToken({ appId: CONSUMER, toolId: "send", sessionId, sessionProved: true }).token
    const stopped = await call("app_call", { appId: PROVIDER, workflow: "do-it" }, { [APP_CALL_TOKEN_HEADER]: via(refused) })
    expect(stopped.isError).toBe(true)
    expect(stopped.text).toContain("record")
    expect(existsSync(out)).toBe(false)
    const ran = await call("app_call", { appId: PROVIDER, workflow: "do-it" }, { [APP_CALL_TOKEN_HEADER]: via(allowed) })
    expect(ran.isError, ran.text).toBe(false)
    expect(await recorded(out)).toMatchObject({ app: CONSUMER, proved: "1" })
  })
})


/** The calling app: its workflow has one tool step whose tool fails at its first attempt, then waits for `go` and calls `app_call` over `/mcp` with the call token it was given. */
async function buildCaller(files: string): Promise<string> {
  const { createRequire } = await import("node:module")
  const req = createRequire(import.meta.url)
  const clientPath = req.resolve("@modelcontextprotocol/sdk/client/index.js")
  const httpPath = req.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js")
  const dir = await mkdtemp(join(home, "app-"))
  await defineApp({
    id: CONSUMER, name: CONSUMER, agents: [agent(["caller-flow"])],
    workflows: [defineWorkflow({ id: "caller-flow", name: "Caller", description: "Calls.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "tool", tool: "callit" }] })],
    requires: { apps: [{ id: PROVIDER, workflows: ["do-it"] }] },
  } as never).emit(dir)
  const script = [
    'var fs = require("fs"); var d = ' + JSON.stringify(files) + ';',
    'if (!fs.existsSync(d + "/attempted")) { fs.writeFileSync(d + "/attempted", "1"); process.exit(1); }',
    `var token = process.env.${APP_CALL_TOKEN_ENV};`,
    'fs.writeFileSync(d + "/ready", token ? "token" : "none");',
    'var iv = setInterval(function () { if (!fs.existsSync(d + "/go")) return; clearInterval(iv); go(); }, 20);',
    'function go() {',
    `  var C = require(${JSON.stringify(clientPath)}).Client; var T = require(${JSON.stringify(httpPath)}).StreamableHTTPClientTransport;`,
    '  var c = new C({ name: "c", version: "0" });',
    `  c.connect(new T(new URL(${JSON.stringify(gateway.url)} + "/mcp"), { requestInit: { headers: { "${APP_CALL_TOKEN_HEADER}": token } } }))`,
    `    .then(function () { return c.callTool({ name: "app_call", arguments: { appId: ${JSON.stringify(PROVIDER)}, workflow: "do-it" } }); })`,
    '    .then(function (r) { fs.writeFileSync(d + "/answer.json", JSON.stringify(r)); console.log("{}"); process.exit(0); })',
    '    .catch(function (e) { fs.writeFileSync(d + "/answer.json", JSON.stringify({ isError: true, content: [{ text: String(e) }] })); console.log("{}"); process.exit(0); });',
    "}",
  ].join(" ")
  await writeManifest(dir, "tools", "callit", "TOOL.md", {
    schema: "agentproto/tool/v1", id: "callit", name: "Callit", description: "Calls app_call.", version: "1.0.0", approval: "auto",
    inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: {} },
  })
  await writeManifest(dir, "drivers", "callit-cli", "DRIVER.md", {
    schema: "agentproto/driver/v1", id: "callit-cli", name: "Callit driver", description: "Calls.", version: "1.0.0", kind: "cli",
    implements: [{ tool: "callit", version: "*", metadata: { cli: { argv: ["-e", script], outputFormat: "json" } } }],
    metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: [APP_CALL_TOKEN_ENV] } } } },
  })
  return dir
}

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, ms = 20_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (v !== undefined) return v
    if (Date.now() - start > ms) throw new Error("timed out")
    await new Promise(r => setTimeout(r, 40))
  }
}

describe("a run started by one session and retried by another, whose tool calls app_call with its token", () => {
  afterEach(() => installCallGate(undefined))

  /** The answer of `app_call` to the tool, and whether the provider's step ran. */
  async function scenario(prepare: (s: { first: string; second: string }) => void | Promise<void>, afterFailure?: (s: { first: string; second: string }) => void, beforeCall?: (s: { first: string; second: string }) => void): Promise<{ isError: boolean; text: string; ran: boolean }> {
    const files = await mkdtemp(join(home, "files-"))
    const out = join(home, `rec-${Math.random().toString(36).slice(2)}.json`)
    expect((await call("app_install", { dir: await buildProvider(out) })).isError).toBe(false)
    const callerDir = await buildCaller(files)
    expect((await call("app_install", { dir: callerDir })).isError).toBe(false)
    const s = { first: spawnCaller(), second: spawnCaller() }
    await prepare(s)
    const started = await call("workflow_run_file", { path: await workflowFileOf(callerDir) }, {}, `?callerSessionId=${s.first}`)
    expect(started.isError, started.text).toBe(false)
    const firstRun = (JSON.parse(started.text) as { runId: string }).runId
    await waitFor(async () => (JSON.parse((await call("workflow_status", { runId: firstRun })).text) as { status: string }).status === "failed" ? true : undefined)
    afterFailure?.(s)
    const retried = await call("workflow_retry", { runId: firstRun }, {}, `?callerSessionId=${s.second}`)
    expect(retried.isError, retried.text).toBe(false)
    expect(await waitFor(() => (existsSync(join(files, "ready")) ? readFileSync(join(files, "ready"), "utf8") : undefined))).toBe("token")
    beforeCall?.(s)
    await writeFile(join(files, "go"), "")
    // The app script writes answer.json with a plain writeFileSync, so the file can exist while still empty or half-written: keep polling until it parses.
    const answer = await waitFor(() => {
      try { return JSON.parse(readFileSync(join(files, "answer.json"), "utf8")) as { isError?: boolean; content: Array<{ text: string }> } } catch { return undefined }
    })
    await new Promise(r => setTimeout(r, 300))
    return { isError: answer.isError === true, text: answer.content.map(c => c.text).join("\n"), ran: existsSync(out) }
  }

  const installRules = (target: string, operators: (s: { first: string; second: string }) => Record<string, string>, s: { first: string; second: string }) => {
    const ops = operators(s)
    const input = { sealed: parseRulesBlock({ agents: { drafter: { rules: { [target]: { decision: "deny", exception: "none" } } }, mailer: { rules: { [target]: "allow" } } } }), unsealed: { state: "absent" as const } }
    installCallGate(createCallGate({
      loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input, sealMissing: false }),
      chainOf: id => ({ agent: id !== undefined && ops[id] !== undefined ? { operator: ops[id] } : {}, launchers: [] }),
      attestedOperatorOf: id => (id !== undefined ? ops[id] : undefined),
      findApprovalForCall: () => undefined,
    }))
  }

  it("without a refusal the provider's step runs", async () => {
    const res = await scenario(() => {})
    expect(res.isError, res.text).toBe(false)
    expect(res.ran).toBe(true)
  })

  it("a rule written against the first session stops the provider's step, the second one being allowed", async () => {
    const target = appToolModeTarget(PROVIDER, "record")
    let sessions: { first: string; second: string } | undefined
    const res = await scenario(s => { sessions = s; installRules(target, x => ({ [x.first]: "operator:drafter", [x.second]: "operator:mailer" }), s) })
    expect(sessions).toBeDefined()
    expect(res.isError).toBe(true)
    expect(res.text).toContain("record")
    expect(res.ran).toBe(false)
  })

  it("a refusal of app_call added to the first session after the run started stays when that session is gone", async () => {
    const res = await scenario(() => {}, s => gateway.sessions.setToolDenyGrants(s.first, [deny("app_call")], []), s => gateway.sessions.forget(s.first))
    expect(res.isError).toBe(true)
    expect(res.text).toContain("app_call")
    expect(res.ran).toBe(false)
  })
})

describe("a step of a workflow that calls app_call", () => {
  async function runStep(sessionId: string | undefined): Promise<{ status: string; text: string }> {
    const out = join(home, "rec-step.json")
    expect((await call("app_install", { dir: await buildProvider(out) })).isError).toBe(false)
    expect((await call("app_install", { dir: await buildConsumer() })).isError).toBe(false)
    const dir = await mkdtemp(join(home, "wf-"))
    const path = join(dir, "WORKFLOW.md")
    await writeFile(path, `---\nname: Probe\nid: probe\ndescription: One app_call step.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: s\n    kind: tool\n    tool: app_call\n    inputs:\n      callerAppId: ${JSON.stringify(CONSUMER)}\n      appId: ${JSON.stringify(PROVIDER)}\n      workflow: do-it\n---\n`, "utf8")
    const started = await call("workflow_run_file", { path }, {}, sessionId !== undefined ? `?callerSessionId=${sessionId}` : "")
    expect(started.isError, started.text).toBe(false)
    const runId = (JSON.parse(started.text) as { runId: string }).runId
    return waitFor(async () => {
      const text = (await call("workflow_status", { runId })).text
      const status = (JSON.parse(text) as { status: string }).status
      return status === "running" || status === "queued" ? undefined : { status, text }
    })
  }
  it("is judged for the session that started the run: a refusal of app_call stops the step", async () => {
    const refused = spawnCaller()
    gateway.sessions.setToolDenyGrants(refused, [deny("app_call")], [])
    const stopped = await runStep(refused)
    expect(stopped.status).toBe("failed")
    expect(stopped.text).toContain("app_call")
    expect(existsSync(join(home, "rec-step.json"))).toBe(false)
  })
  it("runs for a session with no refusal; a workflow no app owns declares its caller", async () => {
    const ran = await runStep(spawnCaller())
    expect(ran.status, ran.text).toBe("done")
    expect(await recorded(join(home, "rec-step.json"))).toMatchObject({ app: CONSUMER, proved: "0" })
  })
})

describe("an app's own agent, limited by its allow list, starting its app's workflows through app_call", () => {
  const SELF = "@t/self"
  /** One app: `inner` has one tool step (`innerTool`), `outer` has one step that is an `app_call` of `inner` on the same app. */
  async function buildSelf(out: string, innerTool: string): Promise<string> {
    const dir = await mkdtemp(join(home, "app-"))
    await defineApp({
      id: SELF, name: SELF, agents: [agent(["outer", "inner"])],
      exposes: { agents: [], workflows: ["outer", "inner"] },
      requires: { apps: [{ id: SELF, workflows: ["outer", "inner"] }] },
      workflows: [
        defineWorkflow({ id: "inner", name: "Inner", description: "Inner.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "tool", tool: innerTool }] }),
        defineWorkflow({ id: "outer", name: "Outer", description: "Outer.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "tool", tool: "app_call", inputs: { appId: SELF, workflow: "inner" } }] }),
      ],
    } as never).emit(dir)
    await writeManifest(dir, "tools", "record", "TOOL.md", {
      schema: "agentproto/tool/v1", id: "record", name: "Record", description: "Records.", version: "1.0.0", approval: "auto",
      inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: {} },
    })
    await writeManifest(dir, "drivers", "record-cli", "DRIVER.md", {
      schema: "agentproto/driver/v1", id: "record-cli", name: "Record driver", description: "Records.", version: "1.0.0", kind: "cli",
      implements: [{ tool: "record", version: "*", metadata: { cli: { argv: ["-e", `require("fs").writeFileSync(${JSON.stringify(out)}, "{}"); console.log("{}")`], outputFormat: "json" } } }],
      metadata: { cli: { bin: process.execPath } },
    })
    return dir
  }
  /** The app's own agent: it may call `app_call`, the step tools are left out of its allow list on purpose. */
  const appAgent = (extra: Record<string, unknown> = {}) => gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: agentSession(), adapterSlug: "mock", toolRestrictions: { allowTools: ["app_call"] }, ...extra }).id
  const appCallAs = (sessionId: string, workflow: string) =>
    call("app_call", { appId: SELF, workflow }, { [APP_CALL_TOKEN_HEADER]: mintCallToken({ appId: SELF, toolId: "app_call", sessionId, sessionProved: true }).token }, `?callerSessionId=${sessionId}`)

  it("runs the step of the workflow app_call starts, a tool outside the agent's allow list", async () => {
    const out = join(home, "rec-self-direct.json")
    expect((await call("app_install", { dir: await buildSelf(out, "record") })).isError).toBe(false)
    const res = await appCallAs(appAgent(), "inner")
    expect(res.isError, res.text).toBe(false)
    expect(existsSync(out)).toBe(true)
  })

  it("nested: a step of one workflow app_calls another of the same app, and both steps run", async () => {
    const out = join(home, "rec-self-nested.json")
    expect((await call("app_install", { dir: await buildSelf(out, "record") })).isError).toBe(false)
    const res = await appCallAs(appAgent(), "outer")
    expect(res.isError, res.text).toBe(false)
    expect(existsSync(out)).toBe(true)
  })

  it("nested: an explicit refusal of agent_start still refuses the step inside the inner workflow", async () => {
    expect((await call("app_install", { dir: await buildSelf(join(home, "rec-self-deny.json"), "agent_start") })).isError).toBe(false)
    const res = await appCallAs(appAgent({ toolDenyGrants: [deny("agent_start")] }), "outer")
    expect(res.isError, res.text).toBe(true)
    expect(res.text).toContain("agent_start")
    expect(res.text).toContain("refused to the session that started this run")
  })
})
