/**
 * Judge and inbound-contact sessions, started by their real code on a real gateway, are not in the class of
 * sessions that could not be given a token: a caller that names one without presenting a token is refused when
 * the act is closed, as for any other session. Home, workspace and port are temporary.
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import type { AgentAdapterResolver } from "../../http/http-server.js"
import { createInboundWatcher } from "../../messaging/inbound-watcher.js"
import type { McpProxyRegistry } from "../../mcp/proxy.js"
import { createCompletionPolicySupervisor } from "../../orchestration/supervisor.js"
import { sessionStartedWithoutToken } from "../../sessions/credentials.js"
import { SESSION_ID_ENV, CALLER_SESSION_ID_HEADER } from "../../sessions/env.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { ensureOperatorCredentialFile } from "../client.js"
import { noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../policy.js"
import { resetReservedActCounts } from "../reserved-acts.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

let home: string
let prev: string | undefined
let gw: GatewayHandle | undefined
let wsDir = ""
let stopWatcher: (() => void) | undefined
const dirs: string[] = []

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "jc-token-gw-"))
  dirs.push(home)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
})
afterEach(async () => {
  stopWatcher?.()
  stopWatcher = undefined
  await gw?.stop().catch(() => {})
  gw = undefined
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function configure(identity: Record<string, unknown>): Promise<void> {
  await writeFile(join(home, "config.json"), JSON.stringify({ defaults: { identity } }))
  noteAnonymousOperatorChange()
}

async function boot(): Promise<GatewayHandle> {
  const workspace = await mkdtemp(join(tmpdir(), "jc-token-ws-"))
  dirs.push(workspace)
  await mkdir(join(workspace, ".agentproto"), { recursive: true })
  wsDir = workspace
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
  return gw
}

const fakeAgent = (id: string) => ({ sessionId: id, async *send() {}, async cancel() {}, async close() {} })

type StartOptions = { env?: Record<string, string>; mcpServers?: unknown }

/** An adapter that records what it is started with. */
function recordingResolver(started: StartOptions[]): AgentAdapterResolver {
  return (async () => ({
    startSession: vi.fn(async (opts: StartOptions) => {
      started.push(opts)
      return fakeAgent("acp_x")
    }),
    commandPreview: "mock-adapter",
  })) as unknown as AgentAdapterResolver
}

const waitFor = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out")
    await new Promise(r => setTimeout(r, 10))
  }
}

/** The judge of a gate, started by the supervisor on the gateway's own registry. Returns its session id. */
async function startJudge(g: GatewayHandle, adapter: string): Promise<string> {
  const started: StartOptions[] = []
  const bus = createSessionEventBus()
  g.sessions.spawnAgent({ id: "sess_watched", workspaceSlug: "default", cwd: tmpdir(), agentSession: fakeAgent("w"), adapterSlug: "claude-code" })
  const supervisor = createCompletionPolicySupervisor({
    registry: g.sessions,
    sessionEvents: bus,
    workspace: wsDir,
    resolveAgentAdapter: recordingResolver(started),
  })
  supervisor.attach({ sessionId: "sess_watched", gate: { judge: { adapter, prompt: "ok?" } }, then: "emit" })
  bus.emit({ type: "session:turn-end", sessionId: "sess_watched", awaitingInput: false, ts: new Date().toISOString() })
  await waitFor(() => started.length > 0 && g.sessions.get(started[0]!.env![SESSION_ID_ENV]!) !== undefined)
  const id = started[0]!.env![SESSION_ID_ENV]!
  expect(g.sessions.get(id)?.status).toBe("running")
  return id
}

