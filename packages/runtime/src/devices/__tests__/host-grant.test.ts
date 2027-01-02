import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import { readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HostGrant } from "@agentproto/pairing-host"
import type { SessionDescriptor } from "../../sessions/descriptor.js"
import { DAEMON_TOOL_NAMES } from "../../tools/daemon-tool-names.generated.js"
import { createHostGrantPolicy, type HostGrantPolicyOptions } from "../host-grant.js"

const controller = "controller-fingerprint"
const encoder = new TextEncoder()
const body = (value: unknown) => encoder.encode(JSON.stringify(value))
const signal = new AbortController().signal
const request = (path: string, method = "GET", data?: Uint8Array) => ({ path, method, body: data, signal })
const call = (name: string, args: object) => request("/device-spawn/mcp", "POST", body({
  jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
}))

let scratch: string
let root: string
let neighbor: string
let child: string
let grant: HostGrant
let stored: unknown
let enabled: boolean
let readable: boolean
let policy: ReturnType<typeof createHostGrantPolicy>
let sessions: Map<string, SessionDescriptor>
let launch: ReturnType<typeof vi.fn<HostGrantPolicyOptions["start"]>>

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "host-grant-")))
  root = join(scratch, "work")
  child = join(root, "sub")
  neighbor = join(scratch, "work-other")
  await mkdir(child, { recursive: true })
  await mkdir(neighbor)
  grant = { v: 1, actions: ["start", "prompt", "read", "stop"], folders: [root], confinement: "start-only" }
  stored = grant
  enabled = true
  readable = true
  sessions = new Map()
  launch = vi.fn<HostGrantPolicyOptions["start"]>(async (args, context) => {
    const cwd = await context.beforeStart(args.cwd)
    const descriptor = { id: "sess_child", cwd, hostGrantFingerprint: context.fingerprint, status: "running" } as SessionDescriptor
    sessions.set(descriptor.id, descriptor)
    return { ok: true, descriptor }
  })
  policy = createHostGrantPolicy({
    enabled: true,
    spawnAllowed: async () => enabled,
    readGrant: async () => {
      if (!readable) throw new Error("Unusable pairing record")
      return stored
    },
    workspaceFolder: async slug => slug === "allowed" ? child : slug === "other" ? neighbor : undefined,
    getSession: id => sessions.get(id),
    listSessions: () => [...sessions.values()],
    start: launch,
  })
})

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true })
})

async function refused(output: Response | { path: string } | undefined, code: string) {
  expect(output).toBeInstanceOf(Response)
  const response = output as Response
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ error: code, message: expect.any(String) })
}

