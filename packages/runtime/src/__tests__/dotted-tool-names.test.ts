/**
 * A tool name written with dots in an allow or deny list is matched, when the mount is built, to the one exposed tool
 * it stands for: one match admits it, none or several admit nothing and warn; a refusal wins whichever way the name is
 * written; a write tool still takes the exact opt-in. Real `createGateway`, isolated HOME, made-up apps.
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

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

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
  home = await mkdtemp(join(tmpdir(), "dotted-tool-names-"))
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
async function buildApp(opts: { id: string; prefix: string; read?: string; write?: string; door?: boolean }): Promise<string> {
  const dir = await mkdtemp(join(home, "app-"))
  const listId = opts.read ?? `${opts.prefix}.list`
  const upsertId = opts.write ?? `${opts.prefix}.leads.upsert`
  await defineApp({
    id: opts.id,
    name: opts.id,
    // `app_tool_call` reaches only the tools of a UI's allowlist, so the app that the door test calls through it declares one.
    ...(opts.door ? { ui: { html: "<p>ledger</p>", tools: [listId] } } : {}),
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


const query = async (q: string): Promise<string[]> => {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${q}`)))
  try {
    return (await client.listTools()).tools.map(t => t.name).filter(n => !/^(tool_search|tool_call)$/.test(n))
  } finally {
    await client.close()
  }
}
/** The exposed tools of the apps below that a mount reaches: listed, or answering by name (a hidden tool in deferred mode too). */
async function reached(q: string): Promise<string[]> {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${q}`)))
  const ok = async (name: string, args: Record<string, unknown>): Promise<boolean> => {
    try { return (await client.callTool({ name, arguments: args })).isError !== true } catch { return false }
  }
  try {
    const out: string[] = []
    for (const name of ["ledger_list", "ledger_leads_upsert", "shop_items_list"]) {
      if ((await ok(name, { q: "a" })) || (await ok("tool_call", { name, arguments: { q: "a" } }))) out.push(name)
    }
    return out
  } finally {
    await client.close()
  }
}
const exposedOnly = (names: string[]): string[] => names.filter(n => /^(ledger|shop)_/.test(n)).sort()
const install = async (dir: string): Promise<void> => {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`)))
  try {
    const r = (await client.callTool({ name: "app_install", arguments: { dir } })) as { isError?: boolean; content: { text: string }[] }
    if (r.isError === true) throw new Error(r.content.map(c => c.text).join("\n"))
  } finally {
    await client.close()
  }
}

function spawnCaller(extra: Record<string, unknown> = {}): string {
  const agentSession = (): AgentSessionLike =>
    ({ sessionId: "acp", async *send() {}, async cancel() {}, async close() {} }) as AgentSessionLike
  return gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: agentSession(), adapterSlug: "mock", ...extra }).id
}
async function callAs(callerId: string | undefined, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${callerId !== undefined ? `?callerSessionId=${encodeURIComponent(callerId)}` : ""}`)))
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
    return { isError: r.isError === true, text: r.content.map(x => x.text).join("\n") }
  } finally {
    await client.close()
  }
}
async function routeAs(callerId: string | undefined, appId: string, tool: string): Promise<{ isError: boolean; text: string }> {
  const res = await fetch(`${gateway.url}/apps/${encodeURIComponent(appId)}/tool-call`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(callerId !== undefined ? { "x-agentproto-caller-session-id": callerId } : {}) },
    body: JSON.stringify({ tool, args: { q: "z" } }),
  })
  const body = (await res.json()) as { content: Array<{ text: string }>; isError?: boolean }
  return { isError: body.isError === true, text: body.content.map(c => c.text).join("\n") }
}
const DENY = (scope: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${scope}` }] })

