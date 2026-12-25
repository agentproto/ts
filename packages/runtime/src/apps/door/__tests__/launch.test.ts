/** What the start of an app's session becomes with `apps.door` on, and when it does not start. */

import { spawn } from "node:child_process"
import { Server } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { agentprotoConfigSchema, findConfigKey, validateConfig, validateConfigKeyValue } from "../../../config/config-schema.js"
import { SESSION_ID_ENV } from "../../../sessions/env.js"
import { mintSessionToken, verifySessionToken } from "../../../sessions/credentials.js"
import { stageSpawningCaller } from "../../../spawn/caller-context.js"
import { boundaryMeta, type AppBoundary } from "../../boundary.js"
import { createAppDoors, type AppDoors } from "../doors.js"
import { localServices, planMounts, type StartOptions } from "../launch.js"
import { readDoorSetting } from "../setting.js"

const DAEMON = "http://127.0.0.1:18790/mcp"
const mount = (name: string, ref: string) => ({ name, transport: "http" as const, ref })
const zones = { readOnly: ["/app"], writable: ["/data"] }
const boundary = { appId: "@acme/app", root: "/app", readOnly: ["/app"], writable: ["/data"], hidden: [], enforce: "best-effort" } as AppBoundary

describe("planMounts", () => {
  it("finds the daemon under any of its names, keeps its lists, and leaves out what else is served on this machine", () => {
    const stdio = { name: "local", transport: "stdio" as const, command: "node" } as never
    const plan = planMounts([
      mount("agentproto", "http://localhost:18790/mcp/caller/sess_a?denyTools=agent_start,agent_prompt&allowTools=file_read&callerSessionId=sess_a"),
      mount("remote", "https://mcp.acme.test/mcp"), stdio,
      mount("imported", "http://127.0.0.1:18790/mcp/imported/x"), mount("orchestrator", "http://127.0.0.1:18790/mcp/orchestrator?scope=t"),
      mount("other", "http://[::1]:9000/mcp"), mount("zero", "http://0.0.0.0:9000/mcp"), mount("sub", "http://a.localhost:9000/mcp"),
    ], DAEMON)
    expect(plan.daemon).toEqual({ name: "agentproto", lists: { denyTools: new Set(["agent_start", "agent_prompt"]), allowTools: new Set(["file_read"]) } })
    expect(plan.kept.map(m => m.name)).toEqual(["remote", "local"])
    expect(plan.dropped).toEqual(["imported", "orchestrator", "other", "zero", "sub"])
  })
})

it("localServices names the setting, never its value", () => {
  const found = localServices({ cwd: "/", env: { HTTPS_PROXY: "http://user:secret@127.0.0.1:1", OK: "https://acme.test" }, options: { base_url: "http://localhost:4000/v1" } } as unknown as StartOptions)
  expect(found).toEqual(["HTTPS_PROXY", "base_url"])
})

it("localServices looks at what an app's session inherits, unless the start replaces it, and at all the start gives", () => {
  const inherited = { OLLAMA_HOST: "localhost", ANTHROPIC_BASE_URL: "http://localhost.:4000", HTTPS_PROXY: "http://127.0.0.1:1", https_proxy: "localhost:1", PATH: "/usr/bin" }
  const of = (env: Record<string, string>) => localServices({ cwd: "/", env } as unknown as StartOptions, inherited)
  expect(of({})).toEqual(["HTTPS_PROXY", "https_proxy"])
  const elsewhere = { HTTPS_PROXY: "http://proxy.acme.test:1", https_proxy: "http://proxy.acme.test:1" }
  expect(of(elsewhere)).toEqual([])
  expect(of({ ...elsewhere, OLLAMA_HOST: "localhost", ANTHROPIC_BASE_URL: "http://localhost:4000" })).toEqual(["OLLAMA_HOST", "ANTHROPIC_BASE_URL"])
})

it("apps.door: only false or nothing is off", () => {
  const warn = vi.fn()
  expect([undefined, {}, { door: false }, { door: true }, { door: "false" }, { door: 0 }].map(v => readDoorSetting(v, warn))).toEqual([false, false, false, true, true, true])
  expect(warn).toHaveBeenCalledTimes(2)
})

