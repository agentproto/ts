/**
 * The real daemon with `apps.door` on: the session of an app gets an access of its own, and what goes through it. Real `createGateway`,
 * isolated HOME, made-up apps; the adapter only records how it was started, and the test speaks in its place.
 */

import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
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
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../operator-proof/client.js"
import { APP_SESSION_TOOLS } from "../apps/door/allowed.js"
import type { StartOptions } from "../apps/door/launch.js"
import { SESSION_TOKEN_HEADER, mintSessionToken } from "../sessions/credentials.js"
import type { AgentSessionLike } from "../sessions/sessions.js"

// Where the machine has no sandbox that closes it, the daemon would refuse the start: the rest is tested with one that says it does.
const real = vi.hoisted(() => ({ closes: false }))
vi.mock("@agentproto/command-sandbox", async original => {
  const mod = await original<typeof import("@agentproto/command-sandbox")>()
  real.closes = mod.resolveCommandSandbox()?.closesThisMachine === true
  return real.closes ? mod : { ...mod, resolveCommandSandbox: () => ({ id: "test", closesThisMachine: true, wrap: (argv: string[]) => argv }) }
})

// Real daemons, several calls each: the usual 5 s is too close on a loaded machine.
vi.setConfig({ testTimeout: 20_000 })
// The same goes for what is waited for: the usual limit is 1 s.
const waitFor = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: 15_000 })

const APP = "@acme/app", OTHER = "@acme/other"
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

let home = "", workspace = "", appDir = "", otherDir = ""
let gateway: GatewayHandle
let starts: StartOptions[]
/** Whether the harness can run without its built-in tools. */
let canRunBare = true
/** What the agents wait for before they end their turn. */
let working: Promise<void> | undefined

const emitApp = async (id: string): Promise<string> => {
  const dir = await mkdtemp(join(home, "app-"))
  await defineApp({
    id, name: id,
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "Worker.", model: "claude-sonnet-5", workflows: [{ ref: "own" }] }), body: "Work." }],
    workflows: [defineWorkflow({ id: "own", name: "Own", description: "Own.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "agent", adapter: "mock", prompt: "Work." }] } as never)],
  } as never).emit(dir)
  return dir
}

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "app-door-gw-")))
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  await import("../index.js")
}, 60_000)
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

