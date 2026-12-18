/**
 * Restarting a session the in-memory registry no longer holds (older than its
 * history window, or reaped) from its disk sidecar: the three cases, the
 * sidecar's restart settings, and the HTTP answers. Hermetic: every read and
 * write goes to a temp dir.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"
import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { resolveRestartTarget } from "../conversations/conversation-read.js"
import { coldRestartMissing, coldSessionDescriptor, resetColdSessionCache } from "../sessions/cold-list.js"
import { indexEntryFromDescriptor, type SessionIndexEntry } from "../sessions/index-store.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restart-cold-"))
  resetColdSessionCache()
})
afterEach(() => {
  resetColdSessionCache()
  rmSync(dir, { recursive: true, force: true })
})

const registry = () =>
  createSessionsRegistry({ persist: false, sessionEvents: createSessionEventBus(), transcriptDir: dir })

const sidecar = (id: string, extra: Partial<SessionIndexEntry> = {}): void => {
  mkdirSync(join(dir, id), { recursive: true })
  const entry: SessionIndexEntry = {
    id,
    kind: "agent-cli",
    status: "killed",
    alive: false,
    startedAt: "2026-01-01T00:00:00.000Z",
    adapter: "example-adapter",
    cwd: "/work/example",
    ...extra,
  }
  writeFileSync(join(dir, id, "index.json"), JSON.stringify(entry))
}

const idle = (): AgentSessionLike => ({
  sessionId: "s",
  async *send() {
    yield { kind: "turn-end", reason: "completed" }
  },
  async cancel() {},
  async close() {},
})

describe("resolveRestartTarget", () => {
  it("a session the registry holds is used as is", async () => {
    const reg = registry()
    const row = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: idle(),
      adapterSlug: "example-adapter",
    })
    const target = await resolveRestartTarget(reg, row.id)
    expect(target.kind).toBe("registry")
  })

  it("a session absent from memory but on disk is restarted from the sidecar, with the settings it kept", async () => {
    sidecar("sess_cold0001", {
      model: "example-model",
      restart: {
        posture: "read-only",
        effort: "high",
        keepAlive: true,
        adapterSessionId: "conv-123",
        mountNames: ["tools"],
      },
    })
    const target = await resolveRestartTarget(registry(), "sess_cold0001")
    expect(target.kind).toBe("disk")
    if (target.kind !== "disk") return
    expect(target.prev).toMatchObject({
      id: "sess_cold0001",
      adapterSlug: "example-adapter",
      adapterSessionId: "conv-123",
      cwd: "/work/example",
      model: "example-model",
      posture: "read-only",
      effort: "high",
      keepAlive: true,
    })
    // Mounts are never restored, and the answer says so (no silent loss).
    expect(target.notRestored.join(" ")).toMatch(/mcpServers/)
  })

  it("a session pinned to an access profile comes back pinned to it, with its auth echo and posture ceiling", async () => {
    const profile = { profileRef: "profile-a", endpoint: "https://api.example.test", method: "api-key" }
    sidecar("sess_cold0003", {
      restart: {
        adapterSessionId: "conv-7",
        accessProfile: profile as never,
        auth: { mode: "api-key", fingerprint: "fp-1" },
        postureSource: "agent",
        postureCeiling: "read-only",
      },
    })
    const target = await resolveRestartTarget(registry(), "sess_cold0003")
    expect(target.kind).toBe("disk")
    if (target.kind !== "disk") return
    expect(target.prev.accessProfile?.profileRef).toBe("profile-a")
    expect(target.prev.auth?.mode).toBe("api-key")
    expect(target.prev.postureSource).toBe("agent")
    expect(target.prev.postureCeiling).toBe("read-only")
    // The block exists, so nothing but the mounts is reported lost.
    expect(target.notRestored).toHaveLength(1)
  })

  it("an old sidecar without the restart block restarts with what exists and names what is missing", async () => {
    sidecar("sess_cold0002", { restart: undefined })
    // No conversation id on disk and none in the link index: not resumable.
    const target = await resolveRestartTarget(registry(), "sess_cold0002")
    expect(target).toMatchObject({ kind: "not-resumable" })
    expect(coldRestartMissing({ id: "x" } as SessionIndexEntry)).toEqual(
      expect.arrayContaining(["posture", "effort", "keepAlive", expect.stringMatching(/access profile and auth/)]),
    )
  })

  it("a session unknown everywhere is not found", async () => {
    expect(await resolveRestartTarget(registry(), "sess_nothere")).toEqual({ kind: "none" })
  })
})

describe("the sidecar carries the restart settings", () => {
  it("writes posture, effort, conversation id and mount NAMES, never mount values", () => {
    const entry = indexEntryFromDescriptor({
      id: "sess_w1",
      kind: "agent-cli",
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      posture: "plan",
      effort: "low",
      adapterSessionId: "conv-9",
      mcpServers: [{ name: "tools", command: "x", env: { TOKEN: "secret-value" } }],
    } as never)
    expect(entry.restart).toMatchObject({
      posture: "plan",
      effort: "low",
      adapterSessionId: "conv-9",
      mountNames: ["tools"],
    })
    expect(JSON.stringify(entry)).not.toContain("secret-value")
  })

  it("writes the access profile and auth echoes and the posture provenance", () => {
    const entry = indexEntryFromDescriptor({
      id: "sess_w2",
      kind: "agent-cli",
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      accessProfile: { profileRef: "profile-a", endpoint: "e", method: "api-key" },
      auth: { mode: "api-key", fingerprint: "fp" },
      postureSource: "agent",
      postureCeiling: "plan",
    } as never)
    expect(entry.restart).toMatchObject({
      accessProfile: { profileRef: "profile-a" },
      auth: { mode: "api-key" },
      postureSource: "agent",
      postureCeiling: "plan",
    })
  })

  it("round-trips through the cold descriptor", () => {
    sidecar("sess_rt", { restart: { posture: "bypass", adapterSessionId: "c" } })
    expect(coldSessionDescriptor("sess_rt", dir)).toMatchObject({ posture: "bypass", adapterSessionId: "c" })
  })
})


describe("POST /sessions/:id/restart on a session the registry does not hold", () => {
  let stop: (() => Promise<void>) | undefined
  afterEach(async () => {
    await stop?.().catch(() => {})
    stop = undefined
  })

  const boot = async (reg = registry()) => {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      token: "t",
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: {
        async open() {},
        async appendTurn() {},
        async read() {
          return { meta: {} as never, turns: [] }
        },
        async list() {
          return []
        },
        pathFor: (id: string) => id,
      } as ConversationStore,
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} } as HeartbeatRunner,
      sessions: reg,
      resolveAgentAdapter: (async () => null) as never,
      meta: { workspace: process.cwd(), registered: [] },
    })
    stop = () => http.stop()
    const restart = (id: string) =>
      fetch(`http://127.0.0.1:${port}/sessions/${id}/restart`, {
        method: "POST",
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        body: "{}",
      })
    return Object.assign(restart, { port })
  }

  it("GET /sessions includes transcript-only history on request", async () => {
    sidecar("sess_cold_http")
    const reg = createSessionsRegistry({ persistPath: join(dir, "snapshot.json"), transcriptDir: dir })
    try {
      const { port } = await boot(reg)
      const list = async (query: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/sessions${query}`, {
          headers: { authorization: "Bearer t" },
        })
        expect(res.ok).toBe(true)
        const body = await res.json() as { sessions: unknown[] }
        return body.sessions
      }
      expect(await list("")).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "sess_cold_http" })]))
      expect(await list("?includeCold=true")).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "sess_cold_http", cold: true }),
      ]))
    } finally {
      await reg.shutdown()
    }
  })

  it.each([
    { method: "PATCH", suffix: "", payload: { title: "Revised" }, expected: { title: "Revised" } },
    { method: "POST", suffix: "/archive", payload: {}, expected: { archived: true } },
    { method: "POST", suffix: "/pin", payload: { pinned: true }, expected: { pinned: true } },
    { method: "POST", suffix: "/prompt-policy", payload: { allowPromptFrom: ["any"] }, expected: { allowPromptFrom: ["any"] } },
    { method: "POST", suffix: "/kill", payload: { reason: "completed" }, expected: { ok: true } },
    { method: "POST", suffix: "/retire", payload: {}, expected: { ok: true, killed: false } },
  ])("$method /sessions/:id$suffix can update a transcript-only session", async ({ method, suffix, payload, expected }) => {
    const id = "sess_legacy_http"
    sidecar(id)
    const reg = createSessionsRegistry({ persistPath: join(dir, "snapshot.json"), transcriptDir: dir })
    try {
      expect(reg.get(id)?.cold).toBe(true)
      const { port } = await boot(reg)
      const res = await fetch(`http://127.0.0.1:${port}/sessions/${id}${suffix}`, {
        method,
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      const body = await res.json()
      expect(res.status, JSON.stringify(body)).toBe(200)
      expect(body).toMatchObject(expected)
    } finally {
      await reg.shutdown()
    }
  })

  it("unknown everywhere: 404 no_session", async () => {
    const restart = await boot()
    const res = await restart("sess_nowhere")
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: string }).error).toBe("no_session")
  })

  it("on disk without a conversation id: 409 cold_session_not_resumable", async () => {
    sidecar("sess_cold0009")
    const reg = createSessionsRegistry({ persistPath: join(dir, "snapshot.json"), transcriptDir: dir })
    try {
      const restart = await boot(reg)
      const res = await restart("sess_cold0009")
      expect(res.status).toBe(409)
      expect(((await res.json()) as { error: string }).error).toBe("cold_session_not_resumable")
    } finally {
      await reg.shutdown()
    }
  })
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}