it("apps.door in the configuration: declared, off by default, edited by hand and applied on restart; a wrong value reaches the reading above", () => {
  const key = findConfigKey("apps.door")
  expect(key).toMatchObject({ writable: false, apply: "restart", default: false, section: findConfigKey("apps.isolated")!.section })
  expect(validateConfigKeyValue("apps.door", true).ok).toBe(false)
  expect(validateConfig({ apps: { door: "yes" } }).ok).toBe(true)
  expect((agentprotoConfigSchema.parse({ apps: { door: "yes" } }).apps as { door?: unknown }).door).toBe("yes")
})

describe("the start of a session", () => {
  let doors: AppDoors
  let closes = true
  let unstage: () => void
  let started: StartOptions[]
  let fail = false
  let disconnected: Array<(err: Error) => void>
  let program: { pid?: number; isConnected?: () => boolean; silent?: boolean }
  const closed = vi.fn(async () => {})
  const entry = { supportsFsZones: true, closesLocalPorts: true }
  const start = async (over: Partial<StartOptions> = {}, adapter: object = entry) => {
    const { resolveAgentAdapter } = doors.options({
      resolveAgentAdapter: (async () => ({
        ...adapter,
        startSession: async (o: StartOptions) => {
          started.push(o)
          if (fail) throw new Error("no start")
          const { silent, ...rest } = program
          return { sessionId: "x", close: closed, ...rest, ...(silent ? {} : { onDisconnect: (l: (err: Error) => void) => { disconnected.push(l) } }) }
        },
      })) as never,
    }) as unknown as { resolveAgentAdapter: (slug: string) => Promise<{ startSession: (o: StartOptions) => Promise<{ close: () => Promise<void>; onDisconnect?: (listener: (err: Error) => void) => void }> }> }
    return (await resolveAgentAdapter("mock")).startSession({ cwd: "/app", env: { [SESSION_ID_ENV]: "sess_door" }, mcpServers: [mount("agentproto", DAEMON)], fsZones: zones, ...over } as StartOptions)
  }
  const status = async (o: StartOptions): Promise<number | "closed"> => {
    const m = o.mcpServers![0]!
    return fetch(m.ref!, { method: "POST", headers: { ...m.headers, "content-type": "application/json" }, body: "[]" }).then(r => r.status, () => "closed" as const)
  }

  beforeEach(() => {
    started = []; fail = false; closes = true; disconnected = []; program = {}; closed.mockClear()
    unstage = stageSpawningCaller("sess_door", { meta: boundaryMeta(boundary) })
    doors = createAppDoors({ closesThisMachine: () => closes, log: () => {}, watchMs: 20 })
    doors.configure(true, DAEMON)
    doors.attach({ factory: vi.fn() as never, serve: vi.fn() })
  })
  afterEach(async () => { unstage(); await doors.detach() })

  it("points the daemon mount at an access of its own and closes the machine's other addresses", async () => {
    const token = mintSessionToken("sess_door")
    await start({ env: { [SESSION_ID_ENV]: "sess_door", AGENTPROTO_SESSION_TOKEN_FILE: "/x", KEEP: "1" } })
    const o = started[0]!
    const port = Number(new URL(o.mcpServers![0]!.ref!).port)
    expect(o.mcpServers).toEqual([{ name: "agentproto", transport: "http", ref: `http://127.0.0.1:${port}/mcp`, headers: { authorization: expect.stringMatching(/^Bearer [\w-]{43}$/) } }])
    expect(o.fsZones).toEqual({ ...zones, localPorts: [port] })
    expect(o.env).toEqual({ [SESSION_ID_ENV]: "sess_door", KEEP: "1" })
    expect(verifySessionToken(token)).toBeUndefined()
    expect(await status(o)).toBe(400) // the secret is the right one
  })

  it("opens no port for a session without a daemon mount", async () => {
    await start({ mcpServers: [] })
    expect(started[0]!.fsZones!.localPorts).toEqual([])
  })

  it("a new start never uses the port or the secret of an earlier one, which is closed", async () => {
    await start(); await start()
    const [a, b] = started as [StartOptions, StartOptions]
    expect(b.mcpServers![0]!.headers).not.toEqual(a.mcpServers![0]!.headers)
    expect(await status(a)).toBe("closed")
    expect(await status(b)).toBe(400)
  })

  it("closes the access with the session, on a lost connection, on a failed start and with the daemon", async () => {
    const session = await start()
    await session.close()
    expect(closed).toHaveBeenCalledOnce()
    expect(await status(started[0]!)).toBe("closed")
    const second = await start()
    const told = vi.fn()
    second.onDisconnect!(told)
    for (const l of disconnected) l(new Error("gone"))
    expect(told).toHaveBeenCalledOnce()
    await vi.waitFor(async () => expect(await status(started[1]!)).toBe("closed"))
    fail = true
    await expect(start()).rejects.toThrow("no start")
    expect(await status(started[2]!)).toBe("closed")
    fail = false
    await start()
    await doors.detach()
    expect(await status(started[3]!)).toBe("closed")
    await expect(start()).rejects.toThrow(/not serving/)
  })

  it("does not start, and leaves no port open, when the daemon stops while the access opens", async () => {
    const listen = Server.prototype.listen
    let opened: Server | undefined
    const spy = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server, ...args: unknown[]) {
      opened = this
      void doors.detach()
      return listen.apply(this, args as never)
    } as never)
    try { await expect(start()).rejects.toThrow(/is stopping/) } finally { spy.mockRestore() }
    expect(opened!.listening).toBe(false)
    expect(started).toEqual([])
  })

  it.each(["HTTPS_PROXY", "https_proxy"])("does not start when the daemon's own %s, which the session inherits, is on this machine", async name => {
    vi.stubEnv(name, "http://127.0.0.1:3128")
    try { await expect(start()).rejects.toThrow(new RegExp(name)) } finally { vi.unstubAllEnvs() }
    expect(started).toEqual([])
  })

  it("starts when only a variable the session does not inherit names a service of this machine", async () => {
    vi.stubEnv("OLLAMA_HOST", "localhost")
    try { await start() } finally { vi.unstubAllEnvs() }
    expect(started).toHaveLength(1)
  })

  it("closes the access when the program dies and nothing says so", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    program = { pid: child.pid!, silent: true }
    await start()
    await new Promise(r => setTimeout(r, 100))
    expect(await status(started[0]!)).toBe(400) // open while it runs
    child.kill("SIGKILL")
    await vi.waitFor(async () => expect(await status(started[0]!)).toBe("closed"))
    expect(closed).not.toHaveBeenCalled()

    // A program that is still there, but does not answer any more.
    let connected = true
    program = { pid: process.pid, isConnected: () => connected, silent: true }
    await start()
    expect(await status(started[1]!)).toBe(400)
    connected = false
    expect([403, "closed"]).toContain(await status(started[1]!)) // refused at once, before the watch sees it
    await vi.waitFor(async () => expect(await status(started[1]!)).toBe("closed"))
  })

  it.each([
    ["the machine cannot be closed", {}, entry, () => { closes = false }, /cannot close its own addresses/],
    ["the harness has no zones", { fsZones: undefined }, entry, () => {}, /cannot be confined/],
    ["the harness does not close the machine", {}, { supportsFsZones: true }, () => {}, /does not run with this machine's own addresses closed/],
    ["its model is served on this machine", { env: { [SESSION_ID_ENV]: "sess_door", ANTHROPIC_BASE_URL: "http://127.0.0.1:4000" } }, entry, () => {}, /ANTHROPIC_BASE_URL/],
    ["the start names a model server of this machine", { env: { [SESSION_ID_ENV]: "sess_door", OLLAMA_HOST: "localhost" } }, entry, () => {}, /OLLAMA_HOST/],
    ["its app is not known", { env: { [SESSION_ID_ENV]: "sess_unknown" } }, entry, () => {}, /not known/],
  ] as Array<[string, Partial<StartOptions>, object, () => void, RegExp]>)("does not start when %s", async (_why, over, adapter, prepare, message) => {
    prepare()
    await expect(start(over, adapter)).rejects.toThrow(message)
    expect(started).toEqual([])
  })

  it("changes nothing for a session of no app, nor for anyone while the setting is off", async () => {
    const plain = { env: { [SESSION_ID_ENV]: "sess_plain" }, fsZones: undefined }
    await start(plain)
    expect(started[0]).toMatchObject({ mcpServers: [mount("agentproto", DAEMON)], env: plain.env })
    doors.configure(false, DAEMON)
    closes = false
    await start()
    expect(started[1]).toMatchObject({ mcpServers: [mount("agentproto", DAEMON)], fsZones: zones })
  })
})