beforeEach(async () => {
  starts = []
  canRunBare = true
  working = undefined
  workspace = await mkdtemp(join(home, "ws-"))
  await mkdir(join(workspace, ".agentproto"), { recursive: true })
  await writeFile(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
  const dot = process.env.AGENTPROTO_HOME as string
  await mkdir(dot, { recursive: true })
  await rm(join(dot, "apps.json"), { force: true })
  await writeFile(join(dot, "config.json"), JSON.stringify({ apps: { door: true } }))
  const { initDataRoot } = await import("../apps/data-markers.js")
  initDataRoot(join(dot, "app-data"))
  appDir = await emitApp(APP)
  otherDir = await emitApp(OTHER)
  await open()
  for (const dir of [appDir, otherDir]) await operator("app_install", { dir })
}, 60_000)
afterEach(async () => { await gateway?.stop() })

async function open(): Promise<void> {
  const { createGateway } = await import("../index.js")
  // Of this test only: the run of a workflow may start its step again once its daemon has stopped, while the next test counts.
  const mine = starts
  gateway = await createGateway({
    workspace, specs: [], port: await freePort(), boot: false, persist: false, persistPath: join(home, "sessions.json"),
    resolveAgentAdapter: async () => ({
      commandPreview: "mock", supportsFsZones: true, closesLocalPorts: true, ...(canRunBare ? { nativeToolsOff: true } : {}),
      startSession: async (o: StartOptions): Promise<AgentSessionLike> => {
        mine.push(o)
        // No `pid` here, or give `waitFor` less than 5 s: the watch on an agent's program (`apps/door/liveness.ts`, every 5 s) would
        // close the access in place of the end of the session, and hide a session that ends without closing it.
        return { sessionId: `acp_${starts.length}`, async *send() { await working; yield { kind: "turn-end", reason: "completed" } as never }, async cancel() {}, async close() {} }
      },
    }) as never,
  })
}

type Answer = { isError: boolean; text: string }
const withClient = async <T>(url: string, headers: Record<string, string>, fn: (c: Client) => Promise<T>): Promise<T> => {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  try { return await fn(client) } finally { await client.close() }
}
const callWith = async (c: Client, name: string, args: Record<string, unknown>): Promise<Answer> => {
  const r = (await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
  return { isError: r.isError === true, text: r.content.map(x => x.text).join("\n") }
}
const operator = async (name: string, args: Record<string, unknown>): Promise<Answer> => {
  const r = await withClient(`${gateway.url}/mcp`, {}, c => callWith(c, name, args))
  expect(r.isError, r.text).toBe(false)
  return r
}
/** Starts the app's agent and gives what its harness was started with. */
const runApp = async (prompt = "Work."): Promise<StartOptions> => {
  const before = starts.length
  await operator("app_run", { appId: APP, prompt })
  await waitFor(() => expect(starts.length).toBeGreaterThan(before))
  return starts.at(-1)!
}
const sessionIdOf = (o: StartOptions): string => o.env!.AGENTPROTO_SESSION_ID!
/** Speaks as the agent: with the mount it was given, and whatever it adds. */
const asAgent = <T>(o: StartOptions, fn: (c: Client) => Promise<T>, extra: Record<string, string> = {}): Promise<T> => {
  const m = o.mcpServers!.find(s => s.name === "agentproto")!
  return withClient(m.ref!, { ...(m.headers as Record<string, string>), ...extra }, fn)
}

describe("the session of an app, with apps.door on", () => {
  it("is given an access of its own, and a machine closed but for it", async () => {
    const o = await runApp()
    const port = Number(new URL(o.mcpServers![0]!.ref!).port)
    expect(port).not.toBe(Number(new URL(gateway.url).port))
    expect(o.mcpServers).toHaveLength(1)
    expect(o.fsZones!.localPorts).toEqual([port])
    // What the daemon records and shows of the session holds neither the port nor the secret.
    const secret = (o.mcpServers![0]!.headers as Record<string, string>).authorization!.slice(7)
    const shown = JSON.stringify(gateway.sessions.get(sessionIdOf(o)))
    expect(shown).toContain(APP)
    expect(shown).not.toContain(secret)
  })

  it("lists the open tools and nothing else, and no resource", async () => {
    const o = await runApp()
    const listed = await asAgent(o, async c => {
      // What it announces is what it answers.
      expect(Object.keys(c.getServerCapabilities() ?? {})).toEqual(["tools"])
      return (await c.listTools()).tools.map(t => t.name)
    })
    expect(listed.sort()).toEqual([...APP_SESSION_TOOLS].sort())
  })

  it("serves an open tool, and refuses a closed one and the app next door", async () => {
    const o = await runApp()
    await writeFile(join(appDir, "note.txt"), "hello")
    await asAgent(o, async c => {
      const read = await callWith(c, "file_read", { path: join(appDir, "note.txt") })
      expect(read.isError, read.text).toBe(false)
      expect(read.text).toContain("hello")
      expect((await callWith(c, "app_data_write", { appId: APP, path: "a.txt", content: "1" })).isError).toBe(false)
      for (const [tool, args] of [["session_list", {}], ["agent_start", { adapter: "mock", prompt: "x" }], ["app_data_list", { appId: OTHER }], ["app_data_write", { appId: OTHER, path: "a.txt", content: "1" }]] as const) {
        const r = await callWith(c, tool, args)
        expect(r.isError, tool).toBe(true)
        expect(r.text, tool).toContain("app_door")
      }
      expect((await callWith(c, "file_read", { path: join(otherDir, ".agentproto", "APP.md") })).isError).toBe(true)
    })
    expect(starts).toHaveLength(1)
  })

  it("is still judged by what its session is refused, for every open tool", async () => {
    const o = await runApp()
    const session = gateway.sessions.get(sessionIdOf(o))!
    const { countedToolNames } = await import("../operator-proof/reserved-acts.js")
    await asAgent(o, async c => {
      const { tools } = await c.listTools()
      expect(tools).toHaveLength(APP_SESSION_TOOLS.size)
      for (const { name, inputSchema } of tools) {
        // The least the tool's own schema accepts, so that the call gets as far as the refusal.
        const fields = (inputSchema.properties ?? {}) as Record<string, { type?: string; enum?: unknown[]; pattern?: string }>
        const args = Object.fromEntries((inputSchema.required ?? []).map(k => [k, k === "appId" ? APP : k === "url" ? "https://acme.test/" : fields[k]?.pattern?.startsWith("^tj_") ? "tj_9f3a1c2e" : (fields[k]?.enum?.[0] ?? ({ array: [], object: {}, number: 1, integer: 1, boolean: true } as Record<string, unknown>)[fields[k]?.type ?? ""] ?? "x")]))
        Object.assign(session, { toolDenyGrants: [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${name}` }] }] })
        const r = await callWith(c, name, args)
        expect(r.isError, `${name}: ${r.text}`).toBe(true)
        expect(r.text, name).toContain("tool_denied")
        expect(countedToolNames().has(name), name).toBe(true)
      }
    })
  })

  it("stays the app's whatever identity it adds", async () => {
    const o = await runApp()
    const plain = gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: { sessionId: "p", async *send() {}, async cancel() {}, async close() {} }, adapterSlug: "mock" }).id
    const claims = { [SESSION_TOKEN_HEADER]: mintSessionToken(plain), "x-agentproto-caller-session-id": plain }
    // The same claims are worth that session's tools at the daemon's usual address.
    expect((await withClient(`${gateway.url}/mcp`, claims, c => c.listTools())).tools.length).toBeGreaterThan(APP_SESSION_TOOLS.size)
    await asAgent(o, async c => {
      expect((await c.listTools()).tools).toHaveLength(APP_SESSION_TOOLS.size)
      expect((await callWith(c, "session_list", {})).text).toContain("app_door")
      expect((await callWith(c, "file_read", { path: join(workspace, ".agentproto", "allowed-commands.json") })).isError).toBe(true)
    }, claims)
  })

  it("gets the same for a workflow step, for the child of its session and after a restart, each time a new access", async () => {
    const o = await runApp()
    const id = sessionIdOf(o)
    await operator("session_restart", { sessionId: id })
    const again = starts.at(-1)!
    expect(starts.length).toBe(2)
    expect(again.mcpServers![0]!.ref).not.toBe(o.mcpServers![0]!.ref)
    expect(again.fsZones!.localPorts).toHaveLength(1)
    expect(await asAgent(again, async c => (await c.listTools()).tools.length)).toBe(APP_SESSION_TOOLS.size)
    await withClient(`${gateway.url}/mcp?callerSessionId=${sessionIdOf(again)}`, {}, c => callWith(c, "agent_start", { adapter: "mock", prompt: "x" }))
    await waitFor(() => expect(starts.length).toBe(3))
    expect(starts[2]!.fsZones!.localPorts).toHaveLength(1)
    const { workflows } = matter(await readFile(join(appDir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
    // The step keeps its access while it works, and loses it with its session.
    let finish = (): void => {}
    working = new Promise(resolve => { finish = resolve })
    await operator("workflow_run_file", { path: join(appDir, workflows[0]!.path) })
    await waitFor(() => expect(starts.length).toBe(4))
    const step = starts[3]!
    // Its access is its only way in: at the daemon's usual address it is not one of the sessions excused for having no token.
    const { sessionStartedWithoutToken } = await import("../sessions/credentials.js")
    expect(sessionStartedWithoutToken(sessionIdOf(step))).toBe(false)
    expect(step.fsZones!.localPorts).toHaveLength(1)
    expect(await asAgent(step, async c => (await c.listTools()).tools.length)).toBe(APP_SESSION_TOOLS.size)
    finish()
    await waitFor(async () => { await expect(asAgent(step, c => c.listTools())).rejects.toThrow() })
  })

  it("loses its access when it ends, and when the daemon stops", async () => {
    const o = await runApp()
    await operator("agent_kill", { sessionId: sessionIdOf(o) })
    await waitFor(async () => { await expect(asAgent(o, c => c.listTools())).rejects.toThrow() })
    const next = await runApp("Work again.")
    expect(await asAgent(next, async c => (await c.listTools()).tools.length)).toBe(APP_SESSION_TOOLS.size)
    await gateway.stop()
    await expect(asAgent(next, c => c.listTools())).rejects.toThrow()
  })

  it("leaves a session of no app as it was", async () => {
    await operator("agent_start", { adapter: "mock", prompt: "x", cwd: workspace })
    await waitFor(() => expect(starts.length).toBe(1))
    expect(starts[0]!.fsZones).toBeUndefined()
    expect(starts[0]!.mcpServers![0]!.ref).toContain(gateway.url)
  })
})

describe.each([[true], [false]])("an agent of an app that runs without the harness's built-in tools, with apps.door %s", door => {
  const BARE = "@acme/bare"
  let dir = ""
  beforeEach(async () => {
    await gateway.stop()
    await writeFile(join(process.env.AGENTPROTO_HOME as string, "config.json"), JSON.stringify({ apps: { door } }))
    await open()
    dir = await mkdtemp(join(home, "app-"))
    await defineApp({
      id: BARE, name: BARE,
      agents: [{ agent: defineAgent({ schema: "agent/v1", id: "bare", description: "Bare.", model: "claude-sonnet-5", tools: ["file_read"], workflows: [{ ref: "bare-step" }], metadata: { harness: "mock", agentproto: { nativeTools: "none" } } }), body: "Work." }],
      workflows: [defineWorkflow({ id: "bare-step", name: "Bare", description: "Bare.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "agent", agent: { ref: "bare" }, prompt: "Work." }] } as never)],
    } as never).emit(dir)
    await operator("app_install", { dir })
  }, 60_000)

  const runStep = async (): Promise<unknown> => {
    const { workflows } = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
    return operator("workflow_run_file", { path: join(dir, workflows[0]!.path) })
  }
  const nativeToolsOf = (o: StartOptions): unknown => (o as { nativeTools?: unknown }).nativeTools

  it("is started that way when it is run, restarted, and in the step of a workflow", async () => {
    working = new Promise(() => {}) // the sessions stay, so that they can be looked at
    await operator("app_run", { appId: BARE, prompt: "Work." })
    await waitFor(() => expect(starts.length).toBe(1))
    await operator("session_restart", { sessionId: sessionIdOf(starts[0]!) })
    await waitFor(() => expect(starts.length).toBe(2))
    await runStep()
    await waitFor(() => expect(starts.length).toBe(3))
    for (const [i, o] of starts.entries()) {
      expect(nativeToolsOf(o), String(i)).toBe("none")
      expect(o.fsZones!.localPorts?.length, String(i)).toBe(door ? 1 : undefined)
    }
    for (const o of [starts[1]!, starts[2]!]) {
      await waitFor(() => expect(gateway.sessions.get(sessionIdOf(o))?.toolRestrictions).toEqual({ allowTools: ["file_read"], native: "none" }))
      if (door) expect(await asAgent(o, async c => (await c.listTools()).tools.map(t => t.name))).toEqual(["file_read"])
    }
  })

  it("does not start on a harness that cannot do it", async () => {
    canRunBare = false
    await withClient(`${gateway.url}/mcp`, {}, async c => {
      expect((await callWith(c, "app_run", { appId: BARE, prompt: "Work." })).text).toMatch(/without built-in tools/)
    })
    await runStep()
    await waitFor(async () => expect((await operator("workflow_list", {})).text).toMatch(/"status": *"failed"/))
    expect(starts).toEqual([])
  })
})

describe.each([[true], [false]])("the tools of apps served on their own address, with apps.door %s", door => {
  const MINE = "@acme/desk", THEIRS = "@acme/ledger"
  let mineDir = ""
  /** The operator with their proof: these apps answer to nothing less. */
  const proven = async (name: string, args: Record<string, unknown>): Promise<Answer> => {
    ensureOperatorCredentialFile()
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`), {
      fetch: (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...operatorCredentialHeaders({ url: String(url), method: init?.method ?? "GET", ...(init?.body ? { body: init.body as string } : {}), env: {} }) } }),
    }))
    try {
      const r = await callWith(client, name, args)
      expect(r.isError, r.text).toBe(false)
      return r
    } finally { await client.close() }
  }
  const front = async (dir: string, yaml: string): Promise<void> => {
    const manifest = join(dir, ".agentproto", "APP.md")
    await writeFile(manifest, (await readFile(manifest, "utf8")).replace(/^---\n/, `---\n${yaml}\n`))
  }
  /** An app that exposes its workflow, a read tool `<prefix>_list` and a write tool `<prefix>_put`; both tools answer with the app's id. */
  const exposing = async (id: string, prefix: string): Promise<string> => {
    const dir = await emitApp(id)
    await front(dir, `exposes:\n  prefix: ${prefix}\n  workflows: [own]\n  tools:\n    - { id: ${prefix}.list, access: read, description: "List." }\n    - { id: ${prefix}.put, access: write, description: "Put." }`)
    for (const tool of [`${prefix}.list`, `${prefix}.put`]) {
      const put = async (kind: string, name: string, file: string, data: Record<string, unknown>): Promise<void> => {
        await mkdir(join(dir, ".agentproto", kind, name), { recursive: true })
        await writeFile(join(dir, ".agentproto", kind, name, file), matter.stringify("", { id: name, name, description: "Made up.", version: "1.0.0", ...data }))
      }
      const nothing = { type: "object", properties: {} }
      await put("tools", tool, "TOOL.md", { schema: "agentproto/tool/v1", inputs: nothing, outputs: nothing, ...(tool.endsWith("put") ? { tags: ["mutator"] } : {}) })
      await put("drivers", `${tool}-cli`, "DRIVER.md", {
        schema: "agentproto/driver/v1", kind: "cli", metadata: { cli: { bin: process.execPath } },
        implements: [{ tool, version: "*", metadata: { cli: { argv: ["-e", `console.log(JSON.stringify({ from: ${JSON.stringify(id)} }))`], outputFormat: "json" } } }],
      })
    }
    await proven("app_install", { dir })
    return dir
  }
  beforeEach(async () => {
    await gateway.stop()
    await writeFile(join(process.env.AGENTPROTO_HOME as string, "config.json"), JSON.stringify({ apps: { door, isolated: [MINE, THEIRS] } }))
    await open()
    mineDir = await exposing(MINE, "desk")
    await exposing(THEIRS, "ledger")
    working = new Promise(() => {}) // the sessions stay, so that they can speak
  }, 60_000)

  const next = async (act: () => Promise<unknown>): Promise<StartOptions> => {
    const before = starts.length
    await act()
    await waitFor(() => expect(starts.length).toBe(before + 1))
    return starts.at(-1)!
  }
  type Who = "run" | "restarted" | "child"
  /** Looks at the app's session as it is run, once restarted, and at a child it starts, each while it is there. */
  const eachSession = async (look: (o: StartOptions, who: Who) => Promise<void>): Promise<void> => {
    const run = await next(() => proven("app_run", { appId: MINE, prompt: "Work." }))
    await look(run, "run")
    const restarted = await next(() => proven("session_restart", { sessionId: sessionIdOf(run) }))
    await look(restarted, "restarted")
    const start = (c: Client): Promise<Answer> => callWith(c, "agent_start", { adapter: "claude-code", prompt: "x" })
    await look(await next(() => (door ? withClient(`${gateway.url}/mcp?callerSessionId=${sessionIdOf(restarted)}`, {}, start) : asAgent(restarted, start))), "child")
  }
  const as = (o: StartOptions, name: string, args: Record<string, unknown> = {}): Promise<Answer> => asAgent(o, c => callWith(c, name, args))
  const callOf = (callerAppId: string, workflow = "own"): Record<string, unknown> => ({ callerAppId, appId: THEIRS, workflow, timeoutMs: 200 })
  const refused = (r: Answer, code: string, what: string): void => {
    expect(r.isError, `${what}: ${r.text}`).toBe(true)
    expect(r.text, what).toContain(door ? "app_door" : code)
  }

  const names = (o: StartOptions): Promise<string[]> => asAgent(o, async c => (await c.listTools()).tools.map(t => t.name))
  /** The answer with the name asked for left out. */
  const without = (r: Answer, name: string): string => r.text.replaceAll(name, "")
  const declare = async (entry: string): Promise<void> => {
    await front(mineDir, `requires:\n  apps:\n    - ${entry}`)
    await proven("app_install", { dir: mineDir })
  }
  /** What no declaration opens, and what this one does not name. */
  const closed = async (o: StartOptions, who: string): Promise<void> => {
    for (const [tool, args] of [["app_setup_status", { appId: THEIRS }], ["app_data_list", { appId: THEIRS }], ["app_state_list", { appId: THEIRS }], ["app_skill_get", { appId: THEIRS, skill: "x" }]] as const) {
      refused(await as(o, tool, args), "app_isolated", `${who} ${tool}`)
    }
    refused(await as(o, "ledger_list"), "tool_not_available", who)
  }

  it("are its own app's for a session of an app, and not another app's", async () => {
    await eachSession(async (o, who) => {
      const own = await as(o, "desk_list")
      if (door) refused(own, "", who)
      else expect(own.text, who).toBe(`{"from":"${MINE}"}`)
      expect((await as(o, "app_data_list", { appId: MINE })).isError, who).toBe(false)
      await closed(o, who)
      expect((await names(o)).filter(n => n.startsWith("ledger_")), who).toEqual([])
      refused(await as(o, "app_call", callOf(THEIRS)), "app_isolated", who)
      refused(await as(o, "app_call", callOf(MINE)), who === "child" ? "app_isolated" : "not-declared", who)
    })
  })

  it("are refused in the same words as those of an app that is not installed", async () => {
    await eachSession(async (o, who) => {
      const tool = await as(o, "ledger_list")
      expect(without(tool, "ledger_list"), who).toBe(without(await as(o, "ghosts_list"), "ghosts_list"))
      const status = await as(o, "app_setup_status", { appId: THEIRS })
      expect(status.text, who).toBe((await as(o, "app_setup_status", { appId: "@acme/ghosts" })).text)
      if (!door) for (const r of [tool, status]) expect(r.text, who).toContain("requires.apps")
      const mine = { ...callOf(MINE) }
      expect(without(await as(o, "app_call", mine), THEIRS), who).toBe(without(await as(o, "app_call", { ...mine, appId: "@acme/ghosts" }), "@acme/ghosts"))
    })
  })

  it("are also those its app's requires.apps names, and no other, for the app's own agent", async () => {
    await declare(`{ id: "${THEIRS}", tools: [ledger_put], workflows: [own] }`)
    await eachSession(async (o, who) => {
      const put = await as(o, "ledger_put")
      if (door || who === "child") refused(put, "tool_not_available", who)
      else expect(put.text, who).toBe(`{"from":"${THEIRS}"}`)
      await closed(o, who)
      refused(await as(o, "app_call", callOf(OTHER)), "app_isolated", who)
      refused(await as(o, "app_call", callOf(MINE, "other")), who === "child" ? "app_isolated" : "workflow-not-allowed", who)
      if (door || who === "child") return refused(await as(o, "app_call", callOf(MINE)), "app_isolated", who)
      // The workflow starts: its agent never ends its turn here, and is at home in its own app. The bound is reached with the run
      // still going, so the call returns the run reference (AIP-53 `app_call`), not an error.
      const theirs = await next(async () => {
        const started = await as(o, "app_call", callOf(MINE))
        expect(started.isError, `${who}: ${started.text}`).toBe(false)
        expect(started.text, who).toContain('"status":"running"')
      })
      expect(sessionIdOf(theirs)).not.toBe(sessionIdOf(o))
      const id = sessionIdOf(theirs)
      await withClient(`${gateway.url}/mcp?callerSessionId=${id}`, { [SESSION_TOKEN_HEADER]: mintSessionToken(id) }, async c => {
        expect((await callWith(c, "app_data_list", { appId: THEIRS })).isError, who).toBe(false)
        refused(await callWith(c, "app_setup_status", { appId: MINE }), "app_isolated", who)
      })
    })
  })

  it("follow what was installed, not what the app's folder says since, and need the other app to expose them", async () => {
    await declare(`{ id: "${THEIRS}", optional: true, tools: [ledger_put, ledger_gone] }`)
    await eachSession(async (o, who) => {
      refused(await as(o, "ledger_put"), "tool_not_available", who)
      if (who !== "run") return
      const manifest = join(mineDir, ".agentproto", "APP.md")
      await writeFile(manifest, (await readFile(manifest, "utf8")).replace(", ledger_gone]", ", ledger_list], workflows: [own]"))
      refused(await as(o, "ledger_put"), "tool_not_available", who)
      refused(await as(o, "app_call", callOf(MINE)), "workflow-not-allowed", who)
    })
  })

  it("are judged on the sessions that launched it, and closed when its app cannot be told", async () => {
    const run = sessionIdOf(await next(() => proven("app_run", { appId: MINE, prompt: "Work." })))
    const born = (more: Record<string, unknown>): string =>
      gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: { sessionId: "p", async *send() {}, async cancel() {}, async close() {} }, adapterSlug: "mock", ...more }).id
    const reached = async (id: string): Promise<boolean[]> =>
      withClient(`${gateway.url}/mcp?callerSessionId=${id}`, { [SESSION_TOKEN_HEADER]: mintSessionToken(id) }, async c => {
        const out: boolean[] = []
        for (const [tool, args] of [["desk_list", {}], ["app_setup_status", { appId: MINE }], ["ledger_list", {}], ["app_setup_status", { appId: THEIRS }]] as const) out.push(!(await callWith(c, tool, args)).isError)
        return out
      })
    const child = born({ parentSessionId: run })
    for (const more of [{ parentSessionId: run }, { launchedBySessionId: run }, { parentSessionId: born({}), launchedBySessionId: child }]) {
      expect(await reached(born(more)), JSON.stringify(more)).toEqual([true, true, false, false])
    }
    const broken = born({ meta: { appBoundary: "{" } })
    for (const id of [broken, born({ parentSessionId: broken }), born({ launchedBySessionId: broken })]) expect(await reached(id)).toEqual([false, false, false, false])
    // A session of no app, launched by one of no app.
    expect(await reached(born({ parentSessionId: born({}) }))).toEqual([true, true, true, true])
    // The launchers are read up to 16; past that the app cannot be told, for a session of no app too.
    let last = born({})
    for (let n = 1; n <= 16; n++) last = born({ parentSessionId: last })
    expect(await reached(last)).toEqual([true, true, true, true])
    expect(await reached(born({ parentSessionId: last }))).toEqual([false, false, false, false])
  })

  it("stay its app's when the session is continued afresh", async () => {
    await declare(`{ id: "${THEIRS}", tools: [ledger_put] }`)
    const run = await next(() => proven("app_run", { appId: MINE, prompt: "Work." }))
    const o = await next(() => proven("session_continue_fresh", { sessionId: sessionIdOf(run) }))
    expect(sessionIdOf(o)).not.toBe(sessionIdOf(run))
    expect((await as(o, "app_data_list", { appId: MINE })).isError).toBe(false)
    if (!door) {
      expect((await as(o, "desk_list")).text).toBe(`{"from":"${MINE}"}`)
      expect((await as(o, "ledger_put")).text).toBe(`{"from":"${THEIRS}"}`)
    }
    await closed(o, "fresh")
  })

  it("stay open to the operator", async () => {
    expect((await proven("ledger_list", {})).text).toBe(`{"from":"${THEIRS}"}`)
    expect((await proven("app_setup_status", { appId: THEIRS })).isError).toBe(false)
  })
})

describe("a program confined as the app's session is", () => {
  it.skipIf(process.platform !== "darwin")("reaches its access, and not the daemon's usual address", async () => {
    if (!real.closes) return expect.fail("this Mac has no sandbox to test with")
    const o = await runApp()
    const { resolveCommandSandbox } = await import("@agentproto/command-sandbox")
    const m = o.mcpServers![0]!
    const port = new URL(gateway.url).port
    const init = { method: "POST", headers: { ...m.headers, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }
    const child = `const t=${JSON.stringify([[m.ref, init], ...["127.0.0.1", "localhost", "[::1]", "0.0.0.0"].map(h => [`http://${h}:${port}/health`, {}])])};Promise.all(t.map(([u,i])=>fetch(u,i).then(r=>r.status,e=>e.cause?.code??String(e)))).then(x=>console.log(JSON.stringify(x)))`
    const run = (zones: StartOptions["fsZones"]) => new Promise<unknown[]>((resolve, reject) => {
      const [bin, ...args] = resolveCommandSandbox()!.wrap([process.execPath, "-e", child], { workspace: appDir, extraReadPaths: [join(process.execPath, "..", "..")], zones: zones!, network: "allow" }) as [string, ...string[]]
      const c = spawn(bin, args, { cwd: appDir })
      let out = "", err = ""
      c.stdout.on("data", d => (out += d)); c.stderr.on("data", d => (err += d))
      c.on("close", () => { try { resolve(JSON.parse(out)) } catch { reject(new Error(err)) } })
    })
    const { localPorts: _closed, ...before } = o.fsZones!
    expect((await run(before)).slice(0, 2)).toEqual([200, 200]) // the program itself works
    const answers = await run(o.fsZones)
    expect(answers[0]).toBe(200)
    expect(answers.slice(1)).toEqual(["EPERM", "EPERM", "EPERM", "EPERM"])
  })

  it.skipIf(process.platform !== "darwin")("a command the session runs reaches nothing on this machine", async () => {
    const o = await runApp()
    const script = `Promise.all(["${gateway.url}/health","${o.mcpServers![0]!.ref}"].map(u=>fetch(u).then(r=>r.status,e=>e.cause?.code))).then(x=>console.log(JSON.stringify(x)))`
    const r = await asAgent(o, c => callWith(c, "command_execute", { command: process.execPath.includes("node") ? "node" : process.execPath, args: ["-e", script] }))
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain('[\\"EPERM\\",\\"EPERM\\"]')
  })
})

it("the files of the daemon hold no secret of an access", async () => {
  const o = await runApp()
  const secret = (o.mcpServers![0]!.headers as Record<string, string>).authorization!.slice(7)
  const { readdir } = await import("node:fs/promises")
  for (const f of await readdir(process.env.AGENTPROTO_HOME as string, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) expect(await readFile(join(f.parentPath, f.name), "utf8"), f.name).not.toContain(secret)
  }
})
