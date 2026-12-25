/** `requires.agentproto` through a real daemon, started as an older or a newer release over the same home. */
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { defineAgent } from "@agentproto/agent"
import { defineApp } from "@agentproto/app"
import { defineWorkflow } from "@agentproto/workflow"
import type { GatewayHandle } from "../../../index.js"
import { minimumReleaseProblem } from "../minimum-release.js"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const APP = "@acme/clerk"
const TOO_OLD = /needs agentproto 2\.1\.0 or later, and this one is 2\.0\.0\. Update agentproto/

let home: string
let gateway: GatewayHandle | undefined
let started: number

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo
      srv.close(() => resolve(port))
    })
  })

async function boot(version: string, release?: string): Promise<void> {
  await gateway?.stop()
  const { initDataRoot } = await import("../../data-markers.js")
  initDataRoot(join(home, ".agentproto", "app-data"))
  const { createGateway } = await import("../../../index.js")
  gateway = await createGateway({
    workspace: join(home, "work"), specs: [], port: await freePort(), boot: false, persist: true, version,
    build: { sha: "abc1234", ...(release ? { release } : {}) },
    resolveAgentAdapter: (async () => ({
      commandPreview: "test double",
      async startSession() {
        started += 1
        return { sessionId: `acp-${started}`, async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }
      },
    })) as never,
  })
}

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway!.url}/mcp`)))
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    return { isError: r.isError === true, text: r.content.map(c => c.text).join("\n") }
  } finally {
    await client.close()
  }
}

async function emitApp(version: string, agentproto?: string): Promise<string> {
  const dir = await mkdtemp(join(home, "app-"))
  await defineApp({
    id: APP, name: "Clerk", version, ...(agentproto ? { requires: { agentproto } } : {}),
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "clerk", description: "Files things.", model: "claude-sonnet-5", metadata: { harness: "claude-code" }, workflows: [{ ref: "filing" }] }), body: "File things." }],
    // Started without `q`, a run is recorded as failed, so it can be retried.
    workflows: [defineWorkflow({ id: "filing", name: "Filing", description: "Files things.", version: "0.1.0", inputs: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }, outputs: {}, steps: [{ id: "s", kind: "tool", tool: "app_list", inputs: {} }] })],
  }).emit(dir)
  return dir
}

const write = async (dir: string, path: string, data: Record<string, unknown>) => {
  await mkdir(join(dir, ".agentproto", path, ".."), { recursive: true })
  await writeFile(join(dir, ".agentproto", path), matter.stringify("", data), "utf8")
}
/** Add `fields` to the app's APP.md. */
async function extend(dir: string, fields: Record<string, unknown>): Promise<string> {
  const { data } = matter(await readFile(join(dir, ".agentproto", "APP.md"), "utf8"))
  await write(dir, "APP.md", { ...data, ...fields })
  return dir
}

const run = () => call("app_run", { appId: APP, cwd: join(home, "work") })

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "minimum-release-"))
  await mkdir(join(home, "work"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("USERPROFILE", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  started = 0
})
afterEach(async () => {
  await gateway?.stop()
  gateway = undefined
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe("an app that needs a newer agentproto", () => {
  it("is not installed on an older one, and an update that needs it leaves the installed version working", async () => {
    await boot("2.0.0")
    const first = await call("app_install", { dir: await emitApp("1.0.0", "2.1.0") })
    expect(first.isError).toBe(true)
    expect(first.text).toMatch(TOO_OLD)
    expect((await call("app_list", {})).text).not.toContain(APP)

    expect((await call("app_install", { dir: await emitApp("1.0.0") })).isError).toBe(false)
    expect((await call("app_install", { dir: await emitApp("1.1.0", "2.1.0") })).text).toMatch(TOO_OLD)
    const listed = (await call("app_list", {})).text
    expect(listed).toContain("1.0.0")
    expect(listed).not.toContain("1.1.0")
    expect((await run()).isError).toBe(false)
    expect(started).toBe(1)
  })

  it("installed, then the host goes back to an older release: not started, not removed, and it starts again after the update", async () => {
    await boot("2.0.0", "2.1.0")
    const dir = await emitApp("1.0.0", "2.1.0")
    const installed = await call("app_install", { dir })
    expect(installed.isError, installed.text).toBe(false)
    const written = await call("app_data_write", { appId: APP, path: "note.txt", content: "kept" })
    expect(written.isError, written.text).toBe(false)

    await boot("2.0.0")
    const refused = await run()
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(TOO_OLD)
    expect(started).toBe(0)
    expect((await call("app_list", {})).text).toContain(APP)
    expect((await call("app_data_read", { appId: APP, path: "note.txt" })).text).toContain("kept")

    await boot("2.1.0")
    expect((await run()).isError).toBe(false)
    expect(started).toBe(1)
  })

  it("after going back, its workflows do not start either: by file, on a schedule, or as a retry", async () => {
    await boot("2.1.0")
    const dir = await emitApp("1.0.0", "2.1.0")
    expect((await call("app_install", { dir })).isError).toBe(false)
    const [file] = (await readdir(dir, { recursive: true })).filter(f => f.endsWith("WORKFLOW.md"))
    const path = join(dir, file!)
    const launched = await call("workflow_run_file", { path })
    const { runId } = JSON.parse(launched.text) as { runId: string }
    expect(launched.text).toContain('"status":"failed"')
    const job = await call("cron_create", { schedule: "0 3 1 1 *", action: { kind: "tool", tool: "workflow_run_file", inputs: { path } } })
    expect(job.isError, job.text).toBe(false)
    const jobId = (/"(?:jobId|id)":\s*"([^"]+)"/.exec(job.text) ?? [])[1]!

    await boot("2.0.0")
    const before = (await call("workflow_list", {})).text
    for (const refused of [
      await call("workflow_run_file", { path }),
      await call("workflow_run_file", { path, appId: "@acme/other" }),
      await call("workflow_retry", { runId }),
      await call("workflow_start", { workflowId: "filing", stages: [{ steps: [{ label: "x", harness: "claude-code", prompt: "x" }] }] }),
      await call("cron_run", { jobId }),
    ]) expect(refused.text).toMatch(TOO_OLD)
    expect((await call("workflow_list", {})).text).toBe(before)

    await boot("2.1.0")
    const again = await call("workflow_retry", { runId, input: { q: "now" } })
    expect(again.isError, again.text).toBe(false)
  })

  it("after going back, its session is not resumed, restarted, continued or handed off, and it resumes after the update", async () => {
    await boot("2.1.0")
    expect((await call("app_install", { dir: await emitApp("1.0.0", "2.1.0") })).isError).toBe(false)
    const ran = await run()
    const sessionId = /"sessionId":\s*"([^"]+)"/.exec(ran.text)?.[1]
    expect(sessionId, ran.text).toBeDefined()
    expect(started).toBe(1)

    await boot("2.0.0")
    const row = async () => (await call("session_list", {})).text
    const before = await row()
    for (const [name, args] of [
      ["agent_prompt", { sessionId, prompt: "go on" }],
      ["session_restart", { sessionId }],
      ["session_continue_fresh", { sessionId }],
      ["session_handoff", { sessionId, harness: "codex" }],
      ["agent_start", { harness: "claude-code", cwd: join(home, "work"), parentSessionId: sessionId, prompt: "help" }],
    ] as const) {
      const refused = await call(name, args)
      expect(refused.isError, `${name}: ${refused.text}`).toBe(true)
      expect(refused.text, name).toMatch(TOO_OLD)
    }
    expect(started).toBe(1)
    expect(await row()).toBe(before)

    await boot("2.1.0")
    const again = await call("agent_prompt", { sessionId, prompt: "go on" })
    expect(again.isError, again.text).toBe(false)
    expect(started).toBe(2)
  })

  it("after going back, its own tools do not run, exposed or from its page, and its page still reads its data", async () => {
    await boot("2.1.0")
    const dir = await emitApp("1.0.0", "2.1.0")
    await write(dir, "tools/scan/TOOL.md", { schema: "agentproto/tool/v1", id: "scan", name: "scan", description: "Scans.", version: "1.0.0", inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: {} } })
    await write(dir, "drivers/scan-cli/DRIVER.md", {
      schema: "agentproto/driver/v1", id: "scan-cli", name: "scan driver", description: "node.", version: "1.0.0", kind: "cli",
      implements: [{ tool: "scan", version: "*", metadata: { cli: { argv: ["-e", "console.log(JSON.stringify({ scanned: true }))"], outputFormat: "json" } } }],
      metadata: { cli: { bin: process.execPath } },
    })
    await mkdir(join(dir, ".agentproto", "ui"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "ui", "index.html"), "<title>Clerk</title>")
    await extend(dir, {
      ui: { path: ".agentproto/ui/index.html", tools: ["scan", "imported:acme/ping", "app_data_read"] },
      exposes: { workflows: ["filing"], prefix: "clerk", tools: [{ id: "scan", access: "read", description: "Scans." }] },
    })
    const installed = await call("app_install", { dir })
    expect(installed.isError, installed.text).toBe(false)
    expect((await call("app_data_write", { appId: APP, path: "note.txt", content: "kept" })).isError).toBe(false)
    const caller = await extend(await emitApp("1.0.0"), { id: "@acme/caller", requires: { apps: [{ id: APP, workflows: ["filing"] }] } })
    expect((await call("app_install", { dir: caller })).isError).toBe(false)

    const fromPage = (tool: string, args = {}) => call("app_tool_call", { appId: APP, tool, args })
    const both = async () => [await call("clerk_scan", {}), await fromPage("scan")].map(r => r.text)
    for (const text of await both()) expect(text).toContain("scanned")
    expect((await fromPage("imported:acme/ping")).text).not.toMatch(TOO_OLD) // no such import here: it got as far as looking for it

    await boot("2.0.0")
    for (const text of await both()) expect(text).toMatch(TOO_OLD)
    expect((await fromPage("imported:acme/ping")).text).toMatch(TOO_OLD)
    const page = await fetch(`${gateway!.url}/apps/${encodeURIComponent(APP)}/ui`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("<title>Clerk</title>")
    expect((await fromPage("app_data_read", { appId: APP, path: "note.txt" })).text).toContain("kept")
    const called = await call("app_call", { callerAppId: "@acme/caller", appId: APP, workflow: "filing", input: { q: "now" } })
    expect(called.text).toMatch(TOO_OLD)
    expect(called.text).toContain("host-too-old")
  })

  it("does not run the app's build command before refusing the install", async () => {
    await boot("2.0.0")
    const dir = await extend(await emitApp("1.0.0", "2.1.0"), { ui: { path: "out/index.html", build: { command: "mkdir -p out && echo built > out/index.html" } } })
    expect((await call("app_install", { dir })).text).toMatch(TOO_OLD)
    expect(existsSync(join(dir, "out"))).toBe(false)
  })

  it("a build made from a checkout counts as the release it will become, and says so", async () => {
    await boot("2.0.0", "2.1.0")
    expect((await call("daemon_health", {})).text).toMatch(/"release":\s*"2\.1\.0"/)
  })
})

describe("minimumReleaseProblem", () => {
  const problem = (release: string | undefined, minimum: string | undefined = "2.1.0") => minimumReleaseProblem({ appId: APP, minimum, release })

  it("takes that release and every later one, a later major included", () => {
    for (const release of ["2.1.0", "2.1.1", "2.10.0", "3.0.0", "2.1.0-dev"]) expect(problem(release)).toBeUndefined()
    for (const release of ["2.0.9", "1.9.0"]) expect(problem(release)).toContain("Update agentproto")
  })

  it("refuses when the host does not know its release, and never when nothing is asked", () => {
    expect(problem(undefined)).toContain("does not say which release")
    expect(problem("dev")).toBeDefined()
    expect(minimumReleaseProblem({ appId: APP, minimum: undefined, release: undefined })).toBeUndefined()
  })
})
