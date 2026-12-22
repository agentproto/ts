/**
 * `GET /health` carries a stable `instanceId` persisted per state directory so
 * a client can tell one daemon instance from another on the same origin.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createRequire } from "node:module"
import { spawn, type ChildProcess } from "node:child_process"
import { fileURLToPath } from "node:url"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { startHttpServer, type RuntimeHttpServerHandle, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { loadInstanceId } from "../http/instance-id.js"
import { createProbeResponder } from "../ingress-guard.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { createRuntimeEvents } from "../events.js"

const noopConversations = (): ConversationStore => ({
  async open() {},
  async appendTurn() {},
  async read() {
    return { meta: {} as never, turns: [] }
  },
  async list() {
    return []
  },
  pathFor: (id: string) => id,
})
const noopHeartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })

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

const homes: string[] = []
const servers: RuntimeHttpServerHandle[] = []
let prevHome: string | undefined

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agentproto-health-instance-"))
  homes.push(dir)
  return dir
}

async function start(home: string, probeKey?: string): Promise<RuntimeHttpServerHandle> {
  prevHome ??= process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  const http = await startHttpServer({
    port: await freePort(),
    auth: { mode: "none" },
    mcpServerFactory: async () => {
      const { createMcpServer } = await import("@agentproto/mcp-server")
      return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
    },
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    ...(probeKey
      ? { ingressProbe: createProbeResponder({ identity: { instanceId: "ing_probe", probeKey } }) }
      : {}),
    meta: { workspace: home, registered: [] },
  } as RuntimeHttpServerOptions)
  servers.push(http)
  return http
}

async function health(http: RuntimeHttpServerHandle): Promise<{ body: Record<string, unknown>; text: string }> {
  const res = await fetch(`${http.url}/health`)
  expect(res.status).toBe(200)
  const text = await res.text()
  return { body: JSON.parse(text) as Record<string, unknown>, text }
}

/** Spawn a vite-node worker that calls the real `loadInstanceId` after a barrier. */
function spawnInstanceWorker(script: string, path: string): {
  child: ChildProcess
  ready: Promise<void>
  result: Promise<string>
} {
  const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/vite-node.mjs"), script], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    env: { ...process.env, TEST_PATH: path },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  let isReady = false
  let resolveReady!: () => void
  let rejectReady!: (err: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const result = new Promise<string>((resolve, reject) => {
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
      if (!isReady && stdout.includes("READY\n")) {
        isReady = true
        resolveReady()
      }
      const match = /RESULT:(inst_[a-f0-9]+)/.exec(stdout)
      if (match) resolve(match[1]!)
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.once("error", reject)
    child.once("exit", (code) => {
      if (!isReady) rejectReady(new Error(`worker exited before ready (${code}): ${stderr}`))
      if (!stdout.includes("RESULT:")) reject(new Error(`worker exited ${code}: ${stderr}`))
    })
  })
  return { child, ready, result }
}

afterEach(async () => {
  for (const http of servers.splice(0)) await http.stop()
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  prevHome = undefined
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe("GET /health instanceId", () => {
  it("reports a string instanceId and never exposes the ingress probeKey", async () => {
    const home = await stateDir()
    const probeKey = "probe-secret-must-never-leak"
    const http = await start(home, probeKey)
    const { body, text } = await health(http)
    expect(typeof body.instanceId).toBe("string")
    expect((body.instanceId as string).length).toBeGreaterThan(0)
    expect(text).not.toContain(probeKey)
  })

  it("is stable across handlers on the same state dir and differs on another", async () => {
    const home = await stateDir()
    const homeB = await stateDir()
    const first = await start(home)
    const firstId = (await health(first)).body.instanceId
    const second = await start(home)
    const secondId = (await health(second)).body.instanceId
    const other = await start(homeB)
    const otherId = (await health(other)).body.instanceId
    expect(secondId).toBe(firstId)
    expect(otherId).not.toBe(firstId)
  })

  it("converges on one id when processes race first creation", async () => {
    const home = await stateDir()
    const path = join(home, "instance-id")
    const modulePath = fileURLToPath(new URL("../http/instance-id.ts", import.meta.url))
    const script = join(home, "worker.ts")
    await writeFile(
      script,
      `import { loadInstanceId } from ${JSON.stringify(modulePath)}
process.stdout.write("READY\\n")
process.stdin.setEncoding("utf8")
process.stdin.once("data", () => {
  const id = loadInstanceId(process.env.TEST_PATH!)
  process.stdout.write(\`RESULT:\${id}\\n\`, () => process.exit(0))
})
`,
    )
    const workers = Array.from({ length: 3 }, () => spawnInstanceWorker(script, path))
    try {
      await Promise.all(workers.map(w => w.ready))
      for (const worker of workers) worker.child.stdin!.write("go\n")
      const ids = await Promise.all(workers.map(w => w.result))
      expect(new Set(ids).size).toBe(1)
    } finally {
      for (const worker of workers) worker.child.kill()
    }
  }, 30_000)

  it("falls back to an ephemeral id when the state path cannot be written", async () => {
    const home = await stateDir()
    const blocker = join(home, "not-a-dir")
    await writeFile(blocker, "x")
    const id = loadInstanceId(join(blocker, "instance-id"))
    expect(typeof id).toBe("string")
    expect(id.length).toBeGreaterThan(0)
  })
})
