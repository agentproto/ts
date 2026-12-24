/**
 * `app_setup_status` / `app_setup_run` and the setup state `app_list` shows,
 * on a fixture app with two steps: a choice and a check.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { performInstall, registerAppTools } from "../apps/tools.js"
import { registerAppSetupTools } from "../apps/setup/tools.js"
import { createAppRegistry } from "../apps/registry.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { resetAppDataPlan, setAppDataPlan } from "../apps/data-plan.js"
import { initDataRoot } from "../apps/data-markers.js"
import { HOST_CALLER } from "../permissions/caller-scope.js"

let root: string
let prevHome: string | undefined
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "app-setup-tools-"))
  prevHome = process.env["AGENTPROTO_HOME"]
  process.env["AGENTPROTO_HOME"] = join(root, "home")
})
afterEach(async () => {
  resetAppDataPlan()
  if (prevHome === undefined) delete process.env["AGENTPROTO_HOME"]
  else process.env["AGENTPROTO_HOME"] = prevHome
  await rm(root, { recursive: true, force: true })
})

/** The fixture app: a choice, then a check that reads a host tool. */
async function emitFixture(appDir: string): Promise<void> {
  await defineApp({
    id: "@example/demo-app",
    name: "Demo App",
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker.", model: "claude-sonnet-5" }), body: "Work." }],
    setup: [
      {
        id: "where",
        kind: "choice",
        prompt: "Where should work run?",
        options: [
          { value: "local", label: "Local" },
          { value: "cloud", label: "Cloud" },
        ],
        default: "local",
        persist: { answer: "host.kind" },
      },
      { id: "ping", kind: "check", check: { tool: { id: "daemon_health", expect: { ok: true } } } },
    ],
  }).emit(appDir)
}

/** `app_list` answers a bare array (or `{items}` once paginated). */
function rows(parsed: any): any[] {
  return Array.isArray(parsed) ? parsed : parsed.items
}

function json(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("no text content")
  return JSON.parse(text)
}

async function boot(opts: { checkOk?: () => boolean } = {}) {
  const appDir = join(root, "app")
  await emitFixture(appDir)
  initDataRoot(root)
  setAppDataPlan({ dataRoot: root })
  const appRegistry = createAppRegistry()
  const installed = await performInstall(appDir, appRegistry, async () => [], async () => null, {
    skipDaemonChecks: true,
    workspacesConfigPath: join(root, "workspaces.json"),
  })
  expect(installed.ok).toBe(true)
  const server = new McpServer({ name: "app-setup-test", version: "0" })
  registerAppTools(server, {
    registry: createSessionsRegistry({ persist: false }),
    listRegisteredToolIds: async () => [],
    appRegistry,
    resolveAgentAdapter: async () => null,
    workspacesConfigPath: join(root, "workspaces.json"),
  })
  let checkCalls = 0
  registerAppSetupTools(server, {
    appRegistry,
    callerScope: HOST_CALLER,
    dispatchTool: async () => {
      checkCalls++
      return { ok: opts.checkOk ? opts.checkOk() : true }
    },
  })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await server.connect(st)
  const client = new Client({ name: "app-setup-test-client", version: "0" })
  await client.connect(ct)
  return { client, checkCalls: () => checkCalls }
}