describe("host pairing grants", () => {
  it("keeps the existing tunnel dispatch for pairings without a grant", async () => {
    stored = undefined
    expect(await policy.authorizeFrame(controller, "spawn")).toBeUndefined()
    expect(await policy.routeHttp(controller, request("/health"))).toBeUndefined()
    expect(await policy.routeHttp(controller, call("agent_start", { adapter: "test", cwd: child }))).toBeUndefined()
  })

  it("with managed grants disabled, a pairing without a grant keeps legacy dispatch", async () => {
    enabled = false
    stored = undefined
    expect(await policy.authorizeFrame(controller, "spawn")).toBeUndefined()
    expect(await policy.routeHttp(controller, request("/health"))).toBeUndefined()
    expect(await policy.routeHttp(controller, call("agent_start", { adapter: "test", cwd: child }))).toBeUndefined()
  })

  it("when disabled, ignores stored grants and does not read or validate them", async () => {
    const readGrant = vi.fn(async () => ({ v: 1, actions: ["start"], folders: [root], confinement: "start-only" } satisfies HostGrant))
    const spawnAllowed = vi.fn(async () => true)
    const p = createHostGrantPolicy({
      enabled: false,
      spawnAllowed,
      readGrant,
      workspaceFolder: async () => undefined,
      getSession: id => sessions.get(id),
      listSessions: () => [...sessions.values()],
      start: launch,
    })
    expect(await p.authorizeFrame(controller, "spawn")).toBeUndefined()
    expect(await p.routeHttp(controller, request("/health"))).toBeUndefined()
    expect(await p.routeHttp(controller, call("agent_start", { adapter: "test", cwd: child }))).toBeUndefined()
    expect(readGrant).not.toHaveBeenCalled()
    expect(spawnAllowed).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === "win32")("accepts the device bridge launch, then its prompt, read and stop calls", async () => {
    expect(await policy.routeHttp(controller, request("/device-spawn/mcp", "POST", body({
      jsonrpc: "2.0", id: 0, method: "initialize", params: {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "harness", version: "0.1.0" },
      },
    })))).toEqual({ path: "/mcp" })
    const args = { adapter: "test", workspaceSlug: "allowed", deviceBridge: true, role: "executor", mcpServers: [] }
    expect(await policy.routeHttp(controller, call("agent_start", args))).toMatchObject({ status: 200 })
    expect(launch).toHaveBeenCalledWith({ ...args, cwd: child }, expect.objectContaining({ fingerprint: controller }))

    for (const [tool, args] of [
      ["agent_prompt", { sessionId: "sess_child", prompt: "Continue." }],
      ["agent_output", { sessionId: "sess_child", lastN: 50 }],
      ["agent_kill", { sessionId: "sess_child" }],
      ["agent_interrupt", { sessionId: "sess_child" }],
      ["session_events_poll", {}],
      ["session_monitor", { sessionIds: ["sess_child"], event: "any", since: 9, timeoutMs: 49_000 }],
      ["session_usage", { idOrName: "sess_child" }],
    ] as const) {
      expect(await policy.routeHttp(controller, call(tool, args))).toEqual({ path: "/mcp" })
    }
    expect(await policy.routeHttp(controller, request("/device-spawn/sessions/sess_child/events/stream?since=0")))
      .toEqual({ path: "/sessions/sess_child/events/stream?since=0" })
    expect(await policy.routeHttp(controller, request("/device-prompt/sess_child?wait=false", "POST", body({
      prompt: "Continue.", queue: true,
    })))).toEqual({ path: "/sessions/sess_child/prompt?wait=false" })
  })

  it.skipIf(process.platform === "win32")("checks real directory boundaries and rejects worktree requests", async () => {
    const link = join(root, "outside")
    await symlink(neighbor, link, "dir")
    for (const cwd of [neighbor, link, "sub", `${root}/sub/../sub`]) {
      await refused(await policy.routeHttp(controller, call("agent_start", { adapter: "test", cwd })), "host_grant_folder")
    }
    await refused(await policy.routeHttp(controller, call("agent_start", {
      adapter: "test", cwd: child, worktree: { base: neighbor },
    })), "host_grant_folder")
    await refused(await policy.routeHttp(controller, call("agent_start", {
      adapter: "test", cwd: child, workspaceSlug: "other", deviceBridge: true,
    })), "host_grant_folder")
    expect(launch).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === "win32")("rechecks the folder immediately before launching", async () => {
    launch.mockImplementationOnce(async (args, context) => {
      await rm(child, { recursive: true, force: true })
      await symlink(neighbor, child, "dir")
      await context.beforeStart(args.cwd)
      throw new Error("Launch should have been refused")
    })
    await refused(await policy.routeHttp(controller, call("agent_start", { adapter: "test", cwd: child })), "host_grant_folder")
  })

  it("refuses enforced launches without a verified adapter boundary", async () => {
    grant.confinement = "enforced"
    await refused(await policy.routeHttp(controller, call("agent_start", { adapter: "test", cwd: child })), "host_grant_confinement")
    expect(launch).not.toHaveBeenCalled()
  })

  it("allows event polling only for owned session IDs and keeps the cursor-only call", async () => {
    sessions.set("sess_child", { id: "sess_child", cwd: root, hostGrantFingerprint: controller } as SessionDescriptor)
    expect(await policy.routeHttp(controller, call("session_events_poll", {}))).toEqual({ path: "/mcp" })
    expect(await policy.routeHttp(controller, call("session_events_poll", {
      since: 0, sessionIds: ["sess_child"], limit: 10,
    }))).toEqual({ path: "/mcp" })
    await refused(await policy.routeHttp(controller, call("session_events_poll", { since: 0 })), "host_grant_action")
    await refused(await policy.routeHttp(controller, call("session_events_poll", {
      since: 0, sessionIds: ["sess_child", "sess_missing"],
    })), "host_grant_session")
  })

  it.skipIf(process.platform === "win32")("reports a noncanonical grant root as unavailable", async () => {
    const link = join(scratch, "selected")
    await symlink(root, link, "dir")
    grant.folders = [link]
    expect(await policy.status(controller)).toEqual({ startAllowed: false, actions: [], confinement: null })
    await refused(await policy.routeHttp(controller, request("/device-spawn/status")), "host_grant_invalid")
  })

  it("uses the same refusal for local, foreign and missing sessions", async () => {
    sessions.set("sess_local", { id: "sess_local", cwd: root } as SessionDescriptor)
    sessions.set("sess_other", { id: "sess_other", cwd: root, hostGrantFingerprint: "another-controller" } as SessionDescriptor)
    for (const sessionId of ["sess_local", "sess_other", "sess_missing"]) {
      await refused(await policy.routeHttp(controller, call("agent_prompt", { sessionId, prompt: "Continue." })), "host_grant_session")
      await refused(await policy.routeHttp(controller, call("agent_kill", { sessionId })), "host_grant_session")
      await refused(await policy.routeHttp(controller, request(`/sessions/${sessionId}/events/stream`)), "host_grant_session")
    }
  })

  it("refuses every other registered tool, request path and channel operation", async () => {
    const allowed = new Set(["agent_start", "agent_prompt", "agent_interrupt", "agent_kill", "agent_output", "session_monitor", "session_events_poll", "session_usage"])
    for (const name of [...DAEMON_TOOL_NAMES, "future_tool"]) {
      if (!allowed.has(name)) await refused(await policy.routeHttp(controller, call(name, {})), "host_grant_action")
    }
    for (const path of ["/sessions", "/pairings", "/tools/agent_start", "/config", "/device-spawn/exec", "/mcp/imported/other", "/sessions/sess_child/pty", "/future"]) {
      await refused(await policy.routeHttp(controller, request(path)), "host_grant_action")
    }
    for (const frame of ["spawn", "stdin", "kill", "resize", "ws_open", "ws_message", "ws_close", "reconnect_soon", "future_frame"]) {
      expect(await policy.authorizeFrame(controller, frame)).toMatchObject({ code: "host_grant_action" })
    }
    expect(await policy.authorizeFrame(controller, "ping")).toBeUndefined()
  })

  it("does not grant access to new literal routes in the HTTP dispatcher", async () => {
    const directory = new URL("../../http/", import.meta.url)
    const discovered = new Set<string>()
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.parentPath.includes("__tests__")) continue
      const source = readFileSync(join(entry.parentPath, entry.name), "utf8")
      for (const match of source.matchAll(/\b(?:path|pathname)\s*===\s*["'](\/[\w/.-]+)["']/g)) {
        discovered.add(match[1]!)
      }
    }
    expect(discovered.size).toBeGreaterThan(20)
    for (const path of discovered) {
      await refused(await policy.routeHttp(controller, request(path)), "host_grant_action")
      if (path !== "/mcp") await refused(await policy.routeHttp(controller, request(path, "POST", body({}))), "host_grant_action")
    }
  })

  it("rejects tool argument expansion and alternate MCP method shapes", async () => {
    for (const data of [
      call("agent_start", { adapter: "test", cwd: child, parentSessionId: "sess_other" }),
      call("agent_start", { adapter: "test", cwd: child, orchestrator: true }),
      call("agent_start", { adapter: "test", cwd: child, hostGrantFingerprint: "other" }),
      call("agent_prompt", { sessionId: "sess_child", prompt: "Continue.", artifactDir: neighbor }),
      call("session_events_poll", { since: 1 }),
      call("session_monitor", { sessionIds: [] }),
      request("/mcp", "POST", body([{ jsonrpc: "2.0", id: 1, method: "tools/list" }])),
    ]) {
      await refused(await policy.routeHttp(controller, data), "host_grant_action")
    }
  })

  it("reloads the settings at each request and refuses malformed or expired grants", async () => {
    expect(await policy.routeHttp(controller, call("session_events_poll", {}))).toEqual({ path: "/mcp" })
    enabled = false
    await refused(await policy.routeHttp(controller, call("session_events_poll", {})), "host_grant_action")
    enabled = true
    grant.expiresAt = "2024-01-01T00:00:00Z"
    await refused(await policy.routeHttp(controller, call("session_events_poll", {})), "host_grant_expired")
    for (const malformed of [null, { ...grant, v: 2 }, { ...grant, folders: ["relative"] }, { ...grant, maxSessions: -1 }]) {
      stored = malformed
      await refused(await policy.routeHttp(controller, call("session_events_poll", {})), "host_grant_invalid")
    }
    readable = false
    await refused(await policy.routeHttp(controller, call("session_events_poll", {})), "host_grant_invalid")
    readable = true
    stored = undefined
    await refused(await policy.routeHttp(controller, call("session_events_poll", {})), "host_grant_invalid")
  })

  it.skipIf(process.platform === "win32")("enforces the session limit and summarizes policy without paths", async () => {
    grant.maxSessions = 1
    const first = await Promise.all([
      policy.routeHttp(controller, call("agent_start", { adapter: "test", cwd: child })),
      policy.routeHttp(controller, call("agent_start", { adapter: "test", cwd: child })),
    ])
    expect(first.map(result => (result as Response).status).sort()).toEqual([200, 403])
    expect(launch).toHaveBeenCalledTimes(1)
    await refused(await policy.routeHttp(controller, call("agent_start", { adapter: "test", cwd: child })), "host_grant_session")
    const response = await policy.routeHttp(controller, request("/device-spawn/status"))
    expect(await (response as Response).json()).toEqual({
      startAllowed: true, actions: ["start", "prompt", "read", "stop"], confinement: "start-only",
    })
  })
})
