/**
 * `GET /tools` and `POST /tools/<name>` on the real gateway: the same tools as
 * `/mcp`, with the same identity, rights and validation. Real `createGateway`,
 * isolated HOME.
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

import type { GatewayHandle } from "../../../index.js"
import type { AgentSessionLike } from "../../../sessions/sessions.js"
import { clearSessionCredentials, mintSessionToken, SESSION_TOKEN_HEADER } from "../../../sessions/credentials.js"
import { unknownFields } from "../strict-input.js"
import { BUILTIN_DETACH_NATIVE_TOOLS, BUILTIN_DETACH_RUN_TOOLS, BUILTIN_DETACH_WAIT_TOOLS } from "../../../tool-jobs/detach-config.js"
import { resultOfMcp } from "../result/result.js"
import { restAnswerOf } from "../result/rest.js"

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
  home = await mkdtemp(join(tmpdir(), "tools-rest-call-"))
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
  const { initDataRoot } = await import("../../../apps/data-markers.js")
  initDataRoot(join(process.env.AGENTPROTO_HOME as string, "app-data"))
  const { createGateway } = await import("../../../index.js")
  gateway = await createGateway({
    workspace,
    specs: [],
    port: await freePort(),
    boot: false,
    persist: false,
    persistPath: join(home, "sessions.json"),
  })
}, 60_000)
afterEach(async () => {
  vi.restoreAllMocks()
  clearSessionCredentials()
  await gateway?.stop()
})

type McpResult = { content: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: unknown }

async function withMcp<T>(fn: (c: Client) => Promise<T>, query = "?deferred=0"): Promise<T> {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${query}`)))
  try {
    return await fn(client)
  } finally {
    await client.close()
  }
}
const mcpNames = () => withMcp(async c => (await c.listTools()).tools.map(t => t.name))
const mcpCall = (name: string, args: Record<string, unknown> = {}, query?: string) =>
  withMcp(async c => (await c.callTool({ name, arguments: args })) as McpResult, query)

async function rest(method: "GET" | "POST", path: string, opts: { body?: unknown; headers?: Record<string, string>; query?: string } = {}) {
  const res = await fetch(`${gateway.url}${path}${opts.query ?? ""}`, {
    method,
    headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...opts.headers },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
  return { status: res.status, location: res.headers.get("location"), json: (await res.json()) as Record<string, any> }
}
const listed = async (query?: string, headers?: Record<string, string>) => {
  const out = await rest("GET", "/tools", { ...(query ? { query } : {}), ...(headers ? { headers } : {}) })
  return { status: out.status, names: ((out.json.tools ?? []) as Array<{ name: string }>).map(t => t.name), json: out.json }
}

function spawnCaller(extra: Record<string, unknown> = {}): string {
  const agentSession = (): AgentSessionLike => ({ sessionId: "acp", async *send() {}, async cancel() {}, async close() {} }) as AgentSessionLike
  return gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: agentSession(), adapterSlug: "mock", ...extra }).id
}

async function setMode(mode: string): Promise<void> {
  await mkdir(process.env.AGENTPROTO_HOME as string, { recursive: true })
  await writeFile(join(process.env.AGENTPROTO_HOME as string, "config.json"), JSON.stringify({ defaults: { apps: { exposedTools: mode } } }))
}

async function writeManifest(dir: string, kind: "tools" | "drivers", id: string, file: string, data: Record<string, unknown>) {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

/** An installable app exposing `crm_list` (read), `crm_leads_upsert` (write) and `crm_leads_purge` (approve). */
async function installCrm(): Promise<void> {
  const dir = await mkdtemp(join(home, "app-"))
  const listId = "crm.list"
  const upsertId = "crm.leads.upsert"
  const purgeId = "crm.leads.purge"
  await defineApp({
    id: "@test/crm",
    name: "crm",
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "Worker.", model: "claude-sonnet-5", workflows: [{ ref: "list-flow" }] }), body: "Work." }],
    workflows: [defineWorkflow({ id: "list-flow", name: "List", description: "Lists.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "tool", tool: listId }] })],
  }).emit(dir)
  const appMd = join(dir, ".agentproto", "APP.md")
  const exposesYaml = [
    "exposes:",
    "  prefix: crm",
    "  tools:",
    `    - { id: ${listId}, access: read, description: "List the leads." }`,
    `    - { id: ${upsertId}, access: write, description: "Create or update a lead." }`,
    `    - { id: ${purgeId}, access: approve, description: "Delete every lead." }`,
  ].join("\n")
  await writeFile(appMd, (await readFile(appMd, "utf8")).replace(/^---\n/, `---\n${exposesYaml}\n`), "utf8")
  for (const [id, label] of [[listId, "listed"], [upsertId, "upserted"], [purgeId, "purged"]] as const) {
    await writeManifest(dir, "tools", id, "TOOL.md", { schema: "agentproto/tool/v1", id, name: id, description: `Tool ${id}.`, version: "1.0.0", inputs: { type: "object", properties: { q: { type: "string" } } }, outputs: { type: "object", properties: {} }, ...(id !== listId ? { tags: ["mutator"] } : {}) })
    await writeManifest(dir, "drivers", `${id}-cli`, "DRIVER.md", {
      schema: "agentproto/driver/v1", id: `${id}-cli`, name: `${id} driver`, description: "node -e driver.", version: "1.0.0", kind: "cli",
      implements: [{ tool: id, version: "*", metadata: { cli: { argv: ["-e", `console.log(JSON.stringify({ ${label}: true, q: process.argv[1] }))`, "${input.q}"], outputFormat: "json" } } }],
      metadata: { cli: { bin: process.execPath } },
    })
  }
  const res = await mcpCall("app_install", { dir })
  expect(res.isError, JSON.stringify(res.content)).not.toBe(true)
}