describe("a tool name written with dots in an allow or deny list", { timeout: 120_000 }, () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    await install(await buildApp({ id: "@t/ledger", prefix: "ledger", door: true }))
    await install(await buildApp({ id: "@t/shop", prefix: "shop", read: "shop.items.list", write: "shop.items.write" }))
  }, 120_000)
  afterEach(() => warn?.mockRestore())
  const said = (needle: string): boolean => warn.mock.calls.some(c => String(c[0]).includes(needle))

  it("an allowed dotted name admits the one exposed tool it stands for, direct and deferred alike", async () => {
    expect(exposedOnly(await query("?allowTools=ledger.list"))).toEqual(["ledger_list"])
    for (const mode of ["", "deferred=1&"]) {
      // Deferred loading hides the tool from the listing; it is still reached, by name or through `tool_call`.
      if (mode === "") expect(exposedOnly(await query("?allowTools=ledger.list"))).toEqual(["ledger_list"])
      expect(await reached(`?${mode}allowTools=ledger.list`)).toEqual(["ledger_list"])
    }
  })

  it("the exact name and the dotted spelling give the same mount", async () => {
    expect(exposedOnly(await query("?allowTools=ledger_list"))).toEqual(exposedOnly(await query("?allowTools=ledger.list")))
  })

  it("a write tool stays closed: a dotted name does not open it, and only the exact opt-in does", async () => {
    expect(exposedOnly(await query("?allowTools=ledger.leads.upsert"))).toEqual([])
    expect(exposedOnly(await query("?deferred=1&allowTools=ledger.leads.upsert"))).toEqual([])
    expect(await reached("?allowTools=ledger.leads.upsert")).toEqual([])
  })

  it("a denied dotted name refuses the matching tool, direct and deferred; the others stay", async () => {
    for (const mode of ["", "deferred=1&"]) {
      if (mode === "") expect(exposedOnly(await query("?denyTools=ledger.list"))).toEqual(["shop_items_list"])
      expect(await reached(`?${mode}denyTools=ledger.list`)).toEqual(["shop_items_list"])
    }
  })

  it("a refusal wins whichever way the name is written", async () => {
    for (const deny of ["ledger.list", "ledger_list", "ledger.*"]) {
      expect(exposedOnly(await query(`?allowTools=ledger_list,shop_items_list&denyTools=${deny}`))).toEqual(["shop_items_list"])
    }
  })

  it("a prefix with dots stands for the exposed tools it covers, and for no daemon tool", async () => {
    expect(exposedOnly(await query("?allowTools=shop.*"))).toEqual(["shop_items_list"])
    expect(await query("?allowTools=shop.*")).not.toContain("daemon_health")
    expect(exposedOnly(await query("?allowTools=ledger.leads.*&denyTools=shop.*"))).toEqual([])
  })

  it("an unknown dotted name admits nothing, and says so", async () => {
    expect(await query("?allowTools=nothing.such.here")).toEqual([])
    expect(said("nothing.such.here")).toBe(true)
    expect(await query("?deferred=1&allowTools=nothing.such.here")).toEqual([])
  })

  it("an empty list is still empty", async () => {
    expect(await query("?allowTools=")).toEqual([])
    expect(await query("?deferred=1&allowTools=")).toEqual([])
  })

  it("a name that fits two tools admits neither, and the warning names both", async () => {
    await install(await buildApp({ id: "@t/mart", prefix: "mart", read: "items.list", write: "items.write" }))
    await install(await buildApp({ id: "@t/store", prefix: "store", read: "items.list", write: "items.change" }))
    expect(await query("?allowTools=items.list")).toEqual([])
    // The bare id is spelled with each app's prefix, so the third app's `shop_items_list` fits too: the rule never picks one.
    expect(said("mart_items_list, shop_items_list, store_items_list")).toBe(true)
    // A refusal on such a name refuses both.
    const denied = await query("?denyTools=items.list")
    expect(denied).not.toContain("mart_items_list")
    expect(denied).not.toContain("store_items_list")
  })
  it("the same refusal, written with dots or with the exact name, holds at the mount, on the app route and at the app_tool_call door", async () => {
    const dotted = spawnCaller({ toolDenyGrants: [DENY("ledger.list")] })
    const exact = spawnCaller({ toolDenyGrants: [DENY("ledger_list")] })
    const free = spawnCaller()
    // Without a refusal each surface answers, so a refusal below is the refusal and nothing else.
    expect((await callAs(free, "ledger_list", { q: "x" })).isError).toBe(false)
    expect((await routeAs(free, "@t/ledger", "ledger.list")).isError).toBe(false)
    const door = (id: string) => callAs(id, "app_tool_call", { appId: "@t/ledger", tool: "ledger.list", args: { q: "x" } })
    // The undenied call through the door must succeed, or a refusal below would prove nothing.
    const freeDoor = await door(free)
    expect(freeDoor.isError, freeDoor.text).toBe(false)
    for (const [surface, run] of [
      ["mount", (id: string) => callAs(id, "ledger_list", { q: "x" })],
      ["route", (id: string) => routeAs(id, "@t/ledger", "ledger.list")],
      ["door", door],
    ] as const) {
      const a = await run(dotted)
      const b = await run(exact)
      expect(a.isError, `${surface}: dotted`).toBe(true)
      expect(b.isError, `${surface}: exact`).toBe(true)
      expect({ surface, refused: a.isError }).toEqual({ surface, refused: b.isError })
      expect({ surface, text: a.text.replace(/\d+/g, "N").replace(/ledger\.list|ledger_list/g, "T") }).toEqual({ surface, text: b.text.replace(/\d+/g, "N").replace(/ledger\.list|ledger_list/g, "T") })
    }
    // Another tool of the same app is not refused by either spelling.
    expect((await callAs(dotted, "shop_items_list", { q: "x" })).isError).toBe(false)
  })

  it("a skill opt-in written `skill.<name>` is never resolved and gives no warning", async () => {
    warn.mockClear()
    const out = await query("?allowTools=skill.review,ledger.list")
    expect(exposedOnly(out)).toEqual(["ledger_list"])
    expect(said("skill.review")).toBe(false)
  })

  it("in deferred mode an entry that aims at nothing offers no discovery tool, and one that aims at a hidden tool offers both", async () => {
    const raw = async (q: string): Promise<string[]> => {
      const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
      await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp${q}`)))
      try { return (await client.listTools()).tools.map(t => t.name).sort() } finally { await client.close() }
    }
    expect(await raw("?deferred=1&allowTools=nothing.such.here")).toEqual([])
    expect(await raw("?deferred=1&allowTools=ledger.list")).toEqual(["tool_call", "tool_search"])
    expect(await raw("?deferred=1&allowTools=ledger.leads.upsert")).toEqual([])
  })

})
