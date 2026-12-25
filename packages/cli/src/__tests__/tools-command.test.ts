/** `agentproto tools` / `agentproto call` against an in-process daemon: same answer as MCP and REST, and the exit codes. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGateway, type AgentSessionLike, type GatewayHandle } from "@agentproto/runtime"

import { headersOf, runCall, runTools, waitForJob } from "../commands/tools.js"
import { cliResultOf, nextPageCommand, printCliResult } from "../lib/tool-result.js"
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
  it("prints the same answer as POST /tools/<name> for ten read tools, and a value is the same as MCP's", async () => {
    const bad: string[] = []
    for (const name of PARITY_TOOLS) {
      const cli = await run(runCall, [name, "--json"])
      const rest = (await (await fetch(`${gw.url}/tools/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as Record<string, unknown>
      if (cli.code !== 0 || JSON.stringify(JSON.parse(cli.out)) !== JSON.stringify(rest)) bad.push(name)
    }
    expect(bad).toEqual([])
    const mcp = await viaMcp("tool_modes_get")
    expect(JSON.parse((await run(runCall, ["tool_modes_get", "--json"])).out)).toEqual({ result: mcp })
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

describe("agentproto call: one result shape", () => {
  /** A daemon-spawned session the daemon can wake, named by AGENTPROTO_SESSION_ID as inside that session. */
  function asSession(): string {
    const agentSession = { sessionId: "acp", async *send() {}, async cancel() {}, async close() {} } as unknown as AgentSessionLike
    const id = gw.sessions.spawnAgent({ workspaceSlug: "default", cwd: dir, agentSession, adapterSlug: "mock" }).id
    process.env.AGENTPROTO_SESSION_ID = id
    return id
  }
  async function allowNode(): Promise<void> {
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
  }
  const command = (script: string) => JSON.stringify({ command: "node", args: ["-e", script], detach: "always" })

  it("a paged tool prints its items and the same call with the --cursor of the next page", async () => {
    const first = await run(runCall, ["role_list", "--limit", "1", "--json"])
    expect(first.code).toBe(0)
    const page = JSON.parse(first.out) as { items: unknown[]; nextCursor: string }
    expect(page.items).toHaveLength(1)
    expect(typeof page.nextCursor).toBe("string")
    const readable = await run(runCall, ["role_list", "--limit", "1"])
    expect(readable.err).toContain(`more: ${nextPageCommand("role_list", ["--limit", "1"], page.nextCursor)}`)
    expect(readable.err).toContain("agentproto call role_list --limit 1 --cursor ")
    const next = await run(runCall, ["role_list", "--limit", "1", "--cursor", page.nextCursor, "--json"])
    expect(next.code).toBe(0)
    expect(JSON.parse(next.out).items).not.toEqual(page.items)
  })

  it("a detached call prints its job id, and --wait-for-job prints its result", async () => {
    await allowNode()
    asSession()
    const detached = await run(runCall, ["command_execute", "--input", command("setTimeout(() => console.log('settled'), 300)")])
    expect(detached.code, detached.err).toBe(0)
    expect(detached.out.trim()).toMatch(/^tj_[0-9a-f]{8}$/)
    expect(detached.err).toContain("--wait-for-job")
    const waited = await run(runCall, ["command_execute", "--input", command("setTimeout(() => console.log('settled'), 300)"), "--wait-for-job", "--json"])
    expect(waited.code, waited.err).toBe(0)
    expect(JSON.stringify(JSON.parse(waited.out).result)).toContain("settled")
  }, 30_000)

  it("--wait-for-job is bounded: past --job-timeout it exits 1 with wait_timed_out and the job id", async () => {
    await allowNode()
    asSession()
    const out = await run(runCall, ["command_execute", "--input", command("setTimeout(() => {}, 3000)"), "--wait-for-job", "--job-timeout", "0.3", "--json"])
    expect(out.code).toBe(1)
    const body = JSON.parse(out.out) as { error: string; jobId: string }
    expect(body.error).toBe("wait_timed_out")
    expect(body.jobId).toMatch(/^tj_/)
  }, 15_000)

  it("each error row: the exit code, and the code with --json", async () => {
    const invalid = await run(runCall, ["config_set", "--key", "defaults.apps.exposedTools", "--input", JSON.stringify({ value: 42 }), "--json"])
    expect([invalid.code, JSON.parse(invalid.out).error]).toEqual([2, "invalid_value"])
    const refused = await run(runCall, ["tool_job_get", "--jobId", "tj_00000000", "--json"])
    expect([refused.code, JSON.parse(refused.out).error]).toEqual([1, "caller_required"])
    const conflict = await run(runCall, ["config_set", "--key", "defaults.apps.exposedTools", "--revision", "not-the-revision", "--input", JSON.stringify({ value: "read" }), "--json"])
    expect([conflict.code, JSON.parse(conflict.out).error]).toEqual([1, "stale_revision"])
    const failed = await run(runCall, ["file_read", "--path", join(dir, "absent.txt"), "--json"])
    expect([failed.code, JSON.parse(failed.out).error]).toEqual([1, "tool_failed"])
    asSession()
    const missing = await run(runCall, ["tool_job_get", "--jobId", "tj_00000000"])
    expect(missing.code).toBe(1)
    expect(missing.err).toMatch(/^not_found: /)
  })

  it("reads each REST answer back into its kind", () => {
    expect(cliResultOf(200, { result: 1 })).toMatchObject({ kind: "value", value: 1 })
    expect(cliResultOf(200, { items: [1], nextCursor: "c" })).toMatchObject({ kind: "page", items: [1], nextCursor: "c" })
    expect(cliResultOf(202, { jobId: "tj_00000000" }, "/tools/jobs/tj_00000000")).toMatchObject({ kind: "job", location: "/tools/jobs/tj_00000000" })
    expect(cliResultOf(400, { error: "invalid_input" })).toMatchObject({ kind: "error", exit: 2 })
    for (const status of [403, 404, 409, 500]) expect(cliResultOf(status, { error: "x" })).toMatchObject({ kind: "error", code: "x", exit: 1 })
    // A page whose own fields include a `result` is still a page: a value never has top-level `items`.
    expect(cliResultOf(200, { items: [1], nextCursor: "c", result: "x" })).toMatchObject({ kind: "page", items: [1], nextCursor: "c" })
  })

  it("prints each kind from the raw REST answer: a value, a page and its next call, a job", () => {
    const print = (status: number, body: Record<string, unknown>, args: string[] = [], location?: string) => {
      const io = { out: [] as string[], err: [] as string[] }
      const code = printCliResult("memory_search", cliResultOf(status, body, location), false, { out: t => io.out.push(t), err: t => io.err.push(t) }, args)
      return { code, ...io }
    }
    expect(print(200, { result: "hello" })).toEqual({ code: 0, out: ["hello"], err: [] })
    expect(print(200, { result: { a: 1 } }).out).toEqual([JSON.stringify({ a: 1 }, null, 2)])
    const page = print(200, { items: [{ id: 1 }], nextCursor: "n2", total: 2 }, ["--query", "two words", "--limit", "1", "--cursor", "n1"])
    expect(page.out).toEqual([JSON.stringify([{ id: 1 }], null, 2)])
    expect(page.err).toEqual(["more: agentproto call memory_search --query 'two words' --limit 1 --cursor n2"])
    expect(print(200, { items: [] }, ["--cursor=n1"]).err).toEqual([])
    const job = print(202, { jobId: "tj_0123abcd", tool: "memory_search", status: "running" }, [], "/tools/jobs/tj_0123abcd")
    expect(job.out).toEqual(["tj_0123abcd"])
    expect(job.err[0]).toContain("--wait-for-job")
  })

  it("keeps --cursor=<value> out of the next call too, and quotes what the shell would split", () => {
    expect(nextPageCommand("x", ["--cursor=a", "--q", "it's"], "b")).toBe(`agentproto call x --q 'it'\\''s' --cursor b`)
  })

  it("a tool field named wait is still the tool's own --wait", () => {
    const opts = optionsFromSchema({ type: "object", properties: { wait: { type: "boolean" }, "wait-for-job": { type: "boolean" } } })
    expect(opts.options.map(o => o.name)).toEqual(["wait"])
    expect(opts.inputOnly.map(o => o.name)).toEqual(["wait-for-job"])
  })
})

describe("waitForJob", () => {
  it("reads once more at the deadline instead of giving up a pause early, and never sleeps past it", async () => {
    let now = 1_000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    let reads = 0
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      reads++
      return new Response(JSON.stringify({ jobId: "tj_0123abcd", tool: "t", status: "running" }), { status: 202, headers: { "content-type": "application/json" } })
    })
    const pauses: number[] = []
    const out = await waitForJob({ url: "http://127.0.0.1:1" }, { kind: "job", jobId: "tj_0123abcd", body: {} }, 600, async ms => {
      pauses.push(ms)
      now += ms
    })
    expect(out).toBeUndefined()
    // 250 then the 350 left: the last read happens at the deadline, not a pause before it.
    expect(pauses).toEqual([250, 350])
    expect(reads).toBe(3)
    fetchSpy.mockRestore()
  })
})
