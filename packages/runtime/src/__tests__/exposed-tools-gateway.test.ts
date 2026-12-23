/**
 * PR2 of docs/design/exposes-tools-contract.md on the real gateway: an app's
 * `exposes.tools` become `<prefix>_<name>` MCP tools right after `app_install`
 * (no restart), with the per-agent opt-in for write/approve, the AGENT deny
 * grants winning, the install-time prefix refusal and the
 * `defaults.apps.exposedTools` kill-switch. Real `createGateway`, isolated HOME.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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

import type { GatewayHandle } from "../index.js"
import type { AgentSessionLike } from "../sessions/sessions.js"
import { DAEMON_TOOL_NAMES } from "../tools/daemon-tool-names.generated.js"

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

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "exposed-tools-gateway-"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
})
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

beforeEach(async () => {
  workspace = await mkdtemp(join(home, "ws-"))
  await rm(join(process.env.AGENTPROTO_HOME as string, "config.json"), { force: true })
  await rm(join(process.env.AGENTPROTO_HOME as string, "apps.json"), { force: true })
  // AIP-53 markers: the installed apps resolve their data dir on the data
  // plan's default root (under this suite's stubbed $HOME); initialize it
  // (as an operator does once per host) so the availability guard serves
  // them through the exposed-tool routes.
  const { initDataRoot } = await import("../apps/data-markers.js")
  initDataRoot(join(process.env.AGENTPROTO_HOME as string, "app-data"))
  const { createGateway } = await import("../index.js")
  gateway = await createGateway({
    workspace,
    specs: [],
    port: await freePort(),
    boot: false,
    persist: false,
    persistPath: join(home, "sessions.json"),
  })
})
afterEach(async () => {
  await gateway.stop()
})

async function writeManifest(dir: string, kind: "tools" | "drivers", id: string, file: string, data: Record<string, unknown>) {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

/** An installable app exposing `<prefix>_list` (read) and `<prefix>_leads_upsert` (write), each backed by a node driver. */
async function buildApp(opts: { id: string; prefix: string }): Promise<string> {
  const dir = await mkdtemp(join(home, "app-"))
  const listId = `${opts.prefix}.list`
  const upsertId = `${opts.prefix}.leads.upsert`
  await defineApp({
    id: opts.id,
    name: opts.id,
    agents: [
      {
        agent: defineAgent({
          schema: "agent/v1",
          id: "worker",
          description: "Worker.",
          model: "claude-sonnet-5",
          workflows: [{ ref: "list-flow" }],
        }),
        body: "Work.",
      },
    ],
    workflows: [
      defineWorkflow({
        id: "list-flow",
        name: "List",
        description: "Lists.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [{ id: "s", kind: "tool", tool: listId }],
      }),
    ],
  }).emit(dir)
  const appMd = join(dir, ".agentproto", "APP.md")
  const exposesYaml = [
    "exposes:",
    `  prefix: ${opts.prefix}`,
    "  tools:",
    `    - { id: ${listId}, access: read, description: "List the leads." }`,
    `    - { id: ${upsertId}, access: write, description: "Create or update a lead." }`,
  ].join("\n")
  await writeFile(appMd, (await readFile(appMd, "utf8")).replace(/^---\n/, `---\n${exposesYaml}\n`), "utf8")

  for (const [id, label] of [
    [listId, "listed"],
    [upsertId, "upserted"],
  ] as const) {
    await writeManifest(dir, "tools", id, "TOOL.md", {
      schema: "agentproto/tool/v1",
      id,
      name: id,
      description: `Tool ${id}.`,
      version: "1.0.0",
      inputs: { type: "object", properties: { q: { type: "string" } } },
      outputs: { type: "object", properties: {} },
      ...(id === upsertId ? { tags: ["mutator"] } : {}),
    })
    await writeManifest(dir, "drivers", `${id}-cli`, "DRIVER.md", {
      schema: "agentproto/driver/v1",
      id: `${id}-cli`,
      name: `${id} driver`,
      description: "node -e driver.",
      version: "1.0.0",
      kind: "cli",
      implements: [
        {
          tool: id,
          version: "*",
          metadata: {
            cli: {
              argv: ["-e", `console.log(JSON.stringify({ ${label}: true, q: process.argv[1] }))`, "${input.q}"],
              outputFormat: "json",
            },
          },
        },
      ],
      metadata: { cli: { bin: process.execPath } },
    })
  }
  return dir
}

