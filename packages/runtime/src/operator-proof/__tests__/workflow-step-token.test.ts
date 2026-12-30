/**
 * The session token of a workflow step, on a real gateway: what the adapter is given, what is never read back, what
 * happens when the start fails or the run is cancelled, and the steps of an app, which are given none.
 * Home, workspace and port are temporary.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import type { AgentAdapterResolver } from "../../http/http-server.js"
import { runAppFacts } from "../../orchestration/run-app-facts.js"
import { createAppDoors } from "../../apps/door/doors.js"
import type { AppBoundary } from "../../apps/boundary.js"
import { isolationInputOf } from "../../http/edge.js"
import { installIsolation, isolatedAppRefusal, runWithReach } from "../../apps/isolated/reach.js"
import { readIsolationSetting } from "../../apps/isolated/settings.js"
import { hasSessionCredential, sessionStartedWithoutToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { CALLER_SESSION_ID_HEADER, SESSION_ID_ENV } from "../../sessions/env.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { SessionsRegistryAgentHost } from "../../sessions/registry-agent-host.js"
import { SESSION_TOKEN_FILE_ENV, parseSessionTokenFile } from "../../sessions/token-file/shape.js"
import { spawningCallerContext } from "../../spawn/caller-context.js"
import { ensureOperatorCredentialFile } from "../client.js"
import { runWithProof } from "../context.js"
import { noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../policy.js"
import { resetReservedActCounts } from "../reserved-acts.js"

// The commands of the test run as they are: only the door's own check of the machine is answered here.
vi.mock("@agentproto/command-sandbox", async original => ({
  ...(await original<typeof import("@agentproto/command-sandbox")>()),
  resolveCommandSandbox: () => ({ id: "test", closesThisMachine: true, wrap: (argv: string[]) => argv }),
}))

const failWrite = vi.hoisted(() => ({ on: false, seen: undefined as string | undefined }))
vi.mock("../../sessions/token-file/files.js", async original => {
  const real = await original<typeof import("../../sessions/token-file/files.js")>()
  return { ...real, writeSessionTokenFile: (...args: Parameters<typeof real.writeSessionTokenFile>) => {
    if (failWrite.on) { failWrite.seen = args[0].content.sessionId; throw new Error("disk full") }
    return real.writeSessionTokenFile(...args)
  } }
})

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
  home = await mkdtemp(join(tmpdir(), "step-token-gw-"))
  dirs.push(home)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  failWrite.on = false
  failWrite.seen = undefined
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

async function boot(o: { resolveAgentAdapter?: AgentAdapterResolver } = {}): Promise<GatewayHandle> {
  const workspace = await mkdtemp(join(tmpdir(), "step-token-ws-"))
  dirs.push(workspace)
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, ...(o.resolveAgentAdapter ? { resolveAgentAdapter: o.resolveAgentAdapter } : {}) })
  return gw
}

const fakeAgent = (id: string) => ({ sessionId: id, async *send() {}, async cancel() {}, async close() {} })

type Mount = { name: string; transport: string; ref?: string; headers?: Record<string, string> }
type Started = { env?: Record<string, string>; mcpServers?: Mount[] }

interface StepRun {
  id: string | undefined
  error: Error | undefined
  started: Started[]
}

/** One workflow step started by the real host, on the gateway's own registry, against the gateway's own `/mcp`. */
async function runStep(
  g: GatewayHandle,
  o: {
    adapter?: string
    cwd?: string
    agentTools?: string[]
    host?: ConstructorParameters<typeof SessionsRegistryAgentHost>[3]
    daemonMcpUrl?: string | null
    onStart?: (started: Started) => Promise<void>
    registry?: ConstructorParameters<typeof SessionsRegistryAgentHost>[0]
    resolver?: (resolve: AgentAdapterResolver) => AgentAdapterResolver
  } = {},
): Promise<StepRun> {
  const started: Started[] = []
  // A working directory of its own: a token file is never written under the session's working directory, and the home of the test is under the temporary folder.
  let cwd = o.cwd
  if (cwd === undefined) {
    cwd = await mkdtemp(join(tmpdir(), "step-token-work-"))
    dirs.push(cwd)
  }
  const base: AgentAdapterResolver = (async () => ({
    startSession: vi.fn(async (s: Started) => {
      started.push(s)
      await o.onStart?.(s)
      return fakeAgent("acp_step")
    }),
    commandPreview: "mock-adapter",
    supportsFsZones: true,
    closesLocalPorts: true,
  })) as never
  const daemonMcpUrl = o.daemonMcpUrl === null ? undefined : (o.daemonMcpUrl ?? `${g.url}/mcp`)
  const host = new SessionsRegistryAgentHost(o.registry ?? g.sessions, createSessionEventBus(), o.resolver ? o.resolver(base) : base, {
    ...(daemonMcpUrl ? { daemonMcpUrl } : {}),
    ...(o.host ?? {}),
  })
  try {
    const id = await host.spawn(o.adapter ?? "claude-code", { cwd, stepId: "step", ...(o.agentTools ? { agentTools: o.agentTools } : {}) })
    return { id, error: undefined, started }
  } catch (err) {
    return { id: started[0]?.env?.[SESSION_ID_ENV], error: err as Error, started }
  }
}