/** The session of one inbound contact, started by the watcher on the gateway's own registry. */
async function startContact(g: GatewayHandle, adapter: string, mcpServersForChild?: Array<{ name: string; transport: "http"; ref: string }>): Promise<{ id: string; options: StartOptions }> {
  const started: StartOptions[] = []
  const callTool = vi.fn(async () => ({
    ok: true as const,
    result: { content: [{ type: "text", text: JSON.stringify({ events: [{ contact_ref: "alice", timestamp: 1000, direction: "inbound" }] }) }] },
  }))
  const watcher = createInboundWatcher({
    mcpProxy: { callTool } as unknown as McpProxyRegistry,
    registry: g.sessions,
    resolveAgentAdapter: recordingResolver(started),
    persist: false,
  })
  stopWatcher = () => watcher.shutdown()
  watcher.start({
    alias: "agentpush",
    source: "+33600000000",
    adapter,
    promptTemplate: "{{contact_ref}}: {{count}}",
    pollIntervalMs: 20,
    cwd: tmpdir(),
    ...(mcpServersForChild ? { mcpServersForChild } : {}),
  })
  await waitFor(() => started.length > 0 && g.sessions.get(started[0]!.env![SESSION_ID_ENV]!) !== undefined)
  stopWatcher()
  stopWatcher = undefined
  const options = started[0]!
  return { id: options.env![SESSION_ID_ENV]!, options }
}

/** One call to a closed act, naming `claim` and presenting no token. */
async function closedActRefused(g: GatewayHandle, claim: string): Promise<boolean> {
  const client = new Client({ name: "jc-token", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${g.url}/mcp`), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers)
        headers.set(CALLER_SESSION_ID_HEADER, claim)
        return fetch(input, { ...init, headers })
      },
    }),
  )
  const r = (await client.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } })) as {
    isError?: boolean
    content?: Array<{ text?: string }>
  }
  await client.close()
  return r.isError === true && (r.content ?? []).some(c => (c.text ?? "").includes("operator_proof_required"))
}

const initialize = (g: GatewayHandle, headers: Record<string, string>): Promise<Response> =>
  fetch(`${g.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
  })

describe("a judge session", () => {
  it("naming itself without a token is refused when the act is closed", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    const id = await startJudge(g, "claude-code")
    expect(sessionStartedWithoutToken(id)).toBe(false)
    expect(await closedActRefused(g, id)).toBe(true)
  })

  it("cannot name itself without its token with the default settings: answering is closed", async () => {
    const g = await boot()
    const id = await startJudge(g, "claude-code")
    expect(sessionStartedWithoutToken(id)).toBe(false)
    expect(await closedActRefused(g, id)).toBe(true)
  })

  it("on an adapter that takes no token stays in the class of sessions that could not be given one", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    const id = await startJudge(g, "codex")
    expect(await closedActRefused(g, id)).toBe(false)
  })

  it("naming itself without a token is refused in enforce mode", async () => {
    const g = await boot()
    await configure({ sessionTokens: "enforce" })
    const id = await startJudge(g, "claude-code")
    const res = await initialize(g, { [CALLER_SESSION_ID_HEADER]: id })
    expect(res.status).toBe(403)
    expect(await res.text()).toContain("identity_unverified")
  })
})

describe("an inbound-contact session", () => {
  const daemonMount = (g: GatewayHandle) => [{ name: "agentproto", transport: "http" as const, ref: `${g.url}/mcp` }]

  it("naming itself without a token is refused when the act is closed", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    const { id } = await startContact(g, "claude-code")
    expect(sessionStartedWithoutToken(id)).toBe(false)
    expect(await closedActRefused(g, id)).toBe(true)
  })

  it("cannot name itself without its token with the default settings: answering is closed", async () => {
    const g = await boot()
    const { id } = await startContact(g, "claude-code")
    expect(sessionStartedWithoutToken(id)).toBe(false)
    expect(await closedActRefused(g, id)).toBe(true)
  })

  it("on an adapter that takes no token stays in the class of sessions that could not be given one", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    const { id } = await startContact(g, "codex")
    expect(await closedActRefused(g, id)).toBe(false)
  })

  it("is started with the mounts it was given, carrying neither a token nor an identity", async () => {
    const g = await boot()
    const mounts = daemonMount(g)
    const { options } = await startContact(g, "claude-code", mounts)
    expect(options.mcpServers).toEqual(mounts)
    expect(options.env?.AGENTPROTO_SESSION_TOKEN_FILE).toBeUndefined()
  })

  it("has a daemon mount without an identity that is not refused in enforce mode", async () => {
    const g = await boot()
    await configure({ sessionTokens: "enforce" })
    await startContact(g, "claude-code", daemonMount(g))
    expect((await initialize(g, {})).status).toBe(200)
  })
})
