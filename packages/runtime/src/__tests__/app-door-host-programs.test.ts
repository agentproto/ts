/**
 * The pull requests, workflow runs and git status the daemon looks up for a session of an app, with `apps.door` on and off.
 * Real `createGateway`, isolated HOME, a made-up app; stand-ins for `gh` and `git` write down how they are called.
 */

import { execFileSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"

import type { GatewayHandle } from "../index.js"
import type { StartOptions } from "../apps/door/launch.js"
import type { AgentSessionLike } from "../sessions/sessions.js"

// The commands of the test run as they are: what the sandbox closes is tested in `app-door-gateway.test.ts`.
vi.mock("@agentproto/command-sandbox", async original => ({
  ...(await original<typeof import("@agentproto/command-sandbox")>()),
  resolveCommandSandbox: () => ({ id: "test", closesThisMachine: true, wrap: (argv: string[]) => argv }),
}))

// These tests wait on purpose, for calls that must not come (1.5 s each) and for calls that must (15 s at most).
vi.setConfig({ testTimeout: 30_000 })

const APP = "@acme/app"
const PR = "https://github.com/acme/widgets/pull/7"
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

let home = "", workspace = "", appDir = "", bin = "", ghLog = "", gitLog = ""
let gateway: GatewayHandle | undefined
let starts: StartOptions[]
let resolved: string[]
/** What the agent does in its turn. */
let turn: Array<Record<string, unknown>>

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "app-door-host-")))
  bin = join(home, "bin")
  ghLog = join(home, "gh.log")
  await mkdir(bin)
  await writeFile(join(bin, "gh"), `#!/bin/sh
echo "$*" >> '${ghLog}'
case "$1 $2" in
  "pr create") echo '${PR}' ;;
  "repo view") echo acme/widgets ;;
  "pr view") echo '{"body":"Text.","title":"T","headRefName":"b","state":"OPEN"}' ;;
  *) echo '{}' ;;
esac
`)
  await chmod(join(bin, "gh"), 0o755)
  gitLog = join(home, "git.log")
  await writeFile(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${gitLog}'\nexit 1\n`)
  await chmod(join(bin, "git"), 0o755)
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  vi.stubEnv("PATH", [bin, process.env.PATH].join(delimiter))
  await import("../index.js")
}, 60_000)
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

beforeEach(async () => {
  starts = []
  resolved = []
  turn = []
  await writeFile(ghLog, "")
  workspace = await mkdtemp(join(home, "ws-"))
  await mkdir(join(workspace, ".agentproto"), { recursive: true })
  await writeFile(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["gh"] }))
})
afterEach(async () => { await gateway?.stop(); gateway = undefined })

async function open(door: boolean): Promise<void> {
  const dot = process.env.AGENTPROTO_HOME as string
  await mkdir(dot, { recursive: true })
  await rm(join(dot, "apps.json"), { force: true })
  await writeFile(join(dot, "config.json"), JSON.stringify({ apps: { door }, sentinel: { autoWatchPrs: true } }))
  const { initDataRoot } = await import("../apps/data-markers.js")
  initDataRoot(join(dot, "app-data"))
  appDir = await mkdtemp(join(home, "app-"))
  await defineApp({
    id: APP, name: APP, workflows: [],
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "Worker.", model: "claude-sonnet-5" }), body: "Work." }],
  } as never).emit(appDir)
  const { createGateway } = await import("../index.js")
  gateway = await createGateway({
    workspace, specs: [], port: await freePort(), boot: false, persist: false, persistPath: join(home, "sessions.json"),
    resolveOpenPr: async (cwd: string) => { resolved.push(cwd); return null },
    readPrText: async (url: string) => { execFileSync("gh", ["pr", "view", url]); return undefined },
    resolveAgentAdapter: async () => ({
      commandPreview: "mock", supportsFsZones: true, closesLocalPorts: true,
      startSession: async (o: StartOptions): Promise<AgentSessionLike> => {
        starts.push(o)
        return { sessionId: `acp_${starts.length}`, async *send() { yield* turn as never[]; yield { kind: "text-delta", text: `Opened ${PR}\n` } as never; yield { kind: "turn-end", reason: "completed" } as never }, async cancel() {}, async close() {} }
      },
    }) as never,
  } as never)
  await call(`${gateway.url}/mcp`, {}, "app_install", { dir: appDir })
}

