/**
 * A tool step of a workflow is judged for the session that started the run, with that session's own refusals: a tool the
 * session cannot call itself stays out of reach of its runs. Real `createGateway`, isolated HOME, made-up app.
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
import type { AppToolRegistry } from "../tools/workflow-tool-registry.js"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { verifyCallToken } from "../approvals/app-calls/tokens.js"
import { appToolModeTarget } from "../tool-mode/index.js"
import { nativeTarget } from "../permissions/target-id.js"
import type { AgentSessionLike } from "../sessions/sessions.js"
import { DAEMON_TOOL_NAMES } from "../tools/daemon-tool-names.generated.js"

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
  home = await mkdtemp(join(tmpdir(), "exposed-tools-gateway-"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
})
// Load the module graph once, under its own limit: on a busy runner it takes
// seconds, which must not count against a test's or a per-test hook's timeout.
beforeAll(async () => {
  await import("../index.js")
  await import("../apps/tool-approval.js")
  await import("../apps/workflow-tools.js")
  await import("../tools/launcher-gate.js")
}, 60_000)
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
    resolveAgentAdapter: async () => null,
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
async function buildApp(opts: { id: string; prefix: string; passEnv?: string[]; script?: string; /** The tool of the workflow's step; defaults to the app's own list tool. */ stepTool?: string }): Promise<string> {
  const dir = await mkdtemp(join(home, "app-"))
  const listId = `${opts.prefix}.list`
  const upsertId = `${opts.prefix}.leads.upsert`
  await defineApp({
    id: opts.id,
    name: opts.id,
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
        steps: [{ id: "s", kind: "tool", tool: opts.stepTool ?? listId }],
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
              argv: ["-e", opts.script ?? `console.log(JSON.stringify({ ${label}: true, q: process.argv[1] }))`, "${input.q}"],
              outputFormat: "json",
            },
          },
        },
      ],
      metadata: { cli: { bin: process.execPath, ...(opts.passEnv ? { sandbox: { env: { pass: opts.passEnv } } } : {}) } },
    })
  }
  return dir
}

/** The `crm.list` step of a registry built from `buildApp`: the app bundles two tools, and the order its drivers load in is not fixed. */
function listExecute(reg: AppToolRegistry | undefined): AppToolRegistry["candidates"][number]["execute"][string] {
  const found = reg?.candidates.flatMap(c => Object.entries(c.execute)).find(([id]) => id.endsWith(".list"))
  if (found === undefined) throw new Error("no .list tool in the registry")
  return found[1]
}

async function withClient<T>(callerId: string | undefined, fn: (c: Client) => Promise<T>): Promise<T> {
  const url = new URL(`${gateway.url}/mcp${callerId !== undefined ? `?callerSessionId=${encodeURIComponent(callerId)}` : ""}`)
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(url))
  try {
    return await fn(client)
  } finally {
    await client.close()
  }
}

const listTools = (callerId?: string) =>
  withClient(callerId, async c => (await c.listTools()).tools.map(t => t.name))

