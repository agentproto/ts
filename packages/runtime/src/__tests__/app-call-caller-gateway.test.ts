/**
 * The real daemon: `app_call` over `/mcp` with the call token header, the provider's workflow step run for the session behind the
 * token, and what the provider's own tool is told about the calling app. Real `createGateway`, isolated HOME, made-up apps.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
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
})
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

  it("tells it a declared caller as not proved, and tells an app that nobody called, whatever the daemon's environment holds, that no app did", async () => {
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
    // a run no app started: the variables are there and empty, not the daemon's own values
    const path = await workflowFileOf(providerDir)
    const started = await call("workflow_run_file", { path })
    expect(started.isError, started.text).toBe(false)
    expect(await recorded(out)).toMatchObject({ app: "", proved: "" })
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

