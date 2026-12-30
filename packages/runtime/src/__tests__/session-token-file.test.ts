/**
 * The agent's process can prove which session it runs in: at every start the
 * daemon writes the session's token to an owner-only file and gives the child
 * only the file's PATH. The client side sends the token to the daemon that
 * minted it, for the session it was minted for, and to nobody else.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { withSessionRestrictions } from "../tools/session-restrictions/gateway.js"
import { withToolExclusion } from "../tools/tool-subset.js"
import { DELEGATION_TOOL_NAMES } from "../orchestration/role.js"
import type { AcpMcpServer } from "@agentproto/acp"

import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { continueAgentSessionFresh } from "../lifecycle/continue-fresh.js"
import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { cdContractLine } from "../agents-md.js"
import { CONTEXT_CONTINUITY_DEFAULTS } from "../lifecycle/context-continuity.js"
import { attachSessionCredentialStore, clearSessionCredentials, hasSessionCredential, mintSessionToken, revokeSessionTokens, verifySessionToken } from "../sessions/credentials.js"
import { deliverSessionToken } from "../sessions/token-file/deliver.js"
import { sweepStaleSessionTokenFiles, writeSessionTokenFile } from "../sessions/token-file/files.js"
import { sessionTokenHeaders } from "../operator-proof/client.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

const TOKEN_HEADER = "x-agentproto-session-token"
const ENV_NAME = "AGENTPROTO_SESSION_TOKEN_FILE"
const DAEMON_PORT = 18790
const DAEMON_MCP_URL = `http://127.0.0.1:${DAEMON_PORT}/mcp`

let tmp: string
let home: string
let work: string
const savedHome = process.env.AGENTPROTO_HOME

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "session-token-file-"))
  home = join(tmp, "home")
  work = join(tmp, "work")
  mkdirSync(home)
  mkdirSync(work)
  process.env.AGENTPROTO_HOME = home
  clearSessionCredentials()
  attachSessionCredentialStore({ path: join(home, "session-credentials.json") })
})
afterEach(() => {
  clearSessionCredentials()
  if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = savedHome
  rmSync(tmp, { recursive: true, force: true })
})

interface StartCall {
  mcpServers?: AcpMcpServer[]
  env?: Record<string, string>
  configDir?: string
}

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: `acp_${Math.random()}`,
    async *send(): AsyncIterable<AgentStreamEvent> {
      yield { kind: "turn-end", reason: "completed" } as AgentStreamEvent
    },
    async cancel() {},
    async close() {},
  }
}

function recordingResolver(): { resolver: AgentAdapterResolver; calls: StartCall[] } {
  const calls: StartCall[] = []
  const resolver: AgentAdapterResolver = async () => ({
    async startSession(o: StartCall) {
      calls.push({ mcpServers: o.mcpServers, env: o.env, configDir: o.configDir })
      return fakeAgentSession()
    },
    commandPreview: "mock-adapter",
  })
  return { resolver, calls }
}

const refusingResolver = (): AgentAdapterResolver => async () => ({
  async startSession() {
    throw new Error("adapter refused to start")
  },
  commandPreview: "mock-adapter",
})

function spawnDeps(overrides: Partial<SpawnAgentSessionDeps> & { mode?: "off" | "shadow" } = {}): SpawnAgentSessionDeps {
  const { mode, ...rest } = overrides
  return {
    registry: createSessionsRegistry({ persist: false }),
    resolveAgentAdapter: recordingResolver().resolver,
    resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
    resolveWorkspaceRules: async () => ({}),
    daemonMcpUrl: DAEMON_MCP_URL,
    loadDefaultsConfig: async () => ({ identity: { sessionTokens: mode ?? "shadow" } }) as never,
    ...rest,
  }
}

function mountToken(mcpServers: readonly AcpMcpServer[] | undefined): string | undefined {
  for (const entry of mcpServers ?? []) {
    const found = Object.entries(entry.headers ?? {}).find(([k]) => k.toLowerCase() === TOKEN_HEADER)
    if (found) return found[1]
  }
  return undefined
}

function fileOf(call: StartCall | undefined): { token: string; sessionId: string; port: number; path: string } {
  const path = call?.env?.[ENV_NAME]
  if (!path) throw new Error("no token file path in the child env")
  return { ...JSON.parse(readFileSync(path, "utf8")), path }
}

function readTree(dir: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...readTree(p))
    else out.push({ path: p, text: readFileSync(p, "utf8") })
  }
  return out
}

describe("the token file at spawn", () => {
  it("the child gets a path to an owner-only file holding the same token as the mount; the token itself is nowhere else", async () => {
    const persistPath = join(tmp, "sessions.json")
    const registry = createSessionsRegistry({ persistPath, transcriptDir: join(tmp, "transcripts") } as never)
    const { resolver, calls } = recordingResolver()
    const log = vi.spyOn(console, "warn")
    const res = await spawnAgentSession(spawnDeps({ registry, resolveAgentAdapter: resolver }), { adapter: "claude-code", cwd: work, prompt: "hi" })
    if (!res.ok) throw new Error(res.message)
    const file = fileOf(calls[0])
    expect(file.sessionId).toBe(res.descriptor.id)
    expect(file.port).toBe(DAEMON_PORT)
    expect(verifySessionToken(file.token)).toBe(res.descriptor.id)
    expect(mountToken(calls[0]?.mcpServers)).toBe(file.token)
    expect(statSync(file.path).mode & 0o777).toBe(0o600)
    expect(statSync(join(file.path, "..")).mode & 0o777).toBe(0o700)
    expect(file.path.startsWith(work)).toBe(false)

    expect(JSON.stringify(calls[0]?.env)).not.toContain(file.token)
    expect(JSON.stringify(res)).not.toContain(file.token)
    expect(JSON.stringify(registry.get(res.descriptor.id))).not.toContain(file.token)
    expect(JSON.stringify(log.mock.calls)).not.toContain(file.token)
    registry.shutdown()
    // The working directory, the sessions file and the transcripts never hold it.
    for (const f of [...readTree(work), ...readTree(tmp).filter(t => t.path === persistPath || t.path.includes("transcripts"))]) {
      expect({ path: f.path, leaked: f.text.includes(file.token) }).toEqual({ path: f.path, leaked: false })
    }
    log.mockRestore()
  })

  it("a worktree's session.env cannot override the variable", async () => {
    mkdirSync(join(work, ".git", "agentproto"), { recursive: true })
    writeFileSync(join(work, ".git", "agentproto", "session.env"), `${ENV_NAME}=/tmp/forged\n`)
    const { resolver, calls } = recordingResolver()
    const res = await spawnAgentSession(spawnDeps({ resolveAgentAdapter: resolver }), { adapter: "claude-code", cwd: work })
    if (!res.ok) throw new Error(res.message)
    expect(calls[0]?.env?.[ENV_NAME]).not.toBe("/tmp/forged")
    expect(fileOf(calls[0]).sessionId).toBe(res.descriptor.id)
  })

  it("a wait-mode spawn whose opening /compact is refused revokes its token and removes the token file", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const { resolver, calls } = recordingResolver()
    const res = await spawnAgentSession(spawnDeps({ registry, resolveAgentAdapter: resolver }), {
      adapter: "claude-code",
      cwd: work,
      prompt: [{ type: "text", text: "/compact" }],
      wait: true,
      contextContinuity: { ...CONTEXT_CONTINUITY_DEFAULTS, mode: "manual", compactRequiresOperator: true },
    })
    expect(res.ok).toBe(false)
    const tokenFile = calls[0]?.env?.[ENV_NAME]
    const token = mountToken(calls[0]?.mcpServers)
    expect(tokenFile).toBeDefined()
    expect(token).toBeDefined()
    const id = registry.list()[0]?.id
    expect(id).toBeDefined()
    expect(hasSessionCredential(id!)).toBe(false)
    expect(verifySessionToken(token)).toBeUndefined()
    expect(existsSync(tokenFile!)).toBe(false)
    registry.shutdown()
  })

  it("mode off: no file, no variable, no header", async () => {
    const { resolver, calls } = recordingResolver()
    const res = await spawnAgentSession(spawnDeps({ resolveAgentAdapter: resolver, mode: "off" }), { adapter: "claude-code", cwd: work })
    if (!res.ok) throw new Error(res.message)
    expect(calls[0]?.env?.[ENV_NAME]).toBeUndefined()
    expect(mountToken(calls[0]?.mcpServers)).toBeUndefined()
    expect(existsSync(join(home, "adapter-config", res.descriptor.id, `session-token-${res.descriptor.id}`))).toBe(false)
  })

  it("an adapter that does not receive its mounts in memory gets no file", async () => {
    const { resolver, calls } = recordingResolver()
    const res = await spawnAgentSession(spawnDeps({ resolveAgentAdapter: resolver }), { adapter: "codex", cwd: work })
    if (!res.ok) throw new Error(res.message)
    expect(calls[0]?.env?.[ENV_NAME]).toBeUndefined()
  })

  it("a failed start leaves no file and no token", async () => {
    const res = await spawnAgentSession(spawnDeps({ resolveAgentAdapter: refusingResolver() }), { adapter: "claude-code", cwd: work })
    expect(res.ok).toBe(false)
    expect(readdirSync(join(home, "adapter-config")).flatMap(d => readdirSync(join(home, "adapter-config", d)))).toEqual([])
  })

  it("retiring the session removes the file and revokes the token", async () => {
    const { resolver, calls } = recordingResolver()
    const res = await spawnAgentSession(spawnDeps({ resolveAgentAdapter: resolver }), { adapter: "claude-code", cwd: work })
    if (!res.ok) throw new Error(res.message)
    const file = fileOf(calls[0])
    revokeSessionTokens(res.descriptor.id)
    expect(existsSync(file.path)).toBe(false)
    expect(verifySessionToken(file.token)).toBeUndefined()
  })
})

describe("restart, continue-fresh and a lazy resume", () => {
  it("restart: the successor's file holds its own token (the mount's); the old token and file die on retire", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const unsubscribe = registry.onSessionRetired(ev => revokeSessionTokens(ev.sessionId))
    try {
      const first = recordingResolver()
      const spawned = await spawnAgentSession(spawnDeps({ registry, resolveAgentAdapter: first.resolver }), { adapter: "claude-code", cwd: work })
      if (!spawned.ok) throw new Error(spawned.message)
      const before = fileOf(first.calls[0])
      const second = recordingResolver()
      const restarted = await restartAgentSession(registry, second.resolver, registry.get(spawned.descriptor.id)!, {
        forceAgentResume: true,
        daemonMcpUrl: DAEMON_MCP_URL,
        loadDefaultsConfig: async () => ({ identity: { sessionTokens: "shadow" } }) as never,
      })
      const after = fileOf(second.calls[0])
      expect(after.sessionId).toBe(restarted.desc.id)
      expect(after.token).not.toBe(before.token)
      expect(mountToken(second.calls[0]?.mcpServers)).toBe(after.token)
      expect(verifySessionToken(after.token)).toBe(restarted.desc.id)
      expect(JSON.stringify(second.calls[0]?.env)).not.toContain(after.token)
      registry.markRetired(spawned.descriptor.id, { continuedTo: restarted.desc.id })
      expect(verifySessionToken(before.token)).toBeUndefined()
      expect(existsSync(before.path)).toBe(false)
      expect(existsSync(after.path)).toBe(true)
    } finally {
      unsubscribe()
    }
  })

  it("restart: a start that throws leaves no file of that attempt and keeps the live session's own", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const first = recordingResolver()
    const spawned = await spawnAgentSession(spawnDeps({ registry, resolveAgentAdapter: first.resolver }), { adapter: "claude-code", cwd: work })
    if (!spawned.ok) throw new Error(spawned.message)
    await expect(
      restartAgentSession(registry, refusingResolver(), registry.get(spawned.descriptor.id)!, {
        forceAgentResume: true,
        daemonMcpUrl: DAEMON_MCP_URL,
        loadDefaultsConfig: async () => ({ identity: { sessionTokens: "shadow" } }) as never,
      }),
    ).rejects.toThrow(/refused to start/)
    expect(fileOf(first.calls[0]).sessionId).toBe(spawned.descriptor.id)
    expect(readdirSync(join(first.calls[0]!.configDir!))).toEqual([`session-token-${spawned.descriptor.id}`])
  })

  it("continue-fresh: the successor gets a file with its own token", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const { resolver, calls } = recordingResolver()
    const deps = spawnDeps({ registry, resolveAgentAdapter: resolver })
    const spawned = await spawnAgentSession(deps, { adapter: "claude-code", cwd: work })
    if (!spawned.ok) throw new Error(spawned.message)
    const continued = await continueAgentSessionFresh(deps, registry.get(spawned.descriptor.id)!, { baseDir: join(tmp, "checkpoints"), askSource: false })
    const successorId = (continued as { descriptor?: { id: string } }).descriptor?.id
    const file = fileOf(calls[calls.length - 1])
    expect(file.sessionId).toBe(successorId)
    expect(verifySessionToken(file.token)).toBe(successorId)
    expect(mountToken(calls[calls.length - 1]?.mcpServers)).toBe(file.token)
  })

  it("a start of the same id (lazy resume) replaces the file and the earlier token stops working", () => {
    const configDir = join(home, "adapter-config", "sess_same")
    const opts = { mode: "shadow" as const, adapter: "claude-code", daemonMcpUrl: DAEMON_MCP_URL, sessionId: "sess_same", configDir, cwd: work }
    const mounts: AcpMcpServer[] = [{ name: "agentproto", transport: "http", ref: DAEMON_MCP_URL }]
    const one = deliverSessionToken(mounts, opts)
    const first = JSON.parse(readFileSync(one.env[ENV_NAME]!, "utf8"))
    const two = deliverSessionToken(mounts, opts)
    const second = JSON.parse(readFileSync(two.env[ENV_NAME]!, "utf8"))
    expect(second.token).not.toBe(first.token)
    expect(verifySessionToken(first.token)).toBeUndefined()
    expect(verifySessionToken(second.token)).toBe("sess_same")
    expect(mountToken(two.mcpServers)).toBe(second.token)
  })

  it("mints and writes the file even when the session has no daemon mount", () => {
    const configDir = join(home, "adapter-config", "sess_nomount")
    const out = deliverSessionToken([], { mode: "shadow", adapter: "claude-code", daemonMcpUrl: DAEMON_MCP_URL, sessionId: "sess_nomount", configDir, cwd: work })
    const file = JSON.parse(readFileSync(out.env[ENV_NAME]!, "utf8"))
    expect(verifySessionToken(file.token)).toBe("sess_nomount")
  })
})

describe("writing the file", () => {
  const content = (sessionId: string) => ({ token: mintSessionToken(sessionId), sessionId, port: DAEMON_PORT })

  it("refuses a directory under the working directory", () => {
    expect(writeSessionTokenFile({ configDir: join(work, ".cfg"), cwd: work, content: content("sess_w") })).toBeUndefined()
    expect(existsSync(join(work, ".cfg"))).toBe(false)
  })

  it("replaces a link planted at the target instead of following it", () => {
    const dir = join(tmp, "cfg")
    mkdirSync(dir)
    const victim = join(tmp, "victim")
    writeFileSync(victim, "keep")
    symlinkSync(victim, join(dir, "session-token-sess_l"))
    expect(writeSessionTokenFile({ configDir: dir, content: content("sess_l") })).toBeDefined()
    expect(readFileSync(victim, "utf8")).toBe("keep")
  })

  it("a start of the same id in another directory removes the earlier file", () => {
    const first = writeSessionTokenFile({ configDir: join(tmp, "resume-dir"), content: content("sess_moved") })!
    const second = writeSessionTokenFile({ configDir: join(tmp, "fresh-dir"), content: content("sess_moved") })!
    expect(second).not.toBe(first)
    expect(existsSync(first)).toBe(false)
    expect(existsSync(second)).toBe(true)
  })

  it("tightens a directory left wider than 0700", () => {
    const dir = join(tmp, "cfg2")
    mkdirSync(dir, { mode: 0o755 })
    chmodSync(dir, 0o755)
    writeSessionTokenFile({ configDir: dir, content: content("sess_p") })
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it("the boot sweep removes a file whose token no longer verifies and keeps a live one", () => {
    const root = join(home, "adapter-config")
    const live = writeSessionTokenFile({ configDir: join(root, "a"), content: content("sess_live") })!
    const dead = writeSessionTokenFile({ configDir: join(root, "b"), content: content("sess_dead") })!
    clearSessionCredentials()
    const liveToken = JSON.parse(readFileSync(live, "utf8")).token as string
    attachSessionCredentialStore({ path: join(home, "session-credentials.json") })
    revokeSessionTokens("sess_dead")
    // revocation already removed `dead`; put a stale copy back as a crashed daemon would leave it
    writeFileSync(dead, JSON.stringify({ version: 1, token: `apst_${"A".repeat(43)}`, sessionId: "sess_dead", port: DAEMON_PORT }))
    expect(sweepStaleSessionTokenFiles(root)).toBe(1)
    expect(existsSync(dead)).toBe(false)
    expect(existsSync(live)).toBe(true)
    expect(liveToken).toMatch(/^apst_/)
  })
})

describe("the client", () => {
  const SID = "sess_client"
  function setup(port = DAEMON_PORT, sessionId = SID): Record<string, string> {
    const dir = join(tmp, "client")
    const path = writeSessionTokenFile({ configDir: dir, content: { token: mintSessionToken(sessionId), sessionId, port } })!
    return { AGENTPROTO_SESSION_ID: SID, [ENV_NAME]: path }
  }
  const url = (p = DAEMON_PORT, rest = "/sessions") => `http://127.0.0.1:${p}${rest}`

  it("sends the header to the minting port, and also for localhost and a claim of the same session", () => {
    const env = setup()
    expect(Object.keys(sessionTokenHeaders({ url: url(), env }))).toEqual([TOKEN_HEADER])
    expect(Object.keys(sessionTokenHeaders({ url: `http://localhost:${DAEMON_PORT}/x`, env }))).toEqual([TOKEN_HEADER])
    expect(Object.keys(sessionTokenHeaders({ url: url(DAEMON_PORT, `/mcp/caller/${SID}?callerSessionId=${SID}`), headers: { "x-agentproto-caller-session-id": SID }, env }))).toEqual([TOKEN_HEADER])
    expect(verifySessionToken(sessionTokenHeaders({ url: url(), env })[TOKEN_HEADER])).toBe(SID)
  })

  it("sends nothing to another port, a non-loopback host, or with a claim for another session", () => {
    const env = setup()
    expect(sessionTokenHeaders({ url: url(DAEMON_PORT + 1), env })).toEqual({})
    expect(sessionTokenHeaders({ url: `http://example.com:${DAEMON_PORT}/x`, env })).toEqual({})
    expect(sessionTokenHeaders({ url: url(DAEMON_PORT, "/mcp?callerSessionId=sess_other"), env })).toEqual({})
    expect(sessionTokenHeaders({ url: url(DAEMON_PORT, "/mcp/caller/sess_other"), env })).toEqual({})
    // A malformed pair carries no claim: skipped, not read as the string "undefined".
    expect(Object.keys(sessionTokenHeaders({ url: url(), headers: [["x-agentproto-caller-session-id"]], env }))).toEqual([TOKEN_HEADER])
    expect(sessionTokenHeaders({ url: url(), headers: new Headers({ "X-AgentProto-Caller-Session-Id": "sess_other" }), env })).toEqual({})
  })

  it("sends nothing without the variable, with a missing, malformed or foreign file", () => {
    const env = setup()
    expect(sessionTokenHeaders({ url: url(), env: { AGENTPROTO_SESSION_ID: SID } })).toEqual({})
    expect(sessionTokenHeaders({ url: url(), env: { ...env, [ENV_NAME]: join(tmp, "missing") } })).toEqual({})
    const bad = join(tmp, "bad")
    writeFileSync(bad, "{not json")
    expect(sessionTokenHeaders({ url: url(), env: { ...env, [ENV_NAME]: bad } })).toEqual({})
    // A file minted for another session than the one this process runs as.
    expect(sessionTokenHeaders({ url: url(), env: { ...env, AGENTPROTO_SESSION_ID: "sess_other" } })).toEqual({})
    const link = join(tmp, "link")
    symlinkSync(env[ENV_NAME]!, link)
    expect(sessionTokenHeaders({ url: url(), env: { ...env, [ENV_NAME]: link } })).toEqual({})
  })
})

describe("a call from a session reaches the daemon as verified", () => {
  it("GET /identity counts it verified, not claim_only or anonymous", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const { resolver, calls } = recordingResolver()
    const res = await spawnAgentSession(spawnDeps({ registry, resolveAgentAdapter: resolver }), { adapter: "claude-code", cwd: work })
    if (!res.ok) throw new Error(res.message)
    const port = await new Promise<number>((resolve, reject) => {
      const srv = createServer()
      srv.once("error", reject)
      srv.listen(0, "127.0.0.1", () => {
        const p = (srv.address() as AddressInfo).port
        srv.close(() => resolve(p))
      })
    })
    // The file names the port of the daemon that minted it: rewrite it for this test server.
    const file = fileOf(calls[0])
    writeFileSync(file.path, JSON.stringify({ version: 1, token: file.token, sessionId: file.sessionId, port }))
    const conversations: ConversationStore = {
      async open() {},
      async appendTurn() {},
      async read() {
        return { meta: {} as never, turns: [] }
      },
      async list() {
        return []
      },
      pathFor: (id: string) => id,
    }
    const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      meta: { workspace: process.cwd(), registered: [] },
      sessions: registry,
      identity: { mode: () => "shadow" },
    } as never)
    try {
      const base = `http://127.0.0.1:${port}`
      const env = { AGENTPROTO_SESSION_ID: res.descriptor.id, [ENV_NAME]: file.path }
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...sessionTokenHeaders({ url: `${base}/mcp`, env }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
      })
      await r.text()
      let id: any
      await vi.waitFor(async () => {
        id = await (await fetch(`${base}/identity`)).json()
        expect(id.counters.verified).toBe(1)
      }, { timeout: 3_000 })
      expect(id.counters.claim_only ?? 0).toBe(0)
      expect(id.counters.anonymous ?? 0).toBe(0)
    } finally {
      await http.stop()
      registry.shutdown()
    }
  })
})

describe("a /mcp call carrying only the token file of a session that may not delegate", () => {
  it("is refused agent_start with no caller id; a session with no restriction is not refused for that reason", async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = createServer()
      srv.once("error", reject)
      srv.listen(0, "127.0.0.1", () => {
        const p = (srv.address() as AddressInfo).port
        srv.close(() => resolve(p))
      })
    })
    const rows: Record<string, { toolRestrictions?: { denyTools: string[] } }> = {
      sess_exec: { toolRestrictions: { denyTools: [...DELEGATION_TOOL_NAMES] } },
      sess_free: {},
    }
    const factory = async (denyTools?: ReadonlySet<string>) => {
      const { server: raw } = await createMcpServer({ specs: [], name: "main", version: "0" })
      const server = denyTools && denyTools.size > 0 ? withToolExclusion(raw, denyTools) : raw
      server.tool("agent_start", "probe", {}, async () => ({ content: [{ type: "text" as const, text: "called" }] }))
      return server
    }
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: withSessionRestrictions(factory as never, { get: (id: string) => rows[id] }),
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      meta: { workspace: process.cwd(), registered: [] },
    } as never)
    const callAgentStart = async (sessionId: string): Promise<boolean> => {
      const path = writeSessionTokenFile({ configDir: join(tmp, `cfg-${sessionId}`), content: { token: mintSessionToken(sessionId), sessionId, port } })!
      const url = `http://127.0.0.1:${port}/mcp`
      const headers = sessionTokenHeaders({ url, env: { AGENTPROTO_SESSION_ID: sessionId, [ENV_NAME]: path } })
      expect(Object.keys(headers)).toEqual([TOKEN_HEADER])
      const client = new Client({ name: "token-file-test", version: "0" })
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
      try {
        const res = await client.callTool({ name: "agent_start", arguments: {} })
        return res.isError !== true
      } catch {
        return false
      } finally {
        await client.close()
      }
    }
    try {
      expect(await callAgentStart("sess_exec")).toBe(false)
      expect(await callAgentStart("sess_free")).toBe(true)
    } finally {
      await http.stop()
    }
  })
})