/** Ten read tools whose answer does not depend on the clock; the CLI test uses the same list. */
const PARITY_TOOLS = [
  "role_list",
  "cron_list",
  "tool_modes_get",
  "list_provider_presets",
  "model_list_list",
  "session_list",
  "capabilities_inventory",
  "list_billing_providers",
  "list_sandbox_providers",
  "list_voice_providers",
]

describe("GET /tools", () => {
  it("lists for the operator exactly the names /mcp lists, with a schema and an access", async () => {
    const out = await listed()
    expect(out.status).toBe(200)
    expect(out.names.length).toBeGreaterThan(50)
    expect([...out.names].sort()).toEqual([...(await mcpNames())].sort())
    const tools = out.json.tools as Array<{ name: string; inputSchema: { type: string }; access: string }>
    expect(tools.every(t => t.inputSchema?.type === "object" && ["read", "write", "approve"].includes(t.access))).toBe(true)
    expect(tools.find(t => t.name === "cron_create")?.access).toBe("write")
    expect(tools.find(t => t.name === "cron_list")?.access).toBe("read")
  })
})

describe("POST /tools/<name>", () => {
  it("refuses one unknown field with 400 for every listed tool, and runs no handler", async () => {
    const callTool = vi.spyOn(Client.prototype, "callTool")
    const names = (await listed()).names
    for (const name of names) {
      const out = await rest("POST", `/tools/${name}`, { body: { __no_such_field__: 1 } })
      expect(out.status, `${name}: ${JSON.stringify(out.json)}`).toBe(400)
      expect(out.json.error).toBe("invalid_input")
    }
    expect(callTool).not.toHaveBeenCalled()
  }, 120_000)

  it("answers 404 for an unknown tool, 400 for a body that is not an object, 400 for a wrong type", async () => {
    expect((await rest("POST", "/tools/no_such_tool", { body: {} })).status).toBe(404)
    const bad = await fetch(`${gateway.url}/tools/cron_list`, { method: "POST", headers: { "content-type": "application/json" }, body: "[1]" })
    expect(bad.status).toBe(400)
    const typed = await rest("POST", "/tools/file_read", { body: { path: 12 } })
    expect(typed.status).toBe(400)
    expect(typed.json.error).toBe("invalid_input")
  })

  it("answers 403 with the code of the refusal for a denied tool", async () => {
    const id = spawnCaller({
      adapterSlug: "claude-code",
      toolDenyGrants: [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/cron_list" }] }],
    })
    const out = await rest("POST", "/tools/cron_list", { body: {}, headers: { [SESSION_TOKEN_HEADER]: mintSessionToken(id) } })
    expect(out.status).toBe(403)
    expect(out.json.error).toBe("tool_denied")
  })

  it("gives the same result by MCP and POST /tools/<name> for ten read tools, in its REST form (the CLI leg is in the cli package)", async () => {
    const tools = (await listed()).json.tools as Array<{ name: string; inputSchema: unknown }>
    const bad: string[] = []
    for (const name of PARITY_TOOLS) {
      const viaMcp = await mcpCall(name)
      const viaRest = await rest("POST", `/tools/${name}`, { body: {} })
      const expected = restAnswerOf(resultOfMcp(viaMcp, tools.find(t => t.name === name)!))
      if (viaMcp.isError === true || viaRest.status !== 200 || expected.status !== 200 || JSON.stringify(viaRest.json) !== JSON.stringify(expected.body)) bad.push(name)
    }
    expect(bad).toEqual([])
  }, 120_000)
})

describe("who may call, row by row", () => {
  it("a session with a valid token gets its own rights, never the operator's", async () => {
    await installCrm()
    await setMode("read")
    const id = spawnCaller({ adapterSlug: "claude-code", exposedToolOptIn: ["crm_leads_upsert"], toolDenyGrants: [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/cron_list" }] }] })
    const own = { [SESSION_TOKEN_HEADER]: mintSessionToken(id) }
    const names = (await listed(undefined, own)).names
    expect(names).toContain("crm_leads_upsert")
    expect((await listed()).names).not.toContain("crm_leads_upsert")
    expect((await rest("POST", "/tools/cron_list", { body: {}, headers: own })).status).toBe(403)
    expect((await rest("POST", "/tools/cron_list", { body: {} })).status).toBe(200)
    expect((await rest("POST", "/tools/crm_leads_upsert", { body: { q: "x" }, headers: own })).json.result).toEqual({ upserted: true, q: "x" })
  })

  it("a token for another session than the claim is refused, as is an unknown token", async () => {
    const a = spawnCaller({ adapterSlug: "claude-code" })
    const b = spawnCaller({ adapterSlug: "claude-code" })
    const mismatch = await rest("GET", "/tools", { query: `?callerSessionId=${b}`, headers: { [SESSION_TOKEN_HEADER]: mintSessionToken(a) } })
    expect(mismatch.status).toBe(403)
    expect(mismatch.json.error).toBe("identity_mismatch")
    const unknown = await rest("GET", "/tools", { headers: { [SESSION_TOKEN_HEADER]: "apst_nope" } })
    expect(unknown.status).toBe(403)
    expect(unknown.json.error).toBe("identity_unverified")
  })

  it("a claimed session whose harness receives a token, without the token, is refused", async () => {
    const id = spawnCaller({ adapterSlug: "claude-code" })
    mintSessionToken(id)
    const out = await rest("GET", "/tools", { query: `?callerSessionId=${id}` })
    expect(out.status).toBe(403)
    expect(out.json.error).toBe("identity_unverified")
    expect((await rest("POST", "/tools/cron_list", { body: {}, query: `?callerSessionId=${id}` })).status).toBe(403)
  })

  it("a claimed session whose harness receives no token keeps its recorded refusals and gets no write grant", async () => {
    await installCrm()
    await setMode("read")
    const id = spawnCaller({ exposedToolOptIn: ["crm_leads_upsert"], toolDenyGrants: [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/cron_list" }] }] })
    const q = `?callerSessionId=${id}`
    expect((await rest("POST", "/tools/cron_list", { body: {}, query: q })).status).toBe(403)
    const names = (await listed(q)).names
    expect(names).toContain("crm_list")
    expect(names).not.toContain("crm_leads_upsert")
    // The same name over /mcp keeps its grant: only /tools withholds it.
    expect((await withMcp(async c => (await c.listTools()).tools.map(t => t.name), `?deferred=0&callerSessionId=${id}`))).toContain("crm_leads_upsert")
  })

  it("a claimed session whose harness receives no token gets no grant from its manifest: create_tool is refused as for no caller", async () => {
    const agentDir = join(workspace, ".agents", "builder")
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "AGENT.md"), "---\nschema: agent/v1\nid: builder\ndescription: test agent\nmodel: claude-sonnet-5\nactions:\n  granted:\n    - create_tool\n---\n\nBody.\n", "utf8")
    const id = spawnCaller({ meta: { agentId: "builder" } })
    const args = (tool: string) => ({ id: tool, description: "A tool.", driver: { kind: "cli", bin: process.execPath, argv: ["-e", "1"] } })
    const bare = await rest("POST", "/tools/create_tool", { body: args("bare.claim"), query: `?callerSessionId=${id}` })
    expect(bare.status, JSON.stringify(bare.json)).toBe(500)
    expect(bare.json.message).toMatch(/no authenticated caller identity/)
    // The same claim over /mcp keeps the manifest's grant: only /tools withholds it.
    const viaMcp = await mcpCall("create_tool", args("mcp.claim"), `?deferred=0&callerSessionId=${id}`)
    expect(viaMcp.isError, JSON.stringify(viaMcp.content)).not.toBe(true)
  })

  it("counts /tools in GET /identity, its own refusals included", async () => {
    const delivered = spawnCaller({ adapterSlug: "claude-code" })
    mintSessionToken(delivered)
    expect((await rest("GET", "/tools", { query: `?callerSessionId=${delivered}` })).status).toBe(403)
    expect((await rest("GET", "/tools")).status).toBe(200)
    await vi.waitFor(async () => {
      const id = (await (await fetch(`${gateway.url}/identity`)).json()) as Record<string, any>
      expect(id.byRoute?.["/tools"]).toMatchObject({ claim_only: 1, anonymous: 1 })
      expect(id.refused?.claim_only).toBe(1)
      expect(id.claimOnlyByClass?.delivered).toBe(1)
    }, { timeout: 3_000 })
  })

  it("a local call without identity does as /mcp does: daemon tools and app reads, no app write", async () => {
    await installCrm()
    await setMode("read")
    expect((await rest("POST", "/tools/cron_list", { body: {} })).status).toBe(200)
    expect((await rest("POST", "/tools/crm_list", { body: { q: "a" } })).json.result).toEqual({ listed: true, q: "a" })
    const write = await rest("POST", "/tools/crm_leads_upsert", { body: { q: "a" } })
    expect(write.status).toBe(404)
    expect((await listed()).names).not.toContain("crm_leads_upsert")
    expect((await listed()).names).toEqual(expect.arrayContaining(await mcpNames()))
  })

  it("with defaults.apps.exposedTools all, a local call without identity may call an app write", async () => {
    await installCrm()
    await setMode("all")
    expect((await rest("POST", "/tools/crm_leads_upsert", { body: { q: "b" } })).json.result).toEqual({ upserted: true, q: "b" })
  })

  it("lists an app tool with the access its exposes.tools line declares, approve included", async () => {
    await installCrm()
    await setMode("all")
    const tools = (await listed()).json.tools as Array<{ name: string; access: string }>
    const access = Object.fromEntries(tools.filter(t => t.name.startsWith("crm_")).map(t => [t.name, t.access]))
    expect(access).toEqual({ crm_list: "read", crm_leads_upsert: "write", crm_leads_purge: "approve" })
  })

  it("reads an approval not yet given as a 403 refusal, not a failure", () => {
    const out = restAnswerOf(resultOfMcp({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "approval_required", message: "ask first", request: { kind: "created_tool_call" } }) }] }, { name: "created_tool_call" }))
    expect(out.status).toBe(403)
    expect(out.body).toMatchObject({ error: "approval_required", request: { kind: "created_tool_call" } })
  })

  it("reads an isolated app and a structured errorCode as a refusal, and a prose error as a message, not a code", () => {
    const isolated = restAnswerOf(resultOfMcp({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "app_isolated", message: "open it there" }) }] }, { name: "t" }))
    expect(isolated).toEqual({ status: 403, body: { error: "app_isolated", message: "open it there" } })
    const structured = restAnswerOf(resultOfMcp({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "the app is isolated", errorCode: "app_isolated" }) }] }, { name: "t" }))
    expect(structured.status).toBe(403)
    expect(structured.body).toMatchObject({ error: "app_isolated", message: "the app is isolated" })
    const prose = restAnswerOf(resultOfMcp({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "app_call is not enabled: no resolver" }) }] }, { name: "t" }))
    expect(prose).toEqual({ status: 500, body: { error: "tool_failed", message: "app_call is not enabled: no resolver" } })
    const coded = restAnswerOf(resultOfMcp({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "the workflow is not declared", errorCode: "not-declared" }) }] }, { name: "t" }))
    expect(coded).toEqual({ status: 500, body: { error: "not-declared", message: "the workflow is not declared" } })
  })

  it("answers 400 for a tool name that is not valid percent-encoding", async () => {
    const out = await rest("POST", "/tools/%E0%A4%A", { body: {} })
    expect(out.status).toBe(400)
    expect(out.json.error).toBe("invalid_input")
  })

  it("a device or widget credential is refused on /tools", async () => {
    for (const headers of [{ authorization: "Bearer dvt_abcdef0123456789" }, { cookie: "agentproto_device=dvt_abcdef0123456789" }] as Array<Record<string, string>>) {
      const out = await rest("GET", "/tools", { headers })
      expect(out.status, JSON.stringify(headers)).toBe(403)
      expect(out.json.error).toBe("tools_forbidden_credential")
    }
    const widget = await rest("GET", "/tools", { query: "?et=whatever" })
    expect(widget.status).toBe(403)
    expect(widget.json.error).toBe("tools_forbidden_credential")
  })

  it("a web page of unknown origin is refused, as on /mcp", async () => {
    const get = await fetch(`${gateway.url}/tools`, { headers: { origin: "https://evil.example" } })
    expect(get.status).toBe(403)
    const post = await fetch(`${gateway.url}/tools/cron_list`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" })
    expect(post.status).toBe(403)
    const mcp = await fetch(`${gateway.url}/mcp`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" })
    expect(mcp.status).toBe(403)
  })
})

