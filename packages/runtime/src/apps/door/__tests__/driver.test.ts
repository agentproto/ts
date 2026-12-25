/** The start of an app's session with `apps.door` on, through the real driver: what the daemon's own environment changes, and what a refusal leaves open. */

import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import type { AgentAdapterResolver } from "../../../http/http-adapter-types.js"
import { SESSION_ID_ENV } from "../../../sessions/env.js"
import { stageSpawningCaller } from "../../../spawn/caller-context.js"
import { boundaryMeta, type AppBoundary } from "../../boundary.js"
import type { StartOptions } from "../launch.js"

const spawns: Array<Record<string, string>> = []

/** Enough of an ACP server for the handshake. */
function fakeAcpChild(): ChildProcess {
  const stdin = new PassThrough(), stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), killed: false, kill: (): boolean => { child.emit("exit", 0, null); child.emit("close", 0, null); return true } })
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").filter(l => l.trim())) {
      const { id, method } = JSON.parse(line) as { id?: number; method?: string }
      const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } : { sessionId: "s1", configOptions: [] }
      if (id !== undefined && method) stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
    }
  })
  queueMicrotask(() => child.emit("spawn"))
  return child as unknown as ChildProcess
}

vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>()
  return {
    ...actual,
    spawn: vi.fn((bin: string, args: string[], opts: { env?: Record<string, string> }) => {
      if (opts?.env?.[SESSION_ID_ENV] === undefined) return actual.spawn(bin, args, opts as never)
      spawns.push(opts.env)
      return fakeAcpChild()
    }),
  }
})
// What the sandbox closes is tested in `app-door-gateway.test.ts`; this one lets the test run on every machine.
vi.mock("@agentproto/command-sandbox", async original => ({
  ...(await original<typeof import("@agentproto/command-sandbox")>()),
  resolveCommandSandbox: () => ({ id: "test", closesThisMachine: true, wrap: (argv: string[]) => argv }),
}))

const { createAgentCliRuntime } = await import("@agentproto/harness")
const { claudeCode } = await import("../../../../../../adapters/claude-code/src/index.js")
const { createAppDoors } = await import("../doors.js")

const DAEMON = "http://127.0.0.1:18790/mcp"
let root: string
let unstage: () => void
let doors: ReturnType<typeof createAppDoors>
/** What the driver was handed, and what its access answered at that time. */
let handed: Array<{ opts: StartOptions; answered: number | "closed" }>

const answer = (o: StartOptions): Promise<number | "closed"> => {
  const m = o.mcpServers![0]!
  return fetch(m.ref!, { method: "POST", headers: { ...(m.headers as Record<string, string>), "content-type": "application/json" }, body: "[]" }).then(r => r.status, () => "closed" as const)
}

beforeEach(() => {
  spawns.length = 0
  handed = []
  root = realpathSync(mkdtempSync(join(tmpdir(), "door-driver-")))
  unstage = stageSpawningCaller("sess_door", { meta: boundaryMeta({ appId: "@acme/app", root, readOnly: [root], writable: [root], hidden: [], enforce: "best-effort" } as AppBoundary) })
  doors = createAppDoors({ log: () => {}, watchMs: 20 })
  doors.configure(true, DAEMON)
  doors.attach({ factory: vi.fn() as never, serve: vi.fn() })
  vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key")
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://localhost:4000")
})
afterEach(async () => {
  vi.unstubAllEnvs()
  unstage()
  await doors.detach()
  rmSync(root, { recursive: true, force: true })
})

async function start(over: Partial<StartOptions> = {}): Promise<{ close(): Promise<void> }> {
  // Not `npx`: the driver would look for the installed package.
  const runtime = createAgentCliRuntime({ ...claudeCode, bin: "stand-in", bin_args: [] })
  const { resolveAgentAdapter } = doors.options<{ resolveAgentAdapter?: AgentAdapterResolver }>({
    resolveAgentAdapter: (async () => ({
      supportsFsZones: true, closesLocalPorts: true,
      startSession: async (opts: StartOptions) => {
        handed.push({ opts, answered: await answer(opts) })
        return runtime.start(opts as never)
      },
    })) as never,
  })
  const adapter = await resolveAgentAdapter!("claude-code")
  return adapter!.startSession({
    cwd: root, env: { [SESSION_ID_ENV]: "sess_door" }, mcpServers: [{ name: "agentproto", transport: "http", ref: DAEMON }],
    fsZones: { readOnly: [root], writable: [root] }, ...over,
  } as StartOptions)
}

it("closes the port of its access again when the driver refuses the address of the session's provider", async () => {
  await expect(start()).rejects.toThrow(/not started.*ANTHROPIC_BASE_URL/)
  expect(spawns).toEqual([])
  expect(handed).toHaveLength(1)
  expect(handed[0]!.answered).toBe(400) // open, and the secret is the right one
  expect(await answer(handed[0]!.opts)).toBe("closed")
})

it("starts with an account chosen for it: the daemon's key and its address are not given", async () => {
  const auth = { mode: "api-key", credential: "chosen", setEnv: "ANTHROPIC_API_KEY", unsetEnv: [], provider: "anthropic", enforce: "always", explicit: true }
  const session = await start({ auth } as never)
  expect(spawns).toHaveLength(1)
  expect(spawns[0]!.ANTHROPIC_API_KEY).toBe("chosen")
  expect(spawns[0]!.ANTHROPIC_BASE_URL).toBeUndefined()
  await session.close()
})