async function withClient<T>(callerId: string | undefined, fn: (c: Client) => Promise<T>): Promise<T> {
  const url = new URL(`${gateway.url}/mcp${callerId !== undefined ? `?callerSessionId=${encodeURIComponent(callerId)}` : ""}`)
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(url))
  try {
    return await fn(client)
  } finally {
    await client.close()
  }
}

const listTools = (callerId?: string) =>
  withClient(callerId, async c => (await c.listTools()).tools.map(t => t.name))

async function call(callerId: string | undefined, name: string, args: Record<string, unknown> = {}) {
  return withClient(callerId, async c => {
    const r = (await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
    return { isError: r.isError === true, text: r.content.map(x => x.text).join("\n") }
  })
}

const install = (dir: string) => call(undefined, "app_install", { dir })

async function toolCallRoute(appId: string, tool: string, callerId?: string, query = "") {
  const res = await fetch(`${gateway.url}/apps/${encodeURIComponent(appId)}/tool-call${query}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(callerId !== undefined ? { "x-agentproto-caller-session-id": callerId } : {}),
    },
    body: JSON.stringify({ tool, args: { q: "z" } }),
  })
  const body = (await res.json()) as { content: Array<{ text: string }>; isError?: boolean }
  return { status: res.status, isError: body.isError === true, text: body.content.map(c => c.text).join("\n") }
}

/** A consumer app with one agent and `requires.apps`, returning its dir and the agent's AGENT.md path. */
async function buildConsumer(id: string, apps: unknown[]): Promise<{ dir: string; agentPath: string }> {
  const dir = await mkdtemp(join(home, "consumer-"))
  await defineApp({
    id,
    name: id,
    version: "1.0.0",
    agents: [
      {
        agent: defineAgent({ schema: "agent/v1", id: "scout", description: "Scout.", model: "claude-sonnet-5" }),
        body: "Scout.",
      },
    ],
    requires: { apps: apps as never },
  }).emit(dir)
  const appMd = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as {
    agents: Array<{ path: string }>
  }
  return { dir, agentPath: join(dir, appMd.agents[0]!.path) }
}

const appList = async () =>
  JSON.parse((await call(undefined, "app_list", { full: true })).text) as Array<{
    appId: string
    unmetRequires?: unknown
  }>

async function setMode(mode: string): Promise<void> {
  await mkdir(process.env.AGENTPROTO_HOME as string, { recursive: true })
  await writeFile(join(process.env.AGENTPROTO_HOME as string, "config.json"), JSON.stringify({ defaults: { apps: { exposedTools: mode } } }))
}

function spawnCaller(extra: Record<string, unknown> = {}): string {
  const agentSession = (): AgentSessionLike =>
    ({ sessionId: "acp", async *send() {}, async cancel() {}, async close() {} }) as AgentSessionLike
  return gateway.sessions.spawnAgent({
    workspaceSlug: "default",
    cwd: workspace,
    agentSession: agentSession(),
    adapterSlug: "mock",
    ...extra,
  }).id
}

describe("exposes.tools on the /mcp gateway", () => {
  it("lists the read tool right after app_install, with no restart, and runs it through the bundled driver", async () => {
    expect(await listTools()).not.toContain("crm_list")
    const res = await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    expect(res.isError, res.text).toBe(false)

    expect(await listTools()).toContain("crm_list")
    const out = await call(undefined, "crm_list", { q: "acme" })
    expect(out.isError, out.text).toBe(false)
    expect(JSON.parse(out.text)).toEqual({ listed: true, q: "acme" })
  })

  it("hides a write tool from a caller without opt-in and shows it to a caller that opted in", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const plain = spawnCaller()
    const optedIn = spawnCaller({ exposedToolOptIn: ["crm_leads_upsert"] })
    const otherName = spawnCaller({ exposedToolOptIn: ["crm_list"] })

    expect(await listTools()).not.toContain("crm_leads_upsert")
    expect(await listTools(plain)).not.toContain("crm_leads_upsert")
    expect(await listTools(plain)).toContain("crm_list")
    expect(await listTools(optedIn)).toContain("crm_leads_upsert")
    expect(await listTools(otherName)).not.toContain("crm_leads_upsert")

    const out = await call(optedIn, "crm_leads_upsert", { q: "x" })
    expect(out.isError, out.text).toBe(false)
    expect(JSON.parse(out.text)).toEqual({ upserted: true, q: "x" })
  })

  it("a deny grant blocks the call even for an opted-in caller (the tools go through the deny gate)", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const denied = spawnCaller({
      exposedToolOptIn: ["crm_leads_upsert"],
      toolDenyGrants: [
        { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/crm_list" }] },
        { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/crm_leads_upsert" }] },
      ],
    })
    for (const name of ["crm_list", "crm_leads_upsert"]) {
      const res = await call(denied, name, { q: "x" })
      expect(res.isError).toBe(true)
      expect(res.text).toContain("tool_denied")
    }
    expect((await call(undefined, "crm_list", { q: "x" })).isError).toBe(false)
  })

  it("?denyTools removes an exposed tool from the list", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const url = new URL(`${gateway.url}/mcp?denyTools=crm_list`)
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(url))
    try {
      expect((await client.listTools()).tools.map(t => t.name)).not.toContain("crm_list")
    } finally {
      await client.close()
    }
  })

  it("refuses a second app that claims an installed prefix; reinstalling the same appId is fine", async () => {
    expect((await install(await buildApp({ id: "@test/crm", prefix: "crm" }))).isError).toBe(false)

    const clash = await install(await buildApp({ id: "@test/other", prefix: "crm" }))
    expect(clash.isError).toBe(true)
    expect(clash.text).toContain("exposed-prefix-taken")

    const again = await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    expect(again.isError, again.text).toBe(false)
  })

  it("refuses at install a prefix that is the first segment of a daemon tool", async () => {
    const res = await install(await buildApp({ id: "@test/sess", prefix: "session" }))
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/reserved/)
  })

  it("defaults.apps.exposedTools: off hides everything, all shows write to a caller with no opt-in", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const plain = spawnCaller()

    await setMode("off")
    expect(await listTools(plain)).not.toContain("crm_list")

    await setMode("all")
    const names = await listTools(plain)
    expect(names).toContain("crm_list")
    expect(names).toContain("crm_leads_upsert")

    await setMode("read")
    expect(await listTools(plain)).not.toContain("crm_leads_upsert")
  })

  it("POST /apps/:appId/tool-call serves an exposed id that is not in ui.tools, under the same kill-switch", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const caller = spawnCaller()

    const read = await toolCallRoute("@test/crm", "crm.list")
    expect(read.isError, read.text).toBe(false)
    expect(JSON.parse(read.text)).toEqual({ listed: true, q: "z" })

    await setMode("read")
    const writeInRead = await toolCallRoute("@test/crm", "crm.leads.upsert", caller)
    expect(writeInRead.isError).toBe(true)
    expect(writeInRead.text).toContain("does not opt in")

    await setMode("all")
    expect(JSON.parse((await toolCallRoute("@test/crm", "crm.leads.upsert", caller)).text)).toEqual({
      upserted: true,
      q: "z",
    })

    await setMode("off")
    expect((await toolCallRoute("@test/crm", "crm.list")).isError).toBe(true)
  })

  it("POST /apps/:appId/tool-call refuses a write exposed tool without a caller session or without an opt-in; a read still works", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const plain = spawnCaller()
    const optedIn = spawnCaller({ exposedToolOptIn: ["crm_leads_upsert"] })

    const anonymous = await toolCallRoute("@test/crm", "crm.leads.upsert")
    expect(anonymous.isError).toBe(true)
    expect(anonymous.text).toContain("needs a caller session")

    const noOptIn = await toolCallRoute("@test/crm", "crm.leads.upsert", plain)
    expect(noOptIn.isError).toBe(true)
    expect(noOptIn.text).toContain("does not opt in")

    const ok = await toolCallRoute("@test/crm", "crm.leads.upsert", optedIn)
    expect(ok.isError, ok.text).toBe(false)
    expect(JSON.parse(ok.text)).toEqual({ upserted: true, q: "z" })

    // Even mode `all` does not open a write tool to an anonymous request.
    await setMode("all")
    expect((await toolCallRoute("@test/crm", "crm.leads.upsert")).isError).toBe(true)

    expect(JSON.parse((await toolCallRoute("@test/crm", "crm.list")).text)).toEqual({ listed: true, q: "z" })
  })

  it("binds the local app tab to its verified session and preserves its tool access", async () => {
    vi.stubEnv("AGENTPROTO_OPERATOR_APPS", "@example/console")
    const app = await buildApp({ id: "@example/console", prefix: "console" })
    const manifest = join(app, ".agentproto", "APP.md")
    await writeFile(manifest, (await readFile(manifest, "utf8")).replace(/^---\n/, "---\nui:\n  path: .agentproto/fixture.html\n"))
    await writeFile(join(app, ".agentproto", "fixture.html"), "<html><head></head><body>Console</body></html>")
    const installed = await install(app)
    expect(installed.isError, installed.text).toBe(false)
    const caller = spawnCaller({ exposedToolOptIn: ["console_leads_upsert"] })
    const base = gateway.url
    const { mintSessionToken, revokeSessionTokens, SESSION_TOKEN_HEADER } = await import("../sessions/credentials.js")
    const { APP_OPERATOR_HEADER } = await import("../apps/app-operator.js")
    const credential = mintSessionToken(caller)
    const open = async () => {
      const client = new Client({ name: "app-operator-fixture", version: "0" }, { capabilities: {} })
      const url = new URL(`${base}/mcp?callerSessionId=${caller}&allowTools=app_ui_console,console_leads_upsert`)
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { [SESSION_TOKEN_HEADER]: credential } } }))
      try {
        return await client.callTool({ name: "app_ui_console", arguments: { view: "operator" } }) as { content: Array<{ text: string }> }
      } finally {
        await client.close()
      }
    }
    try {
      const anonymous = await call(caller, "app_ui_console", { view: "operator" })
      expect(JSON.parse(anonymous.text)).not.toHaveProperty("operatorUrl")
      const link = new URL(JSON.parse((await open()).content[0]!.text).operatorUrl)
      const token = new URLSearchParams(link.hash.slice(1)).get("operator")!
      const endpoint = `${base}/apps/@example/console`
      const headers = { origin: base, [APP_OPERATOR_HEADER]: token, "content-type": "application/json" }
      expect((await fetch(`${endpoint}/operator-session`, { method: "POST", headers })).status).toBe(200)
      expect((await fetch(`${endpoint}/operator-session`, { method: "POST", headers: { ...headers, origin: "https://unrelated.example" } })).status).toBe(403)
      const run = async (operator: boolean) => {
        const res = await fetch(`${endpoint}/tool-call?callerSessionId=${caller}`, {
          method: "POST", headers: operator ? headers : { origin: base, "content-type": "application/json" },
          body: JSON.stringify({ tool: "console.leads.upsert", args: { q: "demo" } }),
        })
        return await res.json() as { isError?: boolean; content: Array<{ text: string }> }
      }
      expect(await run(false)).toEqual({ error: "app_operator_required" })
      const read = await fetch(`${endpoint}/tool-call`, {
        method: "POST", headers: { origin: base, "content-type": "application/json" },
        body: JSON.stringify({ tool: "console.list", args: { q: "demo" } }),
      })
      expect(read.status).toBe(200)
      const invalid = await fetch(`${endpoint}/tool-call`, {
        method: "POST", headers: { ...headers, [APP_OPERATOR_HEADER]: "invalid" },
        body: JSON.stringify({ tool: "console.list", args: { q: "demo" } }),
      })
      expect(invalid.status).toBe(403)
      expect(JSON.parse((await run(true)).content[0]!.text)).toEqual({ upserted: true, q: "demo" })
      await setMode("off")
      expect((await run(true)).isError).toBe(true)
    } finally {
      revokeSessionTokens(caller)
      vi.stubEnv("AGENTPROTO_OPERATOR_APPS", undefined)
    }
  })

  it("requires.apps[].tools grants a provider write tool to the consumer's own agents and to no other session", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const consumer = await buildConsumer("@test/pyg", [{ id: "@test/crm", tools: ["crm_leads_upsert"] }])
    const res = await install(consumer.dir)
    expect(res.isError, res.text).toBe(false)
    expect(JSON.parse(res.text).unmetRequires).toBeUndefined()

    const appAgent = spawnCaller({ meta: { appAgent: "@test/pyg" } })
    const fromManifest = spawnCaller({ meta: { agentManifestPath: consumer.agentPath } })
    const unrelated = spawnCaller()
    const otherApp = spawnCaller({ meta: { appAgent: "@test/crm" } })

    expect(await listTools(appAgent)).toContain("crm_leads_upsert")
    expect(await listTools(fromManifest)).toContain("crm_leads_upsert")
    expect(await listTools(unrelated)).not.toContain("crm_leads_upsert")
    expect(await listTools(otherApp)).not.toContain("crm_leads_upsert")
    expect(await listTools()).not.toContain("crm_leads_upsert")

    const out = await call(appAgent, "crm_leads_upsert", { q: "g" })
    expect(out.isError, out.text).toBe(false)
    expect(JSON.parse(out.text)).toEqual({ upserted: true, q: "g" })

    // The REST twin honours the same grant, and nothing for another session.
    expect((await toolCallRoute("@test/crm", "crm.leads.upsert", appAgent)).isError).toBe(false)
    expect((await toolCallRoute("@test/crm", "crm.leads.upsert", unrelated)).isError).toBe(true)

    // The operator's off setting wins over a grant.
    await setMode("off")
    expect(await listTools(appAgent)).not.toContain("crm_leads_upsert")
  }, 15_000)

  it("a deny grant wins over a requires.apps grant", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const consumer = await buildConsumer("@test/pyg", [{ id: "@test/crm", tools: ["crm_leads_upsert"] }])
    await install(consumer.dir)
    const denied = spawnCaller({
      meta: { appAgent: "@test/pyg" },
      toolDenyGrants: [
        { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/crm_leads_upsert" }] },
      ],
    })
    const res = await call(denied, "crm_leads_upsert", { q: "x" })
    expect(res.isError).toBe(true)
    expect(res.text).toContain("tool_denied")

    // The REST twin refuses it too, while the same grant still opens it to an undenied agent.
    const rest = await toolCallRoute("@test/crm", "crm.leads.upsert", denied)
    expect(rest.isError).toBe(true)
    expect(rest.text).toContain("is denied for this session")
    const allowed = spawnCaller({ meta: { appAgent: "@test/pyg" } })
    expect((await toolCallRoute("@test/crm", "crm.leads.upsert", allowed)).isError).toBe(false)
  })

  it("POST /apps/:appId/tool-call applies the caller's deny grants to an opted-in write and to a read", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const denied = spawnCaller({
      exposedToolOptIn: ["crm_leads_upsert"],
      toolDenyGrants: [
        { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/crm_list" }] },
        { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/crm_leads_upsert" }] },
      ],
    })
    for (const tool of ["crm.list", "crm.leads.upsert"]) {
      const res = await toolCallRoute("@test/crm", tool, denied)
      expect(res.isError, tool).toBe(true)
      expect(res.text).toContain("is denied for this session")
    }
    expect(JSON.parse((await toolCallRoute("@test/crm", "crm.list")).text)).toEqual({ listed: true, q: "z" })
  })

  it("POST /apps/:appId/tool-call honours ?allowTools and ?denyTools like /mcp", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const optedIn = spawnCaller({ exposedToolOptIn: ["crm_leads_upsert"] })

    const outsideAllow = await toolCallRoute("@test/crm", "crm.leads.upsert", optedIn, "?allowTools=crm_list")
    expect(outsideAllow.isError).toBe(true)
    expect(outsideAllow.text).toContain("denyTools/allowTools")
    const insideAllow = await toolCallRoute("@test/crm", "crm.list", optedIn, "?allowTools=crm_list")
    expect(JSON.parse(insideAllow.text)).toEqual({ listed: true, q: "z" })
    const prefixAllow = await toolCallRoute("@test/crm", "crm.leads.upsert", optedIn, "?allowTools=crm_*")
    expect(prefixAllow.isError, prefixAllow.text).toBe(false)

    const denied = await toolCallRoute("@test/crm", "crm.list", undefined, "?denyTools=crm_list")
    expect(denied.isError).toBe(true)
    expect(denied.text).toContain("denyTools/allowTools")
    // Deny wins over allow.
    const both = await toolCallRoute("@test/crm", "crm.list", undefined, "?allowTools=crm_list&denyTools=crm_list")
    expect(both.isError).toBe(true)
    expect(JSON.parse((await toolCallRoute("@test/crm", "crm.list")).text)).toEqual({ listed: true, q: "z" })
  })

  it("refuses to install a consumer whose requires.apps[].tools names a tool the installed provider does not expose", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const consumer = await buildConsumer("@test/pyg", [{ id: "@test/crm", tools: ["crm_list", "crm_delete"] }])
    const res = await install(consumer.dir)
    expect(res.isError).toBe(true)
    expect(res.text).toContain('requires.apps[0].tools[1]: \\"crm_delete\\" is not exposed by \\"@test/crm\\"')
    expect((await appList()).some(a => a.appId === "@test/pyg")).toBe(false)
  })

  it("installs a consumer whose provider is missing, reports it in unmetRequires and grants nothing until the provider is installed", async () => {
    const consumer = await buildConsumer("@test/pyg", [{ id: "@test/crm", tools: ["crm_leads_upsert"] }])
    const res = await install(consumer.dir)
    expect(res.isError, res.text).toBe(false)
    expect(JSON.parse(res.text).unmetRequires).toEqual([{ id: "@test/crm", reason: "not-installed" }])
    expect((await appList()).find(a => a.appId === "@test/pyg")?.unmetRequires).toEqual([
      { id: "@test/crm", reason: "not-installed" },
    ])
    const appAgent = spawnCaller({ meta: { appAgent: "@test/pyg" } })

    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    expect(await listTools(appAgent)).toContain("crm_leads_upsert")
    expect((await appList()).find(a => a.appId === "@test/pyg")?.unmetRequires).toBeUndefined()

    const removed = await call(undefined, "app_uninstall", { appId: "@test/crm" })
    expect(removed.isError, removed.text).toBe(false)
    expect(await listTools(appAgent)).not.toContain("crm_leads_upsert")
    expect((await appList()).find(a => a.appId === "@test/pyg")?.unmetRequires).toEqual([
      { id: "@test/crm", reason: "not-installed" },
    ])
    // The consumer still reloads with its provider gone.
    expect((await install(consumer.dir)).isError).toBe(false)
  })

  it("a version range the provider does not satisfy grants nothing and is reported as version-mismatch", async () => {
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const consumer = await buildConsumer("@test/pyg", [
      { id: "@test/crm", version: "^9", tools: ["crm_leads_upsert"] },
    ])
    const res = await install(consumer.dir)
    expect(res.isError, res.text).toBe(false)
    expect(JSON.parse(res.text).unmetRequires).toEqual([
      { id: "@test/crm", reason: "version-mismatch", installed: "0.1.0" },
    ])
    expect(await listTools(spawnCaller({ meta: { appAgent: "@test/pyg" } }))).not.toContain("crm_leads_upsert")
  })

  describe("requires.apps[].optional", () => {
    it("an absent optional provider: install and app_apply pass, nothing is reported, nothing is granted", async () => {
      const consumer = await buildConsumer("@test/pyg", [{ id: "@test/crm", tools: ["crm_leads_upsert"], optional: true }])
      const res = await install(consumer.dir)
      expect(res.isError, res.text).toBe(false)
      expect(JSON.parse(res.text).unmetRequires).toBeUndefined()
      expect((await appList()).find(a => a.appId === "@test/pyg")?.unmetRequires).toBeUndefined()

      const applied = await call(undefined, "app_apply", { appId: "@test/pyg" })
      expect(applied.isError, applied.text).toBe(false)
      expect(await listTools(spawnCaller({ meta: { appAgent: "@test/pyg" } }))).not.toContain("crm_leads_upsert")
    })

    it("a present optional provider grants like a required one, including a provider installed after the consumer", async () => {
      const consumer = await buildConsumer("@test/pyg", [{ id: "@test/crm", tools: ["crm_leads_upsert"], optional: true }])
      await install(consumer.dir)
      const appAgent = spawnCaller({ meta: { appAgent: "@test/pyg" } })
      expect(await listTools(appAgent)).not.toContain("crm_leads_upsert")

      await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
      expect(await listTools(appAgent)).toContain("crm_leads_upsert")
      expect((await appList()).find(a => a.appId === "@test/pyg")?.unmetRequires).toBeUndefined()

      await call(undefined, "app_uninstall", { appId: "@test/crm" })
      expect(await listTools(appAgent)).not.toContain("crm_leads_upsert")
    })

    it("a present optional provider outside its version range grants nothing, is reported with optional: true and blocks nothing", async () => {
      await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
      const consumer = await buildConsumer("@test/pyg", [
        { id: "@test/crm", version: "^9", tools: ["crm_leads_upsert"], optional: true },
      ])
      const res = await install(consumer.dir)
      expect(res.isError, res.text).toBe(false)
      const mismatch = { id: "@test/crm", reason: "version-mismatch", installed: "0.1.0", optional: true }
      expect(JSON.parse(res.text).unmetRequires).toEqual([mismatch])
      expect((await appList()).find(a => a.appId === "@test/pyg")?.unmetRequires).toEqual([mismatch])
      expect(await listTools(spawnCaller({ meta: { appAgent: "@test/pyg" } }))).not.toContain("crm_leads_upsert")

      await call(undefined, "app_apply", { appId: "@test/crm" })
      const applied = await call(undefined, "app_apply", { appId: "@test/pyg" })
      expect(applied.isError, applied.text).toBe(false)
    })

    it("an installed optional provider that does not expose a listed tool: install passes, reported with optional: true, nothing granted", async () => {
      await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
      const consumer = await buildConsumer("@test/pyg", [
        { id: "@test/crm", tools: ["crm_leads_upsert", "crm_delete"], optional: true },
      ])
      const res = await install(consumer.dir)
      expect(res.isError, res.text).toBe(false)
      const dropped = { id: "@test/crm", reason: "tool-not-exposed", tools: ["crm_delete"], optional: true }
      expect(JSON.parse(res.text).unmetRequires).toEqual([dropped])
      expect((await appList()).find(a => a.appId === "@test/pyg")?.unmetRequires).toEqual([dropped])
      expect(await listTools(spawnCaller({ meta: { appAgent: "@test/pyg" } }))).not.toContain("crm_leads_upsert")
    })

    it("app_unapply and uninstalling the provider are not blocked by an optional dependent, but are by a required one", async () => {
      await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
      const optional = await buildConsumer("@test/pyg", [{ id: "@test/crm", optional: true }])
      await install(optional.dir)
      await call(undefined, "app_apply", { appId: "@test/crm" })
      expect((await call(undefined, "app_apply", { appId: "@test/pyg" })).isError).toBe(false)
      const freed = await call(undefined, "app_unapply", { appId: "@test/crm" })
      expect(freed.isError, freed.text).toBe(false)

      await call(undefined, "app_apply", { appId: "@test/crm" })
      await call(undefined, "app_unapply", { appId: "@test/pyg" })
      const required = await buildConsumer("@test/pyg", [{ id: "@test/crm" }])
      await install(required.dir)
      expect((await call(undefined, "app_apply", { appId: "@test/pyg" })).isError).toBe(false)
      const blocked = await call(undefined, "app_unapply", { appId: "@test/crm" })
      expect(blocked.isError).toBe(true)
      expect(blocked.text).toContain("@test/pyg")

      // An applied app cannot be uninstalled: free the scope first, dependent before provider.
      await call(undefined, "app_unapply", { appId: "@test/pyg" })
      expect((await call(undefined, "app_unapply", { appId: "@test/crm" })).isError).toBe(false)
      const gone = await call(undefined, "app_uninstall", { appId: "@test/crm" })
      expect(gone.isError, gone.text).toBe(false)
    })
  })

  it("leaves the built-in tool set untouched: installing an app only adds its own prefixed tools", async () => {
    const before = (await listTools()).sort()
    await install(await buildApp({ id: "@test/crm", prefix: "crm" }))
    const after = (await listTools()).sort()
    expect(after.filter(n => !n.startsWith("crm_"))).toEqual(before)
    expect(after.filter(n => n.startsWith("crm_"))).toEqual(["crm_list"])
    expect(DAEMON_TOOL_NAMES.some(n => n.startsWith("crm_"))).toBe(false)
  })
})