const call = async (url: string, headers: Record<string, string>, name: string, args: Record<string, unknown>): Promise<string> => {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
    const text = r.content.map(x => x.text).join("\n")
    expect(r.isError === true, text).toBe(false)
    return text
  } finally { await client.close() }
}
const operator = (name: string, args: Record<string, unknown>): Promise<string> => call(`${gateway!.url}/mcp`, {}, name, args)
const runApp = async (more: Record<string, unknown> = {}): Promise<{ id: string; o: StartOptions }> => {
  await operator("app_run", { appId: APP, prompt: "Work.", ...more })
  await vi.waitFor(() => expect(starts.length).toBe(1))
  const id = starts[0]!.env!.AGENTPROTO_SESSION_ID!
  return { id, o: starts[0]! }
}
const shell = (command: string, result: string): Array<Record<string, unknown>> => [
  { kind: "tool-call", toolCallId: command, toolName: "Bash", arguments: { command } },
  { kind: "tool-result", toolCallId: command, result, isError: false },
]
/** The calls about the pull request or its repository; the daemon also asks `gh` for its own rate limit. */
const ghCalls = async (): Promise<string[]> => (await readFile(ghLog, "utf8")).split("\n").filter(l => l !== "" && !l.startsWith("api rate_limit"))
/** For the calls that must not come, and to let the first turn end. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 1500))

/** Waits for a call that must come. */
const ghCalled = (start: string): Promise<void> => vi.waitFor(async () => expect((await ghCalls()).some(c => c.startsWith(start)), start).toBe(true), { timeout: 15_000 })

describe.each([[true], [false]])("a session of an app, with apps.door %s", door => {
  beforeEach(() => open(door), 60_000)

  it("a pull request a command of the session opens", async () => {
    const { o } = await runApp()
    await settle()
    await writeFile(ghLog, "")
    const m = o.mcpServers!.find(s => s.name === "agentproto")!
    await call(m.ref!, m.headers as Record<string, string>, "command_execute", { command: "gh", args: ["pr", "create"] })
    if (!door) return ghCalled("pr edit")
    await settle()
    expect(await ghCalls()).toEqual(["pr create"])
  })

  it("a pull request the agent opens in its own shell", async () => {
    turn = [...shell("gh pr create --fill", PR), { kind: "usage_update", cost: { amount: 0.1, currency: "USD" } }]
    const { id } = await runApp()
    if (!door) return ghCalled("pr edit")
    await settle()
    expect([await ghCalls(), resolved, gateway!.sessions.get(id)?.openedPrs ?? []]).toEqual([[], [], []])
  })

  it("a workflow the agent starts in its own shell", async () => {
    turn = shell("gh workflow run build.yml", "")
    await runApp()
    if (!door) return ghCalled("repo view")
    await settle()
    expect(await ghCalls()).toEqual([])
  })

  it("a checkpoint of the session: no git status, with the setting on or off; one for a session of no app", async () => {
    const statusOf = async (sessionId: string): Promise<string[]> => {
      await writeFile(gitLog, "")
      await operator("session_checkpoint", { sessionId, askSource: false })
      return (await readFile(gitLog, "utf8")).split("\n").filter(l => l.startsWith("status"))
    }
    const { id } = await runApp()
    await operator("agent_start", { adapter: "mock", prompt: "x", cwd: workspace })
    await vi.waitFor(() => expect(starts.length).toBe(2))
    await settle()
    expect(await statusOf(id)).toEqual([])
    expect(await statusOf(starts[1]!.env!.AGENTPROTO_SESSION_ID!)).toEqual(["status --porcelain"])
  })
})

it("a session of no app is served as before with apps.door on", async () => {
  await open(true)
  turn = shell("gh workflow run build.yml", "")
  await operator("agent_start", { adapter: "mock", prompt: "x", cwd: workspace })
  await ghCalled("repo view")
  await vi.waitFor(() => expect(resolved).toEqual([workspace]), { timeout: 15_000 })
}, 60_000)