describe("unknown fields", () => {
  const schema = { type: "object", properties: { a: { type: "string" }, nested: { type: "object", properties: { b: { type: "string" } } }, closed: { type: "object", properties: {}, additionalProperties: false } } }
  it("reports an unknown top-level key, and a nested one only where the object is closed", () => {
    expect(unknownFields(schema, { a: "x", z: 1 })).toEqual(["z"])
    expect(unknownFields({ ...schema, additionalProperties: false }, { z: 1 })).toEqual(["z"])
    expect(unknownFields(schema, { nested: { c: 1 }, closed: { d: 1 } })).toEqual(["closed.d"])
  })
  it("takes any key in an object its schema opens, at the top level too", () => {
    expect(unknownFields({ ...schema, additionalProperties: true }, { a: "x", z: 1 })).toEqual([])
    expect(unknownFields({ ...schema, additionalProperties: { type: "number" } }, { z: 1 })).toEqual([])
    expect(unknownFields({ ...schema, additionalProperties: true }, { closed: { d: 1 } })).toEqual(["closed.d"])
  })
})

describe("one result shape: value, page, job, and an error per row", () => {
  /** A session the daemon can wake (so a call may detach), and its token. */
  function wakeableCaller(): { id: string; headers: Record<string, string> } {
    const id = spawnCaller({ adapterSlug: "claude-code" })
    return { id, headers: { [SESSION_TOKEN_HEADER]: mintSessionToken(id) } }
  }

  it("a paged tool answers { items, nextCursor } and the cursor reads the next page", async () => {
    const first = await rest("POST", "/tools/role_list", { body: { limit: 1 } })
    expect(first.status).toBe(200)
    expect(first.json.result).toBeUndefined()
    expect(first.json.items).toHaveLength(1)
    expect(typeof first.json.nextCursor).toBe("string")
    const next = await rest("POST", "/tools/role_list", { body: { limit: 1, cursor: first.json.nextCursor } })
    expect(next.status).toBe(200)
    expect(next.json.items).toHaveLength(1)
    expect(next.json.items).not.toEqual(first.json.items)
  })

  it("a tool with no page shape is a value", async () => {
    const out = await rest("POST", "/tools/tool_modes_get", { body: {} })
    expect(out.status).toBe(200)
    expect(Object.keys(out.json)).toEqual(["result"])
  })

  it("a detached call answers 202 with the job's Location, which reads it through tool_job_get until it settles", async () => {
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    await writeFile(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
    const { id, headers } = wakeableCaller()
    const out = await rest("POST", "/tools/command_execute", { body: { command: "node", args: ["-e", "setTimeout(() => console.log('settled'), 300)"], detach: "always" }, headers })
    expect(out.status, JSON.stringify(out.json)).toBe(202)
    expect(out.json).toMatchObject({ tool: "command_execute", status: "running" })
    expect(out.json.jobId).toMatch(/^tj_[0-9a-f]{8}$/)
    expect(out.location).toBe(`/tools/jobs/${out.json.jobId}`)
    const deadline = Date.now() + 20_000
    let read = await rest("GET", out.location!, { headers })
    while (read.status === 202 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 100))
      read = await rest("GET", out.location!, { headers })
    }
    expect(read.status, JSON.stringify(read.json)).toBe(200)
    expect(JSON.stringify(read.json.result)).toContain("settled")

    // A caller that names itself in the query gets a Location that names it too, and reads its job by following it as is.
    const query = `?callerSessionId=${id}`
    const claimed = await rest("POST", "/tools/command_execute", { body: { command: "node", args: ["-e", "console.log('again')"], detach: "always" }, headers, query })
    expect(claimed.status, JSON.stringify(claimed.json)).toBe(202)
    expect(claimed.location).toBe(`/tools/jobs/${claimed.json.jobId}${query}`)
    expect(claimed.json.location).toBe(claimed.location)
    let again = await rest("GET", claimed.location!, { headers })
    while (again.status === 202 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 100))
      again = await rest("GET", claimed.location!, { headers })
    }
    expect(again.status, JSON.stringify(again.json)).toBe(200)
    expect(JSON.stringify(again.json.result)).toContain("again")
  }, 30_000)

  it("invalid input: 400 with the tool's own invalid_* code", async () => {
    const out = await rest("POST", "/tools/config_set", { body: { key: "defaults.apps.exposedTools", value: 42 } })
    expect(out.status, JSON.stringify(out.json)).toBe(400)
    expect(out.json.error).toBe("invalid_value")
  })

  it("refused: 403 with the code, for a refusal the tool itself answers", async () => {
    const out = await rest("POST", "/tools/tool_job_get", { body: { jobId: "tj_00000000" } })
    expect(out.status, JSON.stringify(out.json)).toBe(403)
    expect(out.json.error).toBe("caller_required")
  })

  it("not found: 404 with the code, from a tool and from a job read", async () => {
    const { headers } = wakeableCaller()
    const out = await rest("POST", "/tools/tool_job_get", { body: { jobId: "tj_00000000" }, headers })
    expect(out.status, JSON.stringify(out.json)).toBe(404)
    expect(out.json.error).toBe("not_found")
    const job = await rest("GET", "/tools/jobs/tj_00000000", { headers })
    expect(job.status).toBe(404)
    expect(job.json.error).toBe("not_found")
  })

  it("conflict: 409 with the code", async () => {
    const out = await rest("POST", "/tools/config_set", { body: { key: "defaults.apps.exposedTools", value: "read", revision: "not-the-revision" } })
    expect(out.status, JSON.stringify(out.json)).toBe(409)
    expect(out.json.error).toBe("stale_revision")
  })

  it("failure: 500 with tool_failed", async () => {
    const out = await rest("POST", "/tools/file_read", { body: { path: join(workspace, "absent.txt") } })
    expect(out.status).toBe(500)
    expect(out.json.error).toBe("tool_failed")
  })
})