const tokenOf = (s: Started): string | undefined => s.mcpServers?.map(m => m.headers?.[SESSION_TOKEN_HEADER]).find(Boolean)

/** One call to a closed act through `/mcp`, naming `claim` and presenting `token` when given. */
async function closedActRefused(g: GatewayHandle, claim: string, token?: string): Promise<boolean> {
  const client = new Client({ name: "step-token", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${g.url}/mcp`), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers)
        headers.set(CALLER_SESSION_ID_HEADER, claim)
        if (token) headers.set(SESSION_TOKEN_HEADER, token)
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

describe("a workflow step on an adapter that takes a token", () => {
  it("hands the token to the adapter only: on its daemon mount and in an owner-only file named by its environment", async () => {
    const g = await boot()
    const run = await runStep(g)
    expect(run.error).toBeUndefined()
    const token = tokenOf(run.started[0]!)
    expect(token).toBeTruthy()
    const file = run.started[0]!.env?.[SESSION_TOKEN_FILE_ENV]
    expect(file).toBeTruthy()
    expect(statSync(file!).mode & 0o777).toBe(0o600)
    expect(parseSessionTokenFile(readFileSync(file!, "utf8"))).toMatchObject({ token, sessionId: run.id })
    expect(hasSessionCredential(run.id!)).toBe(true)
    expect(sessionStartedWithoutToken(run.id!)).toBe(false)
  })

  it("never shows the token in what is read back: the descriptor, the list of sessions or an error", async () => {
    const g = await boot()
    const run = await runStep(g)
    const token = tokenOf(run.started[0]!)!
    expect(JSON.stringify(g.sessions.get(run.id!))).not.toContain(token)
    expect(JSON.stringify(g.sessions.list())).not.toContain(token)
    const failed = await runStep(g, { onStart: async () => { throw new Error("no start") } })
    expect(failed.error?.message).not.toContain(tokenOf(failed.started[0]!)!)
    expect(failed.error?.stack ?? "").not.toContain(tokenOf(failed.started[0]!)!)
  })

  it("keeps the list recorded on the descriptor as it was built, without the token", async () => {
    const g = await boot()
    const run = await runStep(g)
    const recorded = g.sessions.get(run.id!)?.mcpServers as Mount[] | undefined
    expect(recorded?.length).toBeGreaterThan(0)
    expect(recorded!.every(m => m.headers?.[SESSION_TOKEN_HEADER] === undefined)).toBe(true)
  })

  it("is proven by the token: naming it without the token is refused where the act is closed, with the token it is not", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    const run = await runStep(g)
    expect(await closedActRefused(g, run.id!)).toBe(true)
    expect(await closedActRefused(g, run.id!, tokenOf(run.started[0]!))).toBe(false)
  })

  it("cannot be claimed without its token with the default settings: answering is closed", async () => {
    const g = await boot()
    const run = await runStep(g)
    expect(await closedActRefused(g, run.id!)).toBe(true)
  })

  it("declares its limits before the adapter starts, and a call made during the start with its token stays inside them", async () => {
    const g = await boot()
    let seen: { tools: string[]; refused: boolean; staged: unknown } | undefined
    const run = await runStep(g, {
      agentTools: ["daemon_health"],
      onStart: async s => {
        const mount = s.mcpServers![0]!
        const client = new Client({ name: "during-start", version: "0" })
        await client.connect(new StreamableHTTPClientTransport(new URL(mount.ref!), { requestInit: { headers: mount.headers ?? {} } }))
        const tools = (await client.listTools()).tools.map(t => t.name).sort()
        const refused = await client.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } }).then(r => (r as { isError?: boolean }).isError === true, () => true)
        await client.close()
        seen = { tools, refused, staged: spawningCallerContext(s.env![SESSION_ID_ENV]!)?.toolRestrictions }
      },
    })
    expect(run.error).toBeUndefined()
    expect(seen?.tools).toEqual(["daemon_health"])
    expect(seen?.refused).toBe(true)
    expect(seen?.staged).toMatchObject({ allowTools: ["daemon_health"] })
    expect(spawningCallerContext(run.id!)).toBeUndefined() // not left staged
  })

  it("lets a proven step through the proof gate of `session:spawn`, and refuses the same call named without the token", async () => {
    // A resolver that knows no adapter: a call that passes the gate stops at the adapter, a call that does not stops at the gate.
    const g = await boot({ resolveAgentAdapter: (async () => null) as AgentAdapterResolver })
    await configure({ requireProof: ["session:spawn"] })
    const run = await runStep(g)
    // A working directory of its own, so that the call is not stopped for want of one before the proof is looked at.
    const spawnCwd = await mkdtemp(join(tmpdir(), "step-token-spawn-"))
    dirs.push(spawnCwd)
    const call = async (token?: string): Promise<string> => {
      const client = new Client({ name: "spawn-proof", version: "0" })
      await client.connect(new StreamableHTTPClientTransport(new URL(`${g.url}/mcp`), { requestInit: { headers: { [CALLER_SESSION_ID_HEADER]: run.id!, ...(token ? { [SESSION_TOKEN_HEADER]: token } : {}) } } }))
      const r = (await client.callTool({ name: "agent_start", arguments: { adapter: "no-such-adapter", prompt: "x", cwd: spawnCwd } }).catch((e: Error) => ({ content: [{ text: e.message }] }))) as { content?: Array<{ text?: string }> }
      await client.close()
      return (r.content ?? []).map(c => c.text ?? "").join(" ")
    }
    const proven = await call(tokenOf(run.started[0]!))
    expect(proven).not.toContain("identity_unverified")
    // Past the proof gate, the call stops where the adapter is looked up (`adapterNotResolvedRefusal`).
    expect(proven).toContain('harness "no-such-adapter" could not be resolved')
    expect(await call()).toContain("identity_unverified")
  })
})

describe("a workflow step that is handed no token", () => {
  it.each([
    ["an adapter that takes none", { adapter: "codex" }],
    ["a gateway with no address", { daemonMcpUrl: null }],
  ])("%s: no token on the mount, no file, and the step is noted as one that could not be given one", async (_name, o) => {
    const g = await boot()
    const run = await runStep(g, o as never)
    const s = run.started[0]!
    expect(tokenOf(s)).toBeUndefined()
    expect(s.env?.[SESSION_TOKEN_FILE_ENV]).toBeUndefined()
    expect(hasSessionCredential(run.id!)).toBe(false)
    expect(sessionStartedWithoutToken(run.id!)).toBe(true)
  })

  it("mode off: nothing is handed over and the same note is made", async () => {
    const g = await boot()
    await configure({ sessionTokens: "off" })
    const run = await runStep(g)
    expect(tokenOf(run.started[0]!)).toBeUndefined()
    expect(run.started[0]!.env?.[SESSION_TOKEN_FILE_ENV]).toBeUndefined()
    expect(sessionStartedWithoutToken(run.id!)).toBe(true)
  })

  it("an adapter that takes none is not refused on a closed act", async () => {
    const g = await boot()
    await configure({ anonymousOperator: { refuse: ["permission_answer"] } })
    const run = await runStep(g, { adapter: "codex" })
    expect(await closedActRefused(g, run.id!)).toBe(false)
  })

  it("a step declared with no tools has no daemon mount: no call, no token, no file and no note", async () => {
    const g = await boot()
    const run = await runStep(g, { agentTools: [] })
    const s = run.started[0]!
    expect(s.mcpServers).toBeUndefined()
    expect(s.env?.[SESSION_TOKEN_FILE_ENV]).toBeUndefined()
    expect(hasSessionCredential(run.id!)).toBe(false)
    expect(sessionStartedWithoutToken(run.id!)).toBe(false)
  })
})

describe("a start that does not complete", () => {
  const gone = (run: StepRun) => {
    expect(run.error).toBeDefined()
    expect(hasSessionCredential(run.id!)).toBe(false)
    const file = run.started[0]?.env?.[SESSION_TOKEN_FILE_ENV]
    if (file !== undefined) expect(existsSync(file)).toBe(false)
  }

  it("revokes the token and removes the file when the adapter fails to start", async () => {
    const g = await boot()
    gone(await runStep(g, { onStart: async () => { throw new Error("no start") } }))
  })

  it("revokes the token when the descriptor cannot be written", async () => {
    const g = await boot()
    const registry = Object.create(g.sessions, { spawnAgent: { value: () => { throw new Error("no row") } } })
    gone(await runStep(g, { registry }))
  })

  it("revokes a token that was minted when its file could not be written", async () => {
    const g = await boot()
    failWrite.on = true
    const run = await runStep(g)
    expect(run.error?.message).toContain("disk full")
    expect(hasSessionCredential(run.id ?? "")).toBe(false)
    expect(run.started).toHaveLength(0)
    expect(failWrite.seen).toBeDefined()
    expect(hasSessionCredential(failWrite.seen!)).toBe(false)
  })

  it("a run cancelled while the step starts loses the session and its token by the usual way", async () => {
    const g = await boot()
    const abort = new AbortController()
    const run = await runStep(g, { host: { signal: abort.signal }, onStart: async () => { abort.abort() } })
    expect(run.error?.message).toContain("cancelled")
    const id = run.started[0]!.env![SESSION_ID_ENV]!
    expect(hasSessionCredential(id)).toBe(false)
    const file = run.started[0]!.env![SESSION_TOKEN_FILE_ENV]
    if (file !== undefined) expect(existsSync(file)).toBe(false)
  })

  it("a started step keeps its token", async () => {
    const g = await boot()
    const run = await runStep(g)
    expect(hasSessionCredential(run.id!)).toBe(true)
  })
})

describe("the step of an app", () => {
  const boundary = (root: string): AppBoundary => ({ appId: "@acme/app", root, readOnly: [root], writable: [], hidden: [], enforce: "best-effort" }) as AppBoundary
  const ISOLATED = "@acme/isolated-desk"
  const reach = (proof: unknown): string | undefined => {
    const restore = installIsolation(isolationInputOf({ getApp: (id: string) => (id === ISOLATED ? {} : undefined) }, { setting: readIsolationSetting({ isolated: [ISOLATED] }), required: [] }))
    try {
      const req = { headers: {}, socket: { localPort: 1 } } as never
      return runWithReach(req, () => runWithProof({ current: () => proof as never }, () => isolatedAppRefusal(ISOLATED)?.code))
    } finally { restore() }
  }

  it("has no token with the door off, whatever the setting: no mount token, no file, the note of a session given none", async () => {
    const g = await boot()
    const root = await mkdtemp(join(tmpdir(), "step-app-"))
    dirs.push(root)
    const run = await runStep(g, { cwd: root, host: { boundary: boundary(root) } })
    expect(run.error).toBeUndefined()
    const s = run.started[0]!
    expect(tokenOf(s)).toBeUndefined()
    expect(s.env?.[SESSION_TOKEN_FILE_ENV]).toBeUndefined()
    expect(hasSessionCredential(run.id!)).toBe(false)
    expect(sessionStartedWithoutToken(run.id!)).toBe(true)
    // The same gateway writes the file for a step of no app: the absence above is the rule, not the place.
    expect((await runStep(g)).started[0]!.env?.[SESSION_TOKEN_FILE_ENV]).toBeTruthy()
  })

  it("another isolated app stays out of its reach, while the step of no app, which is proven, gets in", async () => {
    const g = await boot()
    const root = await mkdtemp(join(tmpdir(), "step-app-"))
    dirs.push(root)
    const app = await runStep(g, { cwd: root, host: { boundary: boundary(root) } })
    const plain = await runStep(g)
    // The step of an app holds no credential, so what it presents stays a claim.
    expect(hasSessionCredential(app.id!)).toBe(false)
    expect(reach({ kind: "claim", claimedSessionId: app.id })).toBe("app_isolated")
    expect(hasSessionCredential(plain.id!)).toBe(true)
    expect(reach({ kind: "session", sessionId: plain.id })).toBeUndefined()
  })

  it("with the door on, no token is alive after the start and no file is in its environment", async () => {
    const g = await boot()
    const root = await mkdtemp(join(tmpdir(), "step-app-"))
    dirs.push(root)
    const daemon = `${g.url}/mcp`
    const doors = createAppDoors({ closesThisMachine: () => true, log: () => {}, watchMs: 20 })
    doors.configure(true, daemon)
    doors.attach({ factory: vi.fn() as never, serve: vi.fn() })
    try {
      const run = await runStep(g, { cwd: root, host: { boundary: boundary(root) }, resolver: resolve => doors.options({ resolveAgentAdapter: resolve }).resolveAgentAdapter! })
      expect(run.error).toBeUndefined()
      const s = run.started[0]!
      expect(s.env?.[SESSION_TOKEN_FILE_ENV]).toBeUndefined()
      expect(tokenOf(s)).toBeUndefined()
      expect(hasSessionCredential(run.id!)).toBe(false)
      expect((await runStep(g)).started[0]!.env?.[SESSION_TOKEN_FILE_ENV]).toBeTruthy()
    } finally { await doors.detach() }
  })

  const declaring = (...ids: string[]) => ({ listApps: () => ids.map(appId => ({ appId, dir: `/apps/${appId}`, workflows: [{ id: "review", path: `/apps/${appId}/review.md` }] })) }) as never
  const withFacts = (registry: never, workflowId: string) => ({ run: { runId: "r", workflowId, ...runAppFacts(registry, { workflowId }) } })

  it("has no token when two installed apps declare the workflow id of a run that names none", async () => {
    const g = await boot()
    const run = await runStep(g, { host: withFacts(declaring("@a/one", "@b/two"), "review") })
    expect(tokenOf(run.started[0]!)).toBeUndefined()
    expect(run.started[0]!.env?.[SESSION_TOKEN_FILE_ENV]).toBeUndefined()
    expect(hasSessionCredential(run.id!)).toBe(false)
    expect(sessionStartedWithoutToken(run.id!)).toBe(true)
  })

  it("is handed a token when no installed app declares the workflow id", async () => {
    const g = await boot()
    const run = await runStep(g, { host: withFacts(declaring("@a/one", "@b/two"), "unrelated") })
    expect(tokenOf(run.started[0]!)).toBeTruthy()
    expect(hasSessionCredential(run.id!)).toBe(true)
  })

  it("is also the step of an app when its run is attributed to an app that has no boundary", async () => {
    const g = await boot()
    const run = await runStep(g, { host: { run: { runId: "r", workflowId: "w", appId: "@acme/gone" } } })
    expect(hasSessionCredential(run.id!)).toBe(false)
    expect(sessionStartedWithoutToken(run.id!)).toBe(true)
  })
})
