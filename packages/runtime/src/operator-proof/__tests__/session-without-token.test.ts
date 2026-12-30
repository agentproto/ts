/**
 * A caller that names a session without presenting its token, on a real gateway. The session counts as one that
 * could not receive a token only when it is alive and the hand-over really was impossible; a session that ended,
 * was killed or lost its token is refused when the act is closed. Home, workspace and port are temporary.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import { CALLER_SESSION_ID_HEADER } from "../../sessions/env.js"
import { revokeSessionTokens, sessionStartedWithoutToken } from "../../sessions/credentials.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { SessionsRegistryAgentHost } from "../../sessions/registry-agent-host.js"
import type { AgentAdapterResolver } from "../../http/http-server.js"
import { deliverSessionToken } from "../../sessions/token-file/deliver.js"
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
const dirs: string[] = []

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "no-token-gw-"))
  dirs.push(home)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
})
afterEach(async () => {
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
  const workspace = await mkdtemp(join(tmpdir(), "no-token-ws-"))
  dirs.push(workspace)
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
  return gw
}

/** A working directory that does not contain the temporary home: a token file under the cwd is never written. */
const WORKDIR = join(tmpdir(), "no-token-workdir")

const fakeAgent = (id: string) => ({ sessionId: id, async *send() {}, async cancel() {}, async close() {} })

/** A live agent row, as the spawn path leaves it. */
function liveRow(g: GatewayHandle, id: string, adapterSlug: string): void {
  g.sessions.spawnAgent({ id, workspaceSlug: "default", cwd: tmpdir(), agentSession: fakeAgent(id), adapterSlug })
}

/** The real hand-over of the spawn path: a token minted and written for the session. */
function handOver(g: GatewayHandle, id: string, adapter: string): void {
  deliverSessionToken(undefined, { mode: "shadow", adapter, daemonMcpUrl: `${g.url}/mcp`, sessionId: id, configDir: join(home, `cfg-${id}`), cwd: WORKDIR })
}

/** One call to a closed act, naming `claim` and presenting no token. */
async function closedActRefused(g: GatewayHandle, claim: string): Promise<boolean> {
  const client = new Client({ name: "no-token", version: "0" })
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

describe("a claim without a token, act closed", () => {
  it("a live session that was handed a token is refused", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    liveRow(g, "sess_live_ok", "claude-code")
    handOver(g, "sess_live_ok", "claude-code")
    expect(await closedActRefused(g, "sess_live_ok")).toBe(true)
  })

  it("a killed session whose token was revoked is refused", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    liveRow(g, "sess_killed", "claude-code")
    handOver(g, "sess_killed", "claude-code")
    await g.sessions.kill("sess_killed")
    expect(await closedActRefused(g, "sess_killed")).toBe(true)
  })

  it("a live session whose token was revoked is refused", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    liveRow(g, "sess_revoked", "claude-code")
    handOver(g, "sess_revoked", "claude-code")
    revokeSessionTokens("sess_revoked")
    expect(await closedActRefused(g, "sess_revoked")).toBe(true)
  })

  it("answering is closed by default, and \"allow\" opens it again", async () => {
    const g = await boot()
    liveRow(g, "sess_killed", "claude-code")
    handOver(g, "sess_killed", "claude-code")
    await g.sessions.kill("sess_killed")
    expect(await closedActRefused(g, "sess_killed")).toBe(true)
    await configure({ anonymousOperator: "allow" })
    expect(await closedActRefused(g, "sess_killed")).toBe(false)
  })
})

/** A workflow step started by the real host, on the gateway's own registry, with an adapter that takes a token. */
async function startWorkflowStep(g: GatewayHandle, adapter = "claude-code"): Promise<string> {
  const startSession = vi.fn(async () => fakeAgent("acp_step"))
  const resolve: AgentAdapterResolver = async () => ({ startSession, commandPreview: "mock-adapter" }) as never
  const host = new SessionsRegistryAgentHost(g.sessions, createSessionEventBus(), resolve)
  return host.spawn(adapter, { cwd: tmpdir(), stepId: "step" })
}

describe("a live session that was given no token", () => {
  it("a workflow step on an adapter that takes none is not refused on a closed act", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    const id = await startWorkflowStep(g, "codex")
    expect(g.sessions.get(id)?.status).toBe("running")
    expect(await closedActRefused(g, id)).toBe(false)
  })

  it("a workflow step on an adapter that takes none is not refused in enforce mode either", async () => {
    const g = await boot()
    await configure({ sessionTokens: "enforce" })
    const id = await startWorkflowStep(g, "codex")
    const res = await fetch(`${g.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", [CALLER_SESSION_ID_HEADER]: id },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    })
    expect(res.status).toBe(200)
  })

  it("a codex session is not refused on a closed act", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    liveRow(g, "sess_codex", "codex")
    handOver(g, "sess_codex", "codex")
    expect(sessionStartedWithoutToken("sess_codex")).toBe(true)
    expect(await closedActRefused(g, "sess_codex")).toBe(false)
  })

  it("the same workflow step, once killed, is refused", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    const id = await startWorkflowStep(g, "codex")
    await g.sessions.kill(id)
    expect(await closedActRefused(g, id)).toBe(true)
  })
})

describe("the hand-over of the spawn path", () => {
  const ids = ["sess_a", "sess_b", "sess_c", "sess_d", "sess_e", "sess_f"]
  const base = (g: GatewayHandle, i: number) => ({ sessionId: ids[i]!, daemonMcpUrl: `${g.url}/mcp`, configDir: join(home, `cfg-${i}`), cwd: WORKDIR })
  it.each([
    ["handed on a token adapter", (g: GatewayHandle) => ({ mode: "shadow" as const, adapter: "claude-code", ...base(g, 0) }), false],
    ["mode off", (g: GatewayHandle) => ({ mode: "off" as const, adapter: "claude-code", ...base(g, 1) }), true],
    ["an adapter that takes none", (g: GatewayHandle) => ({ mode: "shadow" as const, adapter: "codex", ...base(g, 2) }), true],
    ["a sandbox placement", (g: GatewayHandle) => ({ mode: "shadow" as const, adapter: "claude-code", sandbox: {}, ...base(g, 3) }), true],
    ["no daemon URL", (g: GatewayHandle) => ({ mode: "shadow" as const, adapter: "claude-code", ...base(g, 4), daemonMcpUrl: undefined }), true],
  ])("%s", async (_name, opts, none) => {
    const g = await boot()
    const o = opts(g)
    deliverSessionToken(undefined, o)
    expect(sessionStartedWithoutToken(o.sessionId)).toBe(none)
  })

  it("a start that failed after the hand-over and is tried again: refused, as a session that was handed a token", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    liveRow(g, "sess_retry", "claude-code")
    handOver(g, "sess_retry", "claude-code")
    revokeSessionTokens("sess_retry") // the catch of a failed start
    expect(sessionStartedWithoutToken("sess_retry")).toBe(false)
    handOver(g, "sess_retry", "claude-code") // the retry
    expect(sessionStartedWithoutToken("sess_retry")).toBe(false)
    expect(await closedActRefused(g, "sess_retry")).toBe(true)
  })
})