describe("detach on MCP", () => {
  it("every tool detachable today still carries its detach argument on /mcp, and /tools lists the same", async () => {
    const id = spawnCaller({ adapterSlug: "claude-code" })
    const headers = { [SESSION_TOKEN_HEADER]: mintSessionToken(id) }
    const detachable = [...BUILTIN_DETACH_NATIVE_TOOLS, ...Object.keys(BUILTIN_DETACH_WAIT_TOOLS), ...Object.keys(BUILTIN_DETACH_RUN_TOOLS)]
    // `/mcp` takes its caller from the claim (query or header), never from the token alone: without it the server has no
    // caller, so no detach wrapper and no `detach` argument. `/tools` is asked as the same claimed session.
    const query = `?callerSessionId=${id}`
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp?deferred=0&callerSessionId=${id}`), { requestInit: { headers } }))
    type Listed = Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>
    const viaMcp = await client.listTools().then(r => r.tools as Listed).finally(() => client.close())
    const present = viaMcp.filter(t => detachable.includes(t.name))
    expect(present.map(t => t.name)).toEqual(expect.arrayContaining(["command_execute", "app_tool_call", "inbox_wait", "approval_wait", "agent_start"]))
    expect(present.filter(t => t.inputSchema.properties?.detach === undefined).map(t => t.name)).toEqual([])
    const viaRest = (await listed(query, headers)).json.tools as Array<{ name: string; inputSchema: unknown }>
    for (const t of present) expect(viaRest.find(r => r.name === t.name)?.inputSchema).toEqual(t.inputSchema)
  })
})