async function call(callerId: string | undefined, name: string, args: Record<string, unknown> = {}) {
  return withClient(callerId, async c => {
    const r = (await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
    return { isError: r.isError === true, text: r.content.map(x => x.text).join("\n") }
  })
}

const install = (dir: string) => call(undefined, "app_install", { dir })

async function toolCallRoute(appId: string, tool: string, callerId?: string, query = "") {
  const res = await fetch(`${gateway.url}/apps/${encodeURIComponent(appId)}/tool-call${query}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(callerId !== undefined ? { "x-agentproto-caller-session-id": callerId } : {}),
    },
    body: JSON.stringify({ tool, args: { q: "z" } }),
  })
  const body = (await res.json()) as { content: Array<{ text: string }>; isError?: boolean }
  return { status: res.status, isError: body.isError === true, text: body.content.map(c => c.text).join("\n") }
}

function spawnCaller(extra: Record<string, unknown> = {}): string {
  const agentSession = (): AgentSessionLike =>
    ({ sessionId: "acp", async *send() {}, async cancel() {}, async close() {} }) as AgentSessionLike
  return gateway.sessions.spawnAgent({
    workspaceSlug: "default",
    cwd: workspace,
    agentSession: agentSession(),
    adapterSlug: "mock",
    ...extra,
  }).id
}


const DENY = (tool: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })

async function runAndWait(callerId: string | undefined, path: string): Promise<{ status: string; text: string }> {
  const started = await call(callerId, "workflow_run_file", { path })
  expect(started.isError, started.text).toBe(false)
  const { runId } = JSON.parse(started.text) as { runId: string }
  for (let i = 0; i < 100; i++) {
    const s = JSON.parse((await call(undefined, "workflow_status", { runId })).text) as { status: string }
    if (s.status !== "running" && s.status !== "queued") return { status: s.status, text: (await call(undefined, "workflow_status", { runId })).text }
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error("the run did not end")
}

describe("a tool step is judged for the session that started the run", () => {
  it("a daemon tool the session cannot call is not reachable through its run", async () => {
    const caller = spawnCaller({ toolDenyGrants: [DENY("daemon_health")] })
    // the session itself is refused
    const direct = await call(caller, "daemon_health")
    expect(direct.isError).toBe(true)
    expect(direct.text).toContain("tool_denied")
    // a run it starts is refused the same way, and the failure names the tool
    const dir = await mkdtemp(join(home, "wf-"))
    const path = join(dir, "WORKFLOW.md")
    await writeFile(path, "---\nname: Probe\nid: probe\ndescription: One tool step.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: s\n    kind: tool\n    tool: daemon_health\n---\n", "utf8")
    const run = await runAndWait(caller, path)
    expect(run.status).toBe("failed")
    expect(run.text).toContain("daemon_health")
  })

  it("an app tool the session cannot call is not reachable through its run", async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    expect((await install(dir)).isError).toBe(false)
    const caller = spawnCaller({ toolDenyGrants: [DENY("crm_list")] })
    const direct = await call(caller, "crm_list", { q: "x" })
    expect(direct.isError).toBe(true)
    expect(direct.text).toContain("tool_denied")
    const appMd = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
    const run = await runAndWait(caller, join(dir, appMd.workflows[0]!.path))
    expect(run.status).toBe("failed")
    expect(run.text).toContain("crm.list")
  })

  it("the control: a session with no refusal runs both", async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    expect((await install(dir)).isError).toBe(false)
    const caller = spawnCaller()
    const appMd = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
    expect((await runAndWait(caller, join(dir, appMd.workflows[0]!.path))).status).toBe("done")
  })
})

describe("the sessions behind a run, and the rules written for them", () => {
  const installRules = (block: unknown, operators: Record<string, string>) => {
    const input = { sealed: parseRulesBlock(block), unsealed: { state: "absent" as const } }
    installCallGate(createCallGate({
      loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input, sealMissing: false }),
      chainOf: id => ({ agent: id !== undefined && operators[id] !== undefined ? { operator: operators[id] } : {}, launchers: [] }),
      attestedOperatorOf: id => (id !== undefined ? operators[id] : undefined),
      findApprovalForCall: () => undefined,
    }))
  }
  afterEach(() => installCallGate(undefined))

  it("a written deny for the session that started the run stops the step; a session the rules allow runs it", async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    expect((await install(dir)).isError).toBe(false)
    const caller = spawnCaller()
    const other = spawnCaller()
    const target = appToolModeTarget("@test/crm", "crm.list")
    installRules({ agents: { drafter: { rules: { [target]: { decision: "deny", exception: "none" } } }, mailer: { rules: { [target]: "allow" } } } }, { [caller]: "operator:drafter", [other]: "operator:mailer" })
    const appMd = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
    const path = join(dir, appMd.workflows[0]!.path)
    const denied = await runAndWait(caller, path)
    expect(denied.status).toBe("failed")
    expect(denied.text).toContain("crm.list")
    const allowed = await runAndWait(other, path)
    expect(allowed.status, allowed.text).toBe("done")
  })

  it("a written deny for the session stops a daemon tool step; a session the rules allow runs it", async () => {
    const caller = spawnCaller()
    const other = spawnCaller()
    installRules({ agents: { drafter: { rules: { [nativeTarget("daemon_health")]: { decision: "deny", exception: "none" } } }, mailer: { rules: { [nativeTarget("daemon_health")]: "allow" } } } }, { [caller]: "operator:drafter", [other]: "operator:mailer" })
    const dir = await mkdtemp(join(home, "wf-"))
    const path = join(dir, "WORKFLOW.md")
    await writeFile(path, "---\nname: Probe\nid: probe2\ndescription: One tool step.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: s\n    kind: tool\n    tool: daemon_health\n---\n", "utf8")
    const direct = await call(caller, "daemon_health")
    const denied = await runAndWait(caller, path)
    // the rule refuses the session itself and its run alike
    expect(direct.isError, direct.text).toBe(true)
    expect(denied.status, denied.text).toBe("failed")
    const allowed = await runAndWait(other, path)
    expect(allowed.status, allowed.text).toBe("done")
  })

  it("a retry by another session keeps the first session's refusals: the step must be allowed to both", async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    expect((await install(dir)).isError).toBe(false)
    const first = spawnCaller({ toolDenyGrants: [DENY("crm_list")] })
    const second = spawnCaller()
    const appMd = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
    const run = await call(first, "workflow_run_file", { path: join(dir, appMd.workflows[0]!.path) })
    const { runId } = JSON.parse(run.text) as { runId: string }
    for (let i = 0; i < 100 && JSON.parse((await call(undefined, "workflow_status", { runId })).text).status === "running"; i++) await new Promise(r => setTimeout(r, 100))
    expect(JSON.parse((await call(undefined, "workflow_status", { runId })).text).status).toBe("failed")
    // the second session has no refusal of its own; its retry still fails for the first one's
    const retried = await call(second, "workflow_retry", { runId })
    expect(retried.isError, retried.text).toBe(false)
    const again = JSON.parse(retried.text) as { runId: string }
    for (let i = 0; i < 100 && JSON.parse((await call(undefined, "workflow_status", { runId: again.runId })).text).status === "running"; i++) await new Promise(r => setTimeout(r, 100))
    expect(JSON.parse((await call(undefined, "workflow_status", { runId: again.runId })).text).status).toBe("failed")
    // and the list written with the retry names both, first to last
    const stored = JSON.parse((await call(undefined, "workflow_status", { runId: again.runId })).text) as { launchers?: Array<{ sessionId: string }> }
    expect(stored.launchers?.map(l => l.sessionId) ?? []).toEqual([first, second])
  })
})

describe("the call token of a tool step", () => {
  const probe = (file: string) => `const fs=require("fs");const t=process.env.AGENTPROTO_APP_CALL_TOKEN||"";fs.writeFileSync(${JSON.stringify(file)},JSON.stringify({token:t,session:process.env.AGENTPROTO_CALLER_SESSION_ID||""}));console.log(JSON.stringify({listed:true}))`
  const seen = async (passEnv: string[] | undefined, caller: (id: string) => string | undefined) => {
    const out = join(home, `probe-${Math.random().toString(36).slice(2)}.json`)
    const dir = await buildApp({ id: "@test/crm", prefix: "crm", ...(passEnv ? { passEnv } : {}), script: probe(out) })
    expect((await install(dir)).isError).toBe(false)
    const session = spawnCaller()
    const appMd = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
    const run = await runAndWait(caller(session), join(dir, appMd.workflows[0]!.path))
    expect(run.status, run.text).toBe("done")
    return { session, file: JSON.parse(await readFile(out, "utf8")) as { token: string; session: string } }
  }

  it("goes to a tool whose driver asks for it, for a run a session started, with that session; it is dead once the call is over", async () => {
    const { session, file } = await seen(["AGENTPROTO_APP_CALL_TOKEN", "AGENTPROTO_CALLER_SESSION_ID"], id => id)
    expect(file.token).toMatch(/^\S{20,}$/)
    expect(file.session).toBe(session)
    expect(verifyCallToken(file.token).ok).toBe(false)
  })
  it("is not given to a driver that does not ask for it", async () => {
    expect((await seen(["AGENTPROTO_CALLER_SESSION_ID"], id => id)).file.token).toBe("")
  })
  it("is not given to a run no session started: the step runs as it always did", async () => {
    const { file } = await seen(["AGENTPROTO_APP_CALL_TOKEN", "AGENTPROTO_CALLER_SESSION_ID"], () => undefined)
    expect(file.token).toBe("")
    expect(file.session).toBe("")
  })
})

describe("what a step's tool does next is judged for the same sessions", () => {
  const flow = async (id: string, step: string): Promise<string> => {
    const dir = await mkdtemp(join(home, "wf-"))
    const path = join(dir, "WORKFLOW.md")
    await writeFile(path, `---\nname: ${id}\nid: ${id}\ndescription: One step.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n${step}\n---\n`, "utf8")
    return path
  }
  const finished = async (runId: string): Promise<{ status: string; text: string }> => {
    for (let i = 0; i < 100; i++) {
      const text = (await call(undefined, "workflow_status", { runId })).text
      const status = (JSON.parse(text) as { status: string }).status
      if (status !== "running" && status !== "queued") return { status, text }
      await new Promise(r => setTimeout(r, 100))
    }
    throw new Error("the run did not end")
  }
  /** Every run the daemon knows. */
  const runIdsOf = async (): Promise<string[]> => (JSON.parse((await call(undefined, "workflow_list", {})).text) as Array<{ runId: string }>).map(r => r.runId)

  it("a run opened by a step carries the sessions behind the first: its own steps are refused too", async () => {
    const caller = spawnCaller({ toolDenyGrants: [DENY("daemon_health")] })
    const inner = await flow("inner", "  - id: s\n    kind: tool\n    tool: daemon_health")
    const outer = await flow("outer", `  - id: o\n    kind: tool\n    tool: workflow_run_file\n    inputs:\n      path: ${JSON.stringify(inner)}`)
    const first = await runAndWait(caller, outer)
    expect(first.status, first.text).toBe("done")
    const ids = await runIdsOf()
    expect(ids.length).toBeGreaterThanOrEqual(2)
    const ended = await Promise.all(ids.map(finished))
    const opened = ended.find(r => r.text.includes("daemon_health") && r.status === "failed")
    expect(opened, JSON.stringify(ended.map(e => e.status))).toBeDefined()
    // the control: the same pair started by a session with no refusal ends done
    const free = spawnCaller()
    const before = new Set(ids)
    expect((await runAndWait(free, outer)).status).toBe("done")
    const fresh = (await runIdsOf()).filter(i => !before.has(i))
    for (const r of await Promise.all(fresh.map(finished))) expect(r.status, r.text).toBe("done")
  })

  it("a run opened by a step reaches an app tool only if the sessions behind the first may", async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    expect((await install(dir)).isError).toBe(false)
    const appMd = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }
    const inner = join(dir, appMd.workflows[0]!.path)
    const outer = await flow("outer2", `  - id: o\n    kind: tool\n    tool: workflow_run_file\n    inputs:\n      path: ${JSON.stringify(inner)}`)
    const caller = spawnCaller({ toolDenyGrants: [DENY("crm_list")] })
    expect((await runAndWait(caller, outer)).status).toBe("done")
    const ended = await Promise.all((await runIdsOf()).map(finished))
    expect(ended.some(r => r.status === "failed" && r.text.includes("crm.list"))).toBe(true)
  })

  it("an app tool reached from inside a step (app_tool_call, an exposed name) is judged by the written rules for each session behind the run", async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    const { loadAppBundledTools } = await import("@agentproto/app")
    const { authorizeAppTool } = await import("../apps/tool-approval.js")
    const { withRunLaunchers } = await import("../orchestration/run-launchers-context.js")
    const tool = (await loadAppBundledTools(dir)).tools.find(t => t.id === "crm.list")!
    const caller = spawnCaller()
    const other = spawnCaller()
    const target = appToolModeTarget("@test/crm", "crm.list")
    const input = { sealed: parseRulesBlock({ agents: { drafter: { rules: { [target]: { decision: "deny", exception: "none" } } }, mailer: { rules: { [target]: "allow" } } } }), unsealed: { state: "absent" as const } }
    const operators: Record<string, string> = { [caller]: "operator:drafter", [other]: "operator:mailer" }
    installCallGate(createCallGate({
      loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input, sealMissing: false }),
      chainOf: id => ({ agent: id !== undefined && operators[id] !== undefined ? { operator: operators[id] } : {}, launchers: [] }),
      attestedOperatorOf: id => (id !== undefined ? operators[id] : undefined),
      findApprovalForCall: () => undefined,
    }))
    try {
      // the call carries no caller of its own, as inside a step: the sessions behind the run follow it
      const asStep = (sessions: string[]) => withRunLaunchers(sessions.map(sessionId => ({ sessionId, proved: false })), () => authorizeAppTool(tool, "@test/crm", { q: "x" }, {}))
      await expect(asStep([caller])).rejects.toThrow()
      await expect(asStep([other, caller])).rejects.toThrow()
      await expect(asStep([other])).resolves.toBeUndefined()
    } finally {
      installCallGate(undefined)
    }
  })

  it("each session behind the run is asked once, the sessions that are gone once together, and a call with no caller never loops", async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    const { loadAppBundledTools } = await import("@agentproto/app")
    const { authorizeAppTool } = await import("../apps/tool-approval.js")
    const { withRunLaunchers } = await import("../orchestration/run-launchers-context.js")
    const tool = (await loadAppBundledTools(dir)).tools.find(t => t.id === "crm.list")!
    const seen: Array<string | undefined> = []
    const callGate = { check: async (c: { sessionId?: string }) => { seen.push(c.sessionId); return { kind: "pass", ruleIds: [] } } }
    const asked = async (launchers: Array<{ sessionId: string; gone?: boolean }>) => {
      seen.length = 0
      await withRunLaunchers(launchers.map(l => ({ proved: false, ...l })), () => authorizeAppTool(tool, "@test/crm", {}, { callGate: callGate as never }))
      return [...seen]
    }
    expect(await asked([{ sessionId: "sess_a" }])).toEqual(["sess_a"])
    expect(await asked([{ sessionId: "sess_a" }, { sessionId: "sess_b" }])).toEqual(["sess_a", "sess_b"])
    expect(await asked([{ sessionId: "sess_g", gone: true }, { sessionId: "sess_h", gone: true }])).toEqual([undefined])
    expect(await asked([{ sessionId: "sess_a" }, { sessionId: "sess_g", gone: true }])).toEqual(["sess_a", undefined])
  })

  it("an app tool without an exposed name is refused by the general door, its target or its id; with one, only that name counts", async () => {
    const { authorizeAppTool } = await import("../apps/tool-approval.js")
    const { reachableNames } = await import("../apps/reachable-names.js")
    const { withRunLaunchers } = await import("../orchestration/run-launchers-context.js")
    const { loadAppBundledTools } = await import("@agentproto/app")
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    const tool = (await loadAppBundledTools(dir)).tools.find(t => t.id === "crm.list")!
    const names = reachableNames(undefined, "crm.list", "@test/crm")
    expect(names).toEqual(["app_tool_call", appToolModeTarget("@test/crm", "crm.list"), "crm.list"])
    for (const n of names) {
      await expect(withRunLaunchers([{ sessionId: "sess_g", proved: false, gone: true, denyGrants: [n.startsWith("app:") ? { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: n }] } : DENY(n)] }], () => authorizeAppTool(tool, "@test/crm", {}, { reachable: names }))).rejects.toThrow(/refuse/i)
    }
    const exposed = reachableNames({ exposes: { prefix: "inv", tools: [{ id: "crm.list" }] } }, "crm.list", "@test/crm")
    expect(exposed).toHaveLength(1)
    expect(exposed).not.toContain("app_tool_call")
  })

  it("a session behind the run that is gone is never the owner; a call with no session behind it is unchanged", async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    const { loadAppBundledTools } = await import("@agentproto/app")
    const { authorizeAppTool } = await import("../apps/tool-approval.js")
    const { withRunLaunchers } = await import("../orchestration/run-launchers-context.js")
    const tool = (await loadAppBundledTools(dir)).tools.find(t => t.id === "crm.list")!
    const principals: Array<string | undefined> = []
    const mode = (input: { principal?: string }) => { principals.push(input.principal); return undefined }
    const run = async (launchers: Array<{ sessionId: string; proved: boolean; gone?: boolean }>) => {
      principals.length = 0
      await withRunLaunchers(launchers, () => authorizeAppTool(tool, "@test/crm", {}, { mode: mode as never }))
      return [...principals]
    }
    expect(await run([])).toEqual(["owner"])
    expect(await run([{ sessionId: "sess_live", proved: false }])).toEqual(["sess_live"])
    expect(await run([{ sessionId: "sess_gone", proved: false, gone: true }])).toEqual(["unidentified"])
    // the gate is told whose approvals to look for: the gone session's, and none for a call with no session behind it
    const seen: Array<{ sessionId?: string; unidentified?: string }> = []
    installCallGate({ check: async (c: { sessionId?: string; unidentified?: string }) => { seen.push({ sessionId: c.sessionId, unidentified: c.unidentified }); return { kind: "pass", ruleIds: [] } } } as never)
    try {
      await withRunLaunchers([{ sessionId: "sess_gone", proved: false, gone: true }], () => authorizeAppTool(tool, "@test/crm", {}, {}))
      await authorizeAppTool(tool, "@test/crm", {}, {})
    } finally {
      installCallGate(undefined)
    }
    expect(seen).toEqual([{ sessionId: undefined, unidentified: "sess_gone" }, { sessionId: undefined, unidentified: undefined }])
  })

  it("a deny the session carried at launch still refuses what a step reaches, once the session is gone", async () => {
    const { authorizeAppTool } = await import("../apps/tool-approval.js")
    const { withRunLaunchers } = await import("../orchestration/run-launchers-context.js")
    const { loadAppBundledTools } = await import("@agentproto/app")
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    const tool = (await loadAppBundledTools(dir)).tools.find(t => t.id === "crm.list")!
    const gone = (name: string) => [{ sessionId: "sess_gone", proved: false, gone: true, denyGrants: [DENY(name)] }]
    // the exposed name is the real one (a prefix that is not the id's): only that name counts
    await expect(withRunLaunchers(gone("inv_list"), () => authorizeAppTool(tool, "@test/crm", {}, { reachable: ["inv_list"] }))).rejects.toThrow(/refuse/i)
    await expect(withRunLaunchers(gone("crm_list"), () => authorizeAppTool(tool, "@test/crm", {}, { reachable: ["inv_list"] }))).resolves.toBeUndefined()
  })
})

describe("the call token of a step when a launcher goes away", () => {
  const probe = (file: string) => `const fs=require("fs");const t=process.env.AGENTPROTO_APP_CALL_TOKEN||"";fs.writeFileSync(${JSON.stringify(file)},JSON.stringify({token:t,session:process.env.AGENTPROTO_CALLER_SESSION_ID||""}));console.log(JSON.stringify({listed:true}))`
  const stepWith = async (sessions: { get(id: string): unknown }) => {
    const out = join(home, `probe-${Math.random().toString(36).slice(2)}.json`)
    const dir = await buildApp({ id: "@test/crm", prefix: "crm", passEnv: ["AGENTPROTO_APP_CALL_TOKEN", "AGENTPROTO_CALLER_SESSION_ID"], script: probe(out) })
    const { resolveAppToolsForWorkflow } = await import("../apps/workflow-tools.js")
    const reg = await resolveAppToolsForWorkflow({ listApps: () => [{ appId: "@test/crm", dir, workflows: [] }] } as never, "list-flow", join(dir, ".agentproto", "workflows", "list-flow", "WORKFLOW.md"), {
      launchers: [{ sessionId: "sess_l", proved: true }],
      sessions: sessions as never,
    })
    const execute = listExecute(reg)
    await execute({ input: { q: "x" }, signal: new AbortController().signal, driverCtx: {} } as never)
    return JSON.parse(await readFile(out, "utf8")) as { token: string; session: string }
  }

  it("a launcher still there: the control gets a token and its session", async () => {
    const seen = await stepWith({ get: () => ({}) })
    expect(seen.token).not.toBe("")
    expect(seen.session).toBe("sess_l")
  })
  it("a launcher gone before the step: the step is refused, as a daemon tool step is", async () => {
    await expect(stepWith({ get: () => undefined })).rejects.toThrow(/no longer exists/)
  })
  it("a launcher revoked while the step waited: no token", async () => {
    const { revokeCallTokensOf } = await import("../approvals/app-calls/tokens.js")
    // the session is still listed, but a revocation lands after the step began (the mark is taken first of all)
    let revoked = false
    const sessions = { get: () => { if (!revoked) { revoked = true; revokeCallTokensOf("sess_l") } return {} } }
    const seen = await stepWith(sessions)
    expect(revoked).toBe(true)
    expect(seen.token).toBe("")
  })
  it("a launcher that goes away while the manifest and bindings are read gets no token either", async () => {
    let calls = 0
    await stepWith({ get: () => { calls++; return {} } })
    const total = calls
    calls = 0
    // the last look at the session, after everything was awaited, finds it gone
    const seen = await stepWith({ get: () => (++calls >= total ? undefined : {}) })
    expect(calls).toBeGreaterThanOrEqual(total)
    expect(seen).toEqual({ token: "", session: "" })
  })
  it("a token never says the session is proved without naming it", async () => {
    const { mintCallToken, verifyCallToken } = await import("../approvals/app-calls/tokens.js")
    const t = mintCallToken({ appId: "@test/crm", toolId: "crm.list", sessionProved: true })
    const v = verifyCallToken(t.token)
    expect(v.ok && v.grant.sessionProved).toBe(false)
  })
})

describe("a workflow started by a session whose tool lists exclude a bundled app tool", () => {
  const stepFor = async (toolRestrictions: Record<string, unknown>, declared?: boolean) => {
    const out = join(home, `probe-${Math.random().toString(36).slice(2)}.json`)
    const dir = await buildApp({ id: "@test/crm", prefix: "crm", script: `require("fs").writeFileSync(${JSON.stringify(out)},"ran");console.log(JSON.stringify({listed:true}))` })
    const { resolveAppToolsForWorkflow } = await import("../apps/workflow-tools.js")
    const reg = await resolveAppToolsForWorkflow({ listApps: () => [{ appId: "@test/crm", dir, workflows: [] }] } as never, "list-flow", join(dir, ".agentproto", "workflows", "list-flow", "WORKFLOW.md"), {
      launchers: [{ sessionId: "sess_narrow", proved: true }],
      sessions: { get: (id: string) => (id === "sess_narrow" ? { id, toolRestrictions } : undefined) } as never,
      ...(declared === undefined ? {} : { declared }),
    })
    const execute = listExecute(reg)
    const ran = async () => { try { await readFile(out, "utf8"); return true } catch { return false } }
    return { step: () => execute({ input: { q: "x" }, signal: new AbortController().signal, driverCtx: {} } as never), ran }
  }

  it("cannot run that tool step: refused before the driver runs", async () => {
    const { step, ran } = await stepFor({ allowTools: ["file_read"] })
    await expect(step()).rejects.toThrow(/refused to the session that started this run \(sess_narrow\).*tool lists/)
    expect(await ran()).toBe(false)
  })

  it("runs it when the lists leave the tool in", async () => {
    const { step, ran } = await stepFor({ denyTools: ["file_read"] })
    await step()
    expect(await ran()).toBe(true)
  })

  it("cannot run it when the deny list names the tool under any one of its names, in a declared workflow or an ad-hoc one", async () => {
    const { reachableNames } = await import("../apps/reachable-names.js")
    const names = reachableNames(undefined, "crm.list", "@test/crm")
    expect(names).toHaveLength(3)
    for (const name of names) {
      for (const declared of [true, false]) {
        const { step, ran } = await stepFor({ denyTools: [name] }, declared)
        await expect(step(), `${name} declared=${declared}`).rejects.toThrow(/refused to the session that started this run \(sess_narrow\)/)
        expect(await ran(), `${name} declared=${declared}`).toBe(false)
      }
    }
  })
})

describe("an app's own agent, limited by its allow list, launching the workflows its app declares", () => {
  const declaredPath = async (dir: string) => join(dir, (matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8")).data as { workflows: Array<{ path: string }> }).workflows[0]!.path)
  const adHoc = async (tool: string, dir?: string) => {
    const at = dir ?? (await mkdtemp(join(home, "wf-")))
    const path = join(at, "WORKFLOW.md")
    await mkdir(at, { recursive: true })
    await writeFile(path, `---\nname: Probe\nid: probe-${Math.random().toString(36).slice(2)}\ndescription: One tool step.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: s\n    kind: tool\n    tool: ${tool}\n---\n`, "utf8")
    return path
  }
  // The agent may launch workflows; the step tools are left out of its allow list on purpose.
  const narrow = () => spawnCaller({ toolRestrictions: { allowTools: ["workflow_run_file"] } })

  it("runs the step of a declared workflow on a bundled app tool outside its allow list", async () => {
    const app = await buildApp({ id: "@test/crm", prefix: "crm" })
    expect((await install(app)).isError).toBe(false)
    const run = await runAndWait(narrow(), await declaredPath(app))
    expect(run.status, run.text).toBe("done")
  })

  it("runs the step of a declared workflow on a daemon tool outside its allow list, and reports it", async () => {
    const daemon = await buildApp({ id: "@test/health", prefix: "health", stepTool: "daemon_health" })
    expect((await install(daemon)).isError).toBe(false)
    const caller = narrow()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const run = await runAndWait(caller, await declaredPath(daemon))
      expect(run.status, run.text).toBe("done")
      expect(warn.mock.calls.map(c => String(c[0])).some(l => l.includes("daemon_health") && l.includes(caller))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it("refuses the same tool in a workflow the session supplied: a file of its own, or one written into the app's directory", async () => {
    const app = await buildApp({ id: "@test/crm", prefix: "crm" })
    expect((await install(app)).isError).toBe(false)
    const caller = narrow()
    for (const path of [await adHoc("daemon_health"), await adHoc("daemon_health", join(app, ".agentproto", "workflows", "extra")), await adHoc("crm.list", join(app, ".agentproto", "workflows", "extra2"))]) {
      const run = await runAndWait(caller, path)
      expect(run.status, path).toBe("failed")
      expect(run.text).toContain("refused to the session that started this run")
    }
  })

  it("refuses the step of a declared workflow rewritten in place since the app was installed, until the app is reinstalled", async () => {
    const app = await buildApp({ id: "@test/rewritten", prefix: "rw" })
    expect((await install(app)).isError).toBe(false)
    const path = await declaredPath(app)
    const original = await readFile(path, "utf8")
    expect(original).toContain("tool: rw.list")
    const caller = narrow()
    // Same path, another step: the file now runs a daemon tool the session's allow list leaves out.
    await writeFile(path, original.replace("tool: rw.list", "tool: daemon_health"), "utf8")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const run = await runAndWait(caller, path)
      expect(run.status, run.text).toBe("failed")
      expect(run.text).toContain("refused to the session that started this run")
      expect(warn.mock.calls.map(c => String(c[0])).some(l => l.includes("differs from the workflow \"@test/rewritten\" declared"))).toBe(true)
    } finally {
      warn.mockRestore()
    }
    // The file as it was installed runs again; a reinstall sanctions the change.
    await writeFile(path, original, "utf8")
    expect((await runAndWait(caller, path)).status).toBe("done")
    await writeFile(path, original.replace("tool: rw.list", "tool: daemon_health"), "utf8")
    expect((await install(app)).isError).toBe(false)
    const after = await runAndWait(caller, path)
    expect(after.status, after.text).toBe("done")
  })

  it("an install record without the digest of a workflow gives it no allowance", async () => {
    const { isWorkflowAsInstalled, workflowDigest } = await import("../apps/install/workflow-digest.js")
    const { loadWorkflowHandle } = await import("@agentproto/workflow-loader")
    const app = await buildApp({ id: "@test/legacy", prefix: "lg" })
    const path = await declaredPath(app)
    const handle = await loadWorkflowHandle(path)
    const workflows = [{ id: "list-flow", path }]
    expect(isWorkflowAsInstalled({ workflows }, path, handle)).toBe(false)
    expect(isWorkflowAsInstalled({ workflows, workflowDigests: { [path]: workflowDigest(handle) } }, path, handle)).toBe(true)
    // A digest for a path the app no longer lists does not count either.
    expect(isWorkflowAsInstalled({ workflows: [], workflowDigests: { [path]: workflowDigest(handle) } }, path, handle)).toBe(false)
  })

  it("a session refused agent_start cannot reach it through a step, declared workflow or not", async () => {
    const app = await buildApp({ id: "@test/spawner", prefix: "spawner", stepTool: "agent_start" })
    expect((await install(app)).isError).toBe(false)
    const listed = spawnCaller({ toolRestrictions: { allowTools: ["workflow_run_file"], denyTools: ["agent_start", "agent_prompt"] } })
    const explicit = spawnCaller({ toolRestrictions: { allowTools: ["workflow_run_file"] }, toolDenyGrants: [DENY("agent_start")] })
    for (const caller of [listed, explicit]) {
      for (const path of [await declaredPath(app), await adHoc("agent_start")]) {
        const run = await runAndWait(caller, path)
        expect(run.status, `${caller} ${path}`).toBe("failed")
        expect(run.text).toContain("agent_start")
        expect(run.text).toContain("refused to the session that started this run")
      }
    }
  })
})

describe("a declared workflow whose launcher retired before the next step", () => {
  const appStep = async (opts: { declared: boolean; launcher?: Record<string, unknown> }) => {
    const out = join(home, `probe-${Math.random().toString(36).slice(2)}.json`)
    const dir = await buildApp({ id: "@test/crm", prefix: "crm", script: `require("fs").writeFileSync(${JSON.stringify(out)},"ran");console.log(JSON.stringify({listed:true}))` })
    const { resolveAppToolsForWorkflow } = await import("../apps/workflow-tools.js")
    const reg = await resolveAppToolsForWorkflow({ listApps: () => [{ appId: "@test/crm", dir, workflows: [] }] } as never, "list-flow", join(dir, ".agentproto", "workflows", "list-flow", "WORKFLOW.md"), {
      launchers: [{ sessionId: "sess_retired", proved: true, ...opts.launcher }] as never,
      sessions: { get: () => undefined } as never,
      declared: opts.declared,
    })
    const execute = listExecute(reg)
    const ran = async () => { try { await readFile(out, "utf8"); return true } catch { return false } }
    return { step: () => execute({ input: { q: "x" }, signal: new AbortController().signal, driverCtx: {} } as never), ran }
  }

  it("runs the next app tool step", async () => {
    const { step, ran } = await appStep({ declared: true })
    await step()
    expect(await ran()).toBe(true)
  })
  it("runs the next daemon tool step", async () => {
    const { listsRefusal } = await import("../tools/launcher-gate.js")
    expect(listsRefusal({ tool: "daemon_health", launchers: [{ sessionId: "sess_retired", proved: true }], sessions: { get: () => undefined }, declared: true })).toBeUndefined()
  })
  it("still applies the refusals the launcher carried", async () => {
    const { step, ran } = await appStep({ declared: true, launcher: { denyGrants: [DENY("crm.list")] } })
    await expect(step()).rejects.toThrow(/refused to the session that started this run \(sess_retired\)/)
    expect(await ran()).toBe(false)
  })
  it("still applies the deny list the launcher carried, under any of the tool's names", async () => {
    const { reachableNames } = await import("../apps/reachable-names.js")
    for (const name of reachableNames(undefined, "crm.list", "@test/crm")) {
      const { step, ran } = await appStep({ declared: true, launcher: { denyTools: [name] } })
      await expect(step(), name).rejects.toThrow(/refused to the session that started this run \(sess_retired\): .* is in the deny list the session carried/)
      expect(await ran(), name).toBe(false)
    }
    const { listsRefusal } = await import("../tools/launcher-gate.js")
    expect(listsRefusal({ tool: "daemon_health", launchers: [{ sessionId: "sess_retired", proved: true, denyTools: ["daemon_health"] }], sessions: { get: () => undefined }, declared: true })).toMatch(/deny list the session carried/)
    expect(listsRefusal({ tool: "daemon_health", launchers: [{ sessionId: "sess_retired", proved: true, denyTools: ["file_read"] }], sessions: { get: () => undefined }, declared: true })).toBeUndefined()
  })
  it("the launcher keeps the deny list its session had when it started the run", async () => {
    const { launcherOf } = await import("../orchestration/run-launchers.js")
    const sessions = { get: (id: string) => (id === "sess_l" ? ({ id, toolRestrictions: { allowTools: ["app_call"], denyTools: ["agent_start"] } } as never) : undefined) }
    expect(launcherOf(sessions, "sess_l").denyTools).toEqual(["agent_start"])
    expect(launcherOf({ get: () => ({ id: "sess_l" }) as never }, "sess_l").denyTools).toBeUndefined()
  })
  it("a run started from a step keeps the deny list of the outer run's launcher, after that session is gone", async () => {
    const { withRunLaunchers } = await import("../orchestration/run-launchers-context.js")
    const { callerFields } = await import("../orchestration/run-launchers.js")
    // The nested run's launchers, as `workflow_run_file` called from a step of the outer run records them.
    const outer = [{ sessionId: "sess_retired", proved: true, denyTools: ["crm.list"], gone: false }]
    const nested = withRunLaunchers(outer, () => callerFields({ get: () => undefined }, undefined, undefined, undefined)).launchers
    expect(nested).toEqual([{ sessionId: "sess_retired", proved: true, denyTools: ["crm.list"] }])
    // The session is gone by the time the nested declared workflow reaches its step: the deny list it carried still refuses it.
    const { step, ran } = await appStep({ declared: true, launcher: nested![0] as never })
    await expect(step()).rejects.toThrow(/refused to the session that started this run \(sess_retired\): .* is in the deny list the session carried/)
    expect(await ran()).toBe(false)
  })
  it("a session both behind the outer run and starting the nested one keeps the refusals of both copies", async () => {
    const { withRunLaunchers } = await import("../orchestration/run-launchers-context.js")
    const { callerFields } = await import("../orchestration/run-launchers.js")
    const sessions = { get: (id: string) => (id === "sess_l" ? ({ id, toolRestrictions: { denyTools: ["agent_start"] }, toolDenyGrants: [DENY("file_write")] } as never) : undefined) }
    const outer = [{ sessionId: "sess_l", proved: true, denyTools: ["crm.list"], denyGrants: [DENY("file_read")] }]
    const [l] = withRunLaunchers(outer, () => callerFields(sessions, undefined, undefined, "sess_l")).launchers!
    expect(l!.proved).toBe(true)
    expect([...(l!.denyTools ?? [])].sort()).toEqual(["agent_start", "crm.list"])
    expect(l!.denyGrants).toEqual([DENY("file_read"), DENY("file_write")])
  })
  it("refuses it for a workflow the launcher supplied", async () => {
    const { step, ran } = await appStep({ declared: false })
    await expect(step()).rejects.toThrow(/no longer exists/)
    expect(await ran()).toBe(false)
  })
})

describe("a session started by another session inherits its explicit refusals", () => {
  const setMode = async (mode: "report" | "on" | undefined) => {
    const file = join(process.env.AGENTPROTO_HOME as string, "config.json")
    await mkdir(join(file, ".."), { recursive: true })
    await writeFile(file, JSON.stringify(mode === undefined ? {} : { tools: { inheritDeny: mode } }), "utf8")
  }
  const lines = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map(c => String(c[0])).filter(l => l.includes("[inherit-deny]"))
  afterEach(() => vi.restoreAllMocks())

  it("report (the default) blocks nothing and says once, with no arguments, what would have been refused", async () => {
    const { resetInheritDenyReport } = await import("../tools/inherit-deny.js")
    resetInheritDenyReport()
    await setMode(undefined)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const parent = spawnCaller({ toolDenyGrants: [DENY("daemon_health")] })
    const child = spawnCaller({ parentSessionId: parent })
    const first = await call(child, "daemon_health")
    expect(first.isError, first.text).toBe(false)
    await call(child, "daemon_health")
    expect(lines(warn)).toHaveLength(1)
    expect(lines(warn)[0]).toContain(`session ${child}`)
    expect(lines(warn)[0]).toContain("daemon_health")
  })

  it("on: the child and the grandchild are refused; a session outside the lineage is not", async () => {
    await setMode("on")
    const parent = spawnCaller({ toolDenyGrants: [DENY("daemon_health")] })
    const child = spawnCaller({ parentSessionId: parent })
    const grandchild = spawnCaller({ parentSessionId: child })
    const outside = spawnCaller()
    for (const id of [child, grandchild]) {
      const r = await call(id, "daemon_health")
      expect(r.isError, r.text).toBe(true)
      expect(r.text).toContain("tool_denied")
    }
    expect((await call(outside, "daemon_health")).isError).toBe(false)
    expect((await call(parent, "daemon_health")).isError).toBe(true)
  })

  it("on: the copy taken when the child started keeps applying once the launcher no longer carries the refusal", async () => {
    await setMode("on")
    const parent = spawnCaller({ toolDenyGrants: [DENY("daemon_health")] })
    const child = spawnCaller({ parentSessionId: parent })
    expect(gateway.sessions.get(child)?.inheritedToolDenyGrants).toHaveLength(1)
    gateway.sessions.setToolDenyGrants(parent, undefined)
    expect((await call(child, "daemon_health")).isError).toBe(true)
  })

  it("on: an app tool reached by its exposed name is refused to the child as well", async () => {
    await setMode("on")
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    expect((await install(dir)).isError).toBe(false)
    const parent = spawnCaller({ toolDenyGrants: [DENY("crm_list")] })
    const child = spawnCaller({ parentSessionId: parent })
    const r = await call(child, "crm_list", { q: "x" })
    expect(r.isError, r.text).toBe(true)
    expect(r.text).toContain("tool_denied")
    expect((await call(spawnCaller(), "crm_list", { q: "x" })).isError).toBe(false)
  })

  it("on: an imported tool is refused to the child; report lets it through", async () => {
    const { createImportedCallGuard } = await import("../permissions/imported-call-gate.js")
    const parent = spawnCaller({ toolDenyGrants: [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "crm/send" }] }] })
    const child = spawnCaller({ parentSessionId: parent })
    const guard = createImportedCallGuard({ registry: gateway.sessions, workspace } as never)
    vi.spyOn(console, "warn").mockImplementation(() => {})
    await setMode(undefined)
    expect((await guard({ alias: "crm", toolName: "send", args: {}, context: { callerSessionId: child } })).allow).toBe(true)
    await setMode("on")
    const refused = await guard({ alias: "crm", toolName: "send", args: {}, context: { callerSessionId: child } })
    expect(refused.allow).toBe(false)
  })

  it("a session cannot change the setting; the control is a session with no launcher refusing nothing", async () => {
    const s = spawnCaller()
    for (const args of [{ key: "tools.inheritDeny", value: "report" }, { key: "tools.inheritDeny", unset: true }, { key: "tools", unset: true }]) {
      const r = await call(s, "config_set", args)
      expect(r.text, JSON.stringify(args)).toContain("operator_only")
    }
  })

  it("restart and continue-fresh carry the copy", async () => {
    const { carryRestartedFields } = await import("../lifecycle/restart-carry.js")
    const parent = spawnCaller({ toolDenyGrants: [DENY("daemon_health")] })
    const prev = spawnCaller({ parentSessionId: parent })
    const next = spawnCaller()
    carryRestartedFields(gateway.sessions, gateway.sessions.get(prev)!, next)
    expect(gateway.sessions.get(next)?.inheritedToolDenyGrants).toEqual(gateway.sessions.get(prev)?.inheritedToolDenyGrants)
  })

  it("a run started by a child carries what the child inherited apart from its own: report lets a step through, on refuses it, and so does an agent step", async () => {
    const { resetInheritDenyReport, resetInheritDenyMode } = await import("../tools/inherit-deny.js")
    const { launcherOf } = await import("../orchestration/run-launchers.js")
    const { launcherRefusal } = await import("../tools/launcher-gate.js")
    const { launcherRefusedTool, launchersNow } = await import("../sessions/launcher-grants.js")
    resetInheritDenyReport(); resetInheritDenyMode()
    const parent = spawnCaller({ toolDenyGrants: [DENY("daemon_health"), DENY("agent_start")] })
    const child = spawnCaller({ parentSessionId: parent })
    const l = launcherOf(gateway.sessions, child)
    // kept apart: nothing is the child's own, the refusals are the ones it inherited
    expect(l.denyGrants).toBeUndefined()
    expect(l.inheritedDenyGrants).toHaveLength(2)
    const step = () => launcherRefusal({ tool: "daemon_health", args: {}, launchers: [l], sessions: gateway.sessions })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await setMode("report")
    expect(await step()).toBeUndefined()
    expect(lines(warn).length).toBe(1)
    await setMode("on")
    expect(await step()).toMatch(/daemon_health/)
    // the agent step asks the same question, on the launcher as the run sees it now
    expect(launcherRefusedTool(await launchersNow([l], gateway.sessions), "agent_start")?.sessionId).toBe(child)
    await setMode("report")
    // a call that follows the change sees the new value: the setting is read for each call
    expect(launcherRefusedTool(await launchersNow([l], gateway.sessions), "agent_start")).toBeUndefined()
  })

  it("a restart of an old row, with no copy of its own, keeps the copy the new row was just given", async () => {
    const { carryRestartedFields } = await import("../lifecycle/restart-carry.js")
    const parent = spawnCaller({ toolDenyGrants: [DENY("daemon_health")] })
    const old = spawnCaller({ toolDenyGrants: [DENY("daemon_health")] }) // a row from before the field: it has no copy
    const next = spawnCaller({ parentSessionId: parent })
    expect(gateway.sessions.get(old)?.inheritedToolDenyGrants).toBeUndefined()
    const given = gateway.sessions.get(next)?.inheritedToolDenyGrants
    expect(given).toHaveLength(1)
    carryRestartedFields(gateway.sessions, gateway.sessions.get(old)!, next)
    expect(gateway.sessions.get(next)?.inheritedToolDenyGrants).toEqual(given)
    // carrying a row that has a copy adds to it once
    const withCopy = spawnCaller({ parentSessionId: parent, toolDenyGrants: [DENY("daemon_health")] })
    carryRestartedFields(gateway.sessions, gateway.sessions.get(withCopy)!, next)
    expect(gateway.sessions.get(next)?.inheritedToolDenyGrants).toEqual(given)
  })
})

describe("a tool refused by its exposed name is refused through every door", () => {
  const withUi = async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    const md = join(dir, ".agentproto", "APP.md")
    await writeFile(join(dir, "index.html"), "<html></html>", "utf8")
    await writeFile(md, (await readFile(md, "utf8")).replace(/^---\n/, "---\nui:\n  path: index.html\n  tools: [crm.list]\n"), "utf8")
    expect((await install(dir)).isError).toBe(false)
  }
  const viaGateway = (who: string) => call(who, "app_tool_call", { appId: "@test/crm", tool: "crm.list", args: { q: "x" } })

  it("the exposed name refused: refused by name and through app_tool_call, before anything is asked", async () => {
    await withUi()
    const refused = spawnCaller({ toolDenyGrants: [DENY("crm_list")] })
    const byName = await call(refused, "crm_list", { q: "x" })
    expect(byName.isError).toBe(true)
    const through = await viaGateway(refused)
    expect(through.isError, through.text).toBe(true)
    expect(through.text).toMatch(/refuse|denied|deny/i)
  })
  it("app_tool_call alone refused: the exposed tool stays callable by its name", async () => {
    await withUi()
    const who = spawnCaller({ toolDenyGrants: [DENY("app_tool_call")] })
    expect((await viaGateway(who)).isError).toBe(true)
    expect((await call(who, "crm_list", { q: "x" })).isError).toBe(false)
  })
  it("no refusal: both doors answer as they did", async () => {
    await withUi()
    const who = spawnCaller()
    expect((await call(who, "crm_list", { q: "x" })).isError).toBe(false)
    expect((await viaGateway(who)).isError).toBe(false)
  })
  it("a call with no session behind it is unchanged, and a session with no refusal pays nothing more", async () => {
    const { authorizeAppTool } = await import("../apps/tool-approval.js")
    const { loadAppBundledTools } = await import("@agentproto/app")
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    const tool = (await loadAppBundledTools(dir)).tools.find(t => t.id === "crm.list")!
    await expect(authorizeAppTool(tool, "@test/crm", {}, { callerDenyGrants: [DENY("crm_list")] as never })).resolves.toBeUndefined()
    await expect(authorizeAppTool(tool, "@test/crm", {}, { callerSessionId: "sess_x", callerDenyGrants: [] })).resolves.toBeUndefined()
    await expect(authorizeAppTool(tool, "@test/crm", {}, { callerSessionId: "sess_x", callerDenyGrants: [DENY("crm_list")] as never, reachable: ["crm_list"] })).rejects.toThrow(/refuse|deny/i)
  })
})

describe("a refusal a session inherits is read at the call, through every door", () => {
  const setMode = async (mode: "report" | "on") => {
    const file = join(process.env.AGENTPROTO_HOME as string, "config.json")
    await mkdir(join(file, ".."), { recursive: true })
    await writeFile(file, JSON.stringify({ tools: { inheritDeny: mode } }), "utf8")
  }
  const listed = async () => {
    const dir = await buildApp({ id: "@test/crm", prefix: "crm" })
    const md = join(dir, ".agentproto", "APP.md")
    await writeFile(join(dir, "index.html"), "<html></html>", "utf8")
    await writeFile(md, (await readFile(md, "utf8")).replace(/^---\n/, "---\nui:\n  path: index.html\n  tools: [crm.list, daemon_health]\n"), "utf8")
    expect((await install(dir)).isError).toBe(false)
  }
  afterEach(() => vi.restoreAllMocks())

  // door × tool: how each reaches the tool, and the name a refusal is written on
  const doors: Array<{ door: string; tool: "app" | "daemon"; name: string; go: (who: string) => Promise<{ isError: boolean; text: string }> }> = [
    { door: "exposed MCP name", tool: "app", name: "crm_list", go: who => call(who, "crm_list", { q: "x" }) },
    { door: "exposed MCP name", tool: "daemon", name: "daemon_health", go: who => call(who, "daemon_health") },
    { door: "app_tool_call (MCP)", tool: "app", name: "crm_list", go: who => call(who, "app_tool_call", { appId: "@test/crm", tool: "crm.list", args: { q: "x" } }) },
    { door: "app_tool_call (MCP)", tool: "daemon", name: "daemon_health", go: who => call(who, "app_tool_call", { appId: "@test/crm", tool: "daemon_health", args: {} }) },
    { door: "HTTP route", tool: "app", name: "crm_list", go: who => toolCallRoute("@test/crm", "crm.list", who) },
    { door: "HTTP route", tool: "daemon", name: "daemon_health", go: who => toolCallRoute("@test/crm", "daemon_health", who) },
  ]
  const cases = doors.flatMap(d => (["report", "on"] as const).flatMap(mode => (["own", "inherited"] as const).map(kind => ({ ...d, mode, kind }))))

  it.each(cases)("$door, $tool tool, setting $mode, refusal $kind", async ({ tool, name, go, mode, kind }) => {
    const { resetInheritDenyReport, resetInheritDenyMode } = await import("../tools/inherit-deny.js")
    resetInheritDenyReport(); resetInheritDenyMode()
    await listed()
    await setMode(mode)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const refusal = DENY(name)
    const who = kind === "own"
      ? spawnCaller({ toolDenyGrants: [refusal] })
      : spawnCaller({ parentSessionId: spawnCaller({ toolDenyGrants: [refusal] }) })
    const r = await go(who)
    const refused = r.isError
    const noted = warn.mock.calls.map(c => String(c[0])).some(l => l.includes("[inherit-deny]") && l.includes(name))
    // own: refused whatever the setting; inherited: refused under `on`, let through and noted under `report`
    expect(refused, `${tool} ${kind} ${mode}: ${r.text}`).toBe(kind === "own" || mode === "on")
    expect(noted, `${tool} ${kind} ${mode}: line`).toBe(kind === "inherited" && mode === "report")
  })

  it("the setting turned on after the server was built is seen by the next app_tool_call", async () => {
    await listed()
    await setMode("report")
    const who = spawnCaller({ parentSessionId: spawnCaller({ toolDenyGrants: [DENY("crm_list")] }) })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    expect((await call(who, "app_tool_call", { appId: "@test/crm", tool: "crm.list", args: { q: "x" } })).isError).toBe(false)
    await setMode("on")
    expect((await call(who, "app_tool_call", { appId: "@test/crm", tool: "crm.list", args: { q: "x" } })).isError).toBe(true)
  })
})
