/** `agentproto tools` / `agentproto call` against an in-process daemon: same answer as MCP and REST, and the exit codes. */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGateway, type AgentSessionLike, type GatewayHandle } from "@agentproto/runtime"

import { headersOf, runCall, runTools } from "../commands/tools.js"
import { argumentsFromValues, describeInputs, optionsFromSchema } from "../lib/tool-schema-options.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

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

let dir: string
let gw: GatewayHandle
const prev: Record<string, string | undefined> = {}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tools-cmd-"))
  for (const k of ["AGENTPROTO_HOME", "AGENTPROTO_DAEMON_URL", "AGENTPROTO_DAEMON_TOKEN", "AGENTPROTO_SESSION_ID"]) prev[k] = process.env[k]
  process.env.AGENTPROTO_HOME = join(dir, "home")
  delete process.env.AGENTPROTO_SESSION_ID
  gw = await createGateway({ workspace: dir, specs: [], port: await freePort(), boot: false, persist: false })
  process.env.AGENTPROTO_DAEMON_URL = gw.url
  delete process.env.AGENTPROTO_DAEMON_TOKEN
}, 60_000)
afterEach(async () => {
  vi.restoreAllMocks()
  await gw.stop().catch(() => {})
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await rm(dir, { recursive: true, force: true })
})

/** Run a command function and capture what it printed. */
async function run(fn: (a: string[]) => Promise<number>, args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = ""
  let err = ""
  const o = vi.spyOn(process.stdout, "write").mockImplementation(((c: string | Uint8Array) => ((out += String(c)), true)) as typeof process.stdout.write)
  const e = vi.spyOn(process.stderr, "write").mockImplementation(((c: string | Uint8Array) => ((err += String(c)), true)) as typeof process.stderr.write)
  try {
    return { code: await fn(args), out, err }
  } finally {
    o.mockRestore()
    e.mockRestore()
  }
}

async function viaMcp(name: string): Promise<unknown> {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gw.url}/mcp?deferred=0`)))
  try {
    const r = (await client.callTool({ name, arguments: {} })) as { content: Array<{ text: string }>; structuredContent?: unknown }
    return r.structuredContent ?? JSON.parse(r.content[0]!.text)
  } finally {
    await client.close()
  }
}

describe("agentproto call", () => {
  it("prints the same result as MCP and POST /tools/<name> for ten read tools", async () => {
    const bad: string[] = []
    for (const name of PARITY_TOOLS) {
      const cli = await run(runCall, [name, "--json"])
      const rest = (await (await fetch(`${gw.url}/tools/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as { result: unknown }
      const mcp = await viaMcp(name)
      if (cli.code !== 0 || JSON.stringify(JSON.parse(cli.out)) !== JSON.stringify({ result: mcp }) || JSON.stringify(rest.result) !== JSON.stringify(mcp)) bad.push(name)
    }
    expect(bad).toEqual([])
  }, 120_000)

  it("exits 2 on an unknown field or option and on a value of the wrong kind, and runs nothing", async () => {
    const unknown = await run(runCall, ["cron_list", "--nope", "1"])
    expect(unknown.code).toBe(2)
    const wrong = await run(runCall, ["file_read", "--path", "a", "--offset", "x"])
    expect(wrong.code).toBe(2)
    const viaInput = join(dir, "in.json")
    await writeFile(viaInput, JSON.stringify({ nope: 1 }))
    const refused = await run(runCall, ["cron_list", "--input", `@${viaInput}`, "--json"])
    expect(refused.code).toBe(2)
    expect(JSON.parse(refused.out).error).toBe("invalid_input")
  })

  it("exits 1 with the code for an unknown tool or a tool that fails, and the full error with --json", async () => {
    const missing = await run(runCall, ["no_such_tool"])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain("tool_not_found")
    const failed = await run(runCall, ["file_read", "--path", join(dir, "absent.txt"), "--json"])
    expect(failed.code).toBe(1)
    expect(typeof JSON.parse(failed.out).error).toBe("string")
  })

  it("exits 2 without a tool name, and says which fields only --input reaches", async () => {
    expect((await run(runCall, [])).code).toBe(2)
    const help = await run(runCall, ["cron_create", "--help"])
    expect(help.code).toBe(0)
    expect(help.out).toContain("--schedule")
    expect(help.out).toContain("--input @file.json")
  })
})

describe("inside a daemon-spawned session", () => {
  /** A session whose harness receives no session token, denied `cron_list` by a grant. */
  function spawnDenied(): string {
    const agentSession = { sessionId: "acp", async *send() {}, async cancel() {}, async close() {} } as unknown as AgentSessionLike
    const deny: Record<string, unknown> = { toolDenyGrants: [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/cron_list" }] }] }
    return gw.sessions.spawnAgent({ workspaceSlug: "default", cwd: dir, agentSession, adapterSlug: "mock", ...deny }).id
  }

  it("names the session to the daemon, so the session's deny grant holds and the call never runs as the operator", async () => {
    const id = spawnDenied()
    expect((await run(runCall, ["cron_list", "--json"])).code).toBe(0)
    process.env.AGENTPROTO_SESSION_ID = id
    const denied = await run(runCall, ["cron_list", "--json"])
    expect(denied.code).toBe(1)
    expect(JSON.parse(denied.out).error).toBe("tool_denied")
  })

  it("sends the caller-session claim only when AGENTPROTO_SESSION_ID is set", () => {
    expect(headersOf({ token: "t" }, true, { AGENTPROTO_SESSION_ID: "sess_a" })).toEqual({ authorization: "Bearer t", "x-agentproto-caller-session-id": "sess_a", "content-type": "application/json" })
    expect(headersOf({}, false, {})).toEqual({})
  })
})

describe("agentproto tools", () => {
  it("lists the tools as JSON and as a table", async () => {
    const json = await run(runTools, ["--json"])
    expect(json.code).toBe(0)
    const names = (JSON.parse(json.out).tools as Array<{ name: string }>).map(t => t.name)
    expect(names).toContain("cron_list")
    const table = await run(runTools, [])
    expect(table.out).toMatch(/^cron_list\s+read\s/m)
  })
})

describe("schema options", () => {
  const schema = {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "A name." },
      limit: { type: "integer" },
      all: { type: "boolean" },
      tags: { type: "array", items: { type: "string" } },
      mode: { enum: ["a", "b"] },
      nested: { type: "object", properties: {} },
      json: { type: "string" },
    },
  }
  it("derives options for scalars and lists, and sends the rest to --input", () => {
    const opts = optionsFromSchema(schema)
    expect(opts.options.map(o => o.name)).toEqual(["name", "limit", "all", "tags", "mode"])
    expect(opts.inputOnly.map(o => o.name)).toEqual(["nested", "json"])
    expect(describeInputs(opts).join("\n")).toContain("nested: use --input @file.json")
    expect(argumentsFromValues(opts, { name: "x", limit: "3", all: true, tags: ["a", "b"] })).toEqual({ name: "x", limit: 3, all: true, tags: ["a", "b"] })
    expect(() => argumentsFromValues(opts, { limit: "1.5" })).toThrow(/integer/)
  })
  it("sends false for --no-<field> on a boolean, and refuses both forms at once", () => {
    const opts = optionsFromSchema(schema)
    expect(argumentsFromValues(opts, { "no-all": true })).toEqual({ all: false })
    expect(() => argumentsFromValues(opts, { all: true, "no-all": true })).toThrow(/both/)
    expect(describeInputs(opts).join("\n")).toContain("--all | --no-all")
  })
})