describe("app setup tools on a two-step app", () => {
  it("app_list shows required, the setup run makes it ready, and a second pass asks nothing", async () => {
    const { client, checkCalls } = await boot()
    const before = json(await client.callTool({ name: "app_list", arguments: {} }))
    expect(rows(before)[0].setup).toEqual({ state: "required", pending: ["where"], checks: 1 })

    const status = json(await client.callTool({ name: "app_setup_status", arguments: { appId: "@example/demo-app" } }))
    expect(status.state).toBe("required")
    expect(status.steps[0]).toMatchObject({ id: "where", status: "pending", needs: { type: "answer", default: "local" } })
    expect(status.steps[1]).toMatchObject({ id: "ping", status: "done", live: true })

    const first = json(await client.callTool({ name: "app_setup_run", arguments: { appId: "@example/demo-app", answers: { where: "cloud" } } }))
    expect(first.state).toBe("ready")
    expect(first.answers).toEqual({ "host.kind": "cloud" })
    expect(first.steps.map((s: { status: string; ran: boolean }) => [s.status, s.ran])).toEqual([["done", true], ["done", true]])

    const after = json(await client.callTool({ name: "app_list", arguments: {} }))
    expect(rows(after)[0].setup).toEqual({ state: "ready", pending: [], checks: 1 })

    const callsBefore = checkCalls()
    const second = json(await client.callTool({ name: "app_setup_run", arguments: { appId: "@example/demo-app" } }))
    expect(second.state).toBe("ready")
    expect(second.steps[0]).toMatchObject({ status: "done", ran: false, satisfiedBy: "ledger" })
    // the check is not replayed from the ledger, it is evaluated again
    expect(second.steps[1]).toMatchObject({ status: "done", ran: true, live: true })
    expect(checkCalls()).toBe(callsBefore + 1)
  })

  it("a failing check keeps the app from being ready and is surfaced as setup_failed", async () => {
    let ok = false
    const { client } = await boot({ checkOk: () => ok })
    const r = json(await client.callTool({ name: "app_setup_run", arguments: { appId: "@example/demo-app", yes: true } }))
    expect(r.state).toBe("required")
    expect(r.errors[0]).toMatchObject({ code: "setup_failed", stepId: "ping" })
    ok = true
    expect(json(await client.callTool({ name: "app_setup_run", arguments: { appId: "@example/demo-app" } })).state).toBe("ready")
  })

  it("refuses an unknown field, an unknown step id and an unknown app", async () => {
    const { client } = await boot()
    for (const args of [
      { appId: "@example/demo-app", surprise: true },
      { appId: "@example/demo-app", only: ["nope"] },
      { appId: "@example/demo-app", answers: { nope: "x" } },
      { appId: "@example/missing" },
    ]) {
      const res = (await client.callTool({ name: "app_setup_run", arguments: args })) as { isError?: boolean }
      expect(res.isError, JSON.stringify(args)).toBe(true)
    }
  })

  it("a check cannot call the setup tools or any tool outside the short check list", async () => {
    const appDir = join(root, "app2")
    await defineApp({
      id: "@example/loop-app",
      name: "Loop App",
      agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker.", model: "claude-sonnet-5" }), body: "Work." }],
      setup: [{ id: "self", kind: "check", check: { tool: { id: "app_setup_status", args: { appId: "@example/loop-app" } } } }],
    }).emit(appDir)
    initDataRoot(root)
    setAppDataPlan({ dataRoot: root })
    const appRegistry = createAppRegistry()
    await performInstall(appDir, appRegistry, async () => [], async () => null, { skipDaemonChecks: true, workspacesConfigPath: join(root, "workspaces.json") })
    const server = new McpServer({ name: "loop", version: "0" })
    let dispatched = 0
    registerAppSetupTools(server, { appRegistry, callerScope: HOST_CALLER, dispatchTool: async () => (dispatched++, { ok: true }) })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const client = new Client({ name: "loop-client", version: "0" })
    await client.connect(ct)
    const r = json(await client.callTool({ name: "app_setup_status", arguments: { appId: "@example/loop-app" } }))
    expect(r.state).toBe("required")
    expect(r.errors[0]).toMatchObject({ code: "setup_failed", stepId: "self" })
    expect(dispatched).toBe(0)
  })

  it("an app without setup answers ready, and keeps the dryRun the caller asked for", async () => {
    const appDir = join(root, "app3")
    await defineApp({
      id: "@example/plain-app",
      name: "Plain App",
      agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker.", model: "claude-sonnet-5" }), body: "Work." }],
    }).emit(appDir)
    initDataRoot(root)
    setAppDataPlan({ dataRoot: root })
    const appRegistry = createAppRegistry()
    await performInstall(appDir, appRegistry, async () => [], async () => null, { skipDaemonChecks: true, workspacesConfigPath: join(root, "workspaces.json") })
    const server = new McpServer({ name: "plain", version: "0" })
    registerAppSetupTools(server, { appRegistry, callerScope: HOST_CALLER, dispatchTool: async () => ({ ok: true }) })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const client = new Client({ name: "plain-client", version: "0" })
    await client.connect(ct)
    const run = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { appId: "@example/plain-app", ...args } }).then(json)
    expect(await run("app_setup_run", { dryRun: true })).toMatchObject({ state: "ready", dryRun: true })
    expect(await run("app_setup_run", {})).toMatchObject({ state: "ready", dryRun: false })
    expect(await run("app_setup_status", {})).toMatchObject({ state: "ready", dryRun: true })
  })

  it("app_setup_status records nothing", async () => {
    const { client } = await boot()
    await client.callTool({ name: "app_setup_status", arguments: { appId: "@example/demo-app" } })
    const list = json(await client.callTool({ name: "app_list", arguments: {} }))
    expect(rows(list)[0].setup.state).toBe("required")
  })
})
