/**
 * The bridge's stdio handshake must never wait on the daemon.
 *
 * A stdio MCP host (Claude Code, Codex, Cursor) gives up on an MCP server
 * that does not answer `initialize` within ~30 s. On a loaded host the
 * daemon's own `initialize` cost 65.8 s, so the old bridge, which awaited
 * the upstream `initialize` and `tools/list` BEFORE connecting
 * `StdioServerTransport`, lost the race and the host showed "cannot reach
 * <server>". It also exited 1 when the daemon was down at startup and never
 * reconnected after a daemon restart.
 *
 * Proof here, against fake daemons:
 *   1. one that withholds its `initialize` answer for 40 s, the stdio
 *      `initialize` still answers in under 1 s, and `tools/list` resolves
 *      once the daemon is finally ready;
 *   2. a port with nothing on it, the bridge stays up and answers tool
 *      requests with a clear MCP error instead of dying;
 *   3. a daemon that is stopped and restarted on the same port, the bridge
 *      reconnects on its own, with no client restart.
 *
 * It also checks that the Claude Code session attestation header still rides
 * on the daemon requests made from the background connection.
 *
 * The bridge child is spawned by hand and waited on through its first
 * stderr line (the claude session header line, written before the daemon is
 * touched), so the clock starts AFTER Node has loaded the ~6 MB bundle and
 * times only the MCP handshake. Spawns the BUILT CLI
 * (`packages/cli/dist/cli.mjs`), so it needs a prior `pnpm build`.
 */

import { afterAll, describe, it, expect } from "vitest"
import { spawn, type ChildProcess } from "node:child_process"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { AddressInfo } from "node:net"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { JSONRPCMessage, MessageExtraInfo } from "@modelcontextprotocol/sdk/types.js"

const REPO_ROOT = (() => {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dir
})()

const CLI_ENTRY = join(REPO_ROOT, "packages/cli/dist/cli.mjs")

/** The 65.8 s the live bridge measured, rounded to a number a test can sit
 *  through while still being far past any host's 30 s connect timeout. */
const UPSTREAM_INIT_DELAY_MS = 40_000

/** The first line the bridge writes to stderr, before it touches the daemon
 *  (old and new bridge alike), so the clock below starts at the same point
 *  for both and times only what comes after. */
const READY_LINE = /claude session header:/

/** State dir of the spawned bridges: their tools cache must not reach the real one. */
const STATE_DIR = mkdtempSync(join(tmpdir(), "bridge-handshake-"))
afterAll(() => rmSync(STATE_DIR, { recursive: true, force: true }))

const PROBE_TOOL = { name: "probe", text: "probe-result" }
const SESSION_ID = "6ea7d115-0000-4000-8000-000000000000"

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Newline-delimited JSON over an ALREADY-RUNNING child's stdio, the MCP
 *  stdio wire format, without the spawn cost inside the measurement. */
class ChildStdioTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void
  private buffer = ""

  constructor(private readonly child: ChildProcess) {
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk
      let idx = this.buffer.indexOf("\n")
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim()
        this.buffer = this.buffer.slice(idx + 1)
        if (line.length > 0) {
          try {
            this.onmessage?.(JSON.parse(line) as JSONRPCMessage)
          } catch (err) {
            this.onerror?.(err instanceof Error ? err : new Error(String(err)))
          }
        }
        idx = this.buffer.indexOf("\n")
      }
    })
    child.on("exit", () => this.onclose?.())
    child.on("error", err => this.onerror?.(err))
  }

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  async close(): Promise<void> {
    this.child.kill("SIGTERM")
    this.onclose?.()
  }
}

interface SpawnedBridge {
  client: Client
  transport: ChildStdioTransport
  /** Resolves once the bridge process has loaded and started (spawn excluded). */
  ready: Promise<void>
  stderr: string[]
  exitCode: () => number | null
  close: () => Promise<void>
}

function spawnBridge(url: string, extraEnv: Record<string, string> = {}): SpawnedBridge {
  const stderr: string[] = []
  const child = spawn(process.execPath, [CLI_ENTRY, "mcp-bridge"], {
    env: {
      ...process.env,
      AGENTPROTO_MCP_URL: url,
      HOME: process.env.HOME ?? tmpdir(),
      AGENTPROTO_HOME: STATE_DIR,
      CLAUDE_CODE_SESSION_ID: "",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  child.stderr?.setEncoding("utf8")
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("bridge never signalled readiness")),
      30_000,
    )
    child.stderr?.on("data", (chunk: string) => {
      stderr.push(chunk)
      if (READY_LINE.test(chunk)) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.on("exit", code => {
      clearTimeout(timer)
      reject(new Error(`bridge exited with ${code} before signalling readiness`))
    })
  })
  return {
    client: new Client({ name: "bridge-handshake-test", version: "0.0.1" }),
    transport: new ChildStdioTransport(child),
    ready,
    stderr,
    exitCode: () => child.exitCode,
    close: async () => {
      await new Promise<void>(resolve => {
        child.once("exit", () => resolve())
        child.kill("SIGTERM")
        setTimeout(resolve, 2_000).unref()
      })
    },
  }
}

function makeUpstream(): McpServer {
  const server = new McpServer(
    { name: "fake-daemon", version: "0.0.1" },
    { capabilities: {} },
  )
  server.tool(
    PROBE_TOOL.name,
    "probe tool",
    {},
    async () => ({ content: [{ type: "text", text: PROBE_TOOL.text }] }),
  )
  return server
}

/** Drive one MCP request over a fresh server+transport pair, the SDK's
 *  stateless pattern, the same one the daemon's own `/mcp` uses. */
async function serveOne(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const server = makeUpstream()
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on("close", () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res)
}

interface FakeDaemon {
  port: number
  /** Every request path the bridge made, in order. */
  paths: string[]
  /** The Claude session attestation header of every request, in order. */
  sessionHeaders: Array<string | undefined>
  stop: () => Promise<void>
}

/**
 * A daemon that withholds its FIRST request's answer (the bridge's
 * `initialize` POST) for `delayFirstRequestMs`. Everything after that is
 * instant, so `0` gives an instant daemon.
 */
async function startFakeDaemon(
  port: number,
  delayFirstRequestMs: number,
): Promise<FakeDaemon> {
  const paths: string[] = []
  const sessionHeaders: Array<string | undefined> = []
  let requests = 0
  const http = createServer((req, res) => {
    paths.push(req.url ?? "")
    const header = req.headers["x-agentproto-claude-session"]
    sessionHeaders.push(Array.isArray(header) ? header[0] : header)
    const first = requests === 0
    requests += 1
    void (async () => {
      if (first) await sleep(delayFirstRequestMs)
      await serveOne(req, res)
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await listen(http, port)
  return {
    port,
    paths,
    sessionHeaders,
    stop: () =>
      new Promise<void>(resolve => {
        http.closeAllConnections?.()
        http.close(() => resolve())
      }),
  }
}

/** Listen on `port`, retrying briefly so a just-stopped daemon's port can be
 *  handed straight to its replacement. */
async function listen(http: ReturnType<typeof createServer>, port: number): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const ok = await new Promise<boolean>(resolve => {
      const onError = (): void => resolve(false)
      http.once("error", onError)
      http.listen(port, "127.0.0.1", () => {
        http.removeListener("error", onError)
        resolve(true)
      })
    })
    if (ok) return
    await sleep(100)
  }
  throw new Error(`could not listen on ${port}`)
}

/** A free port with nothing listening on it, the daemon-down case. */
async function deadPort(): Promise<number> {
  const http = createServer()
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve))
  const port = (http.address() as AddressInfo).port
  await new Promise<void>(resolve => http.close(() => resolve()))
  return port
}

async function callProbe(client: Client): Promise<string> {
  const result = await client.callTool({ name: PROBE_TOOL.name, arguments: {} })
  return JSON.stringify(result)
}

describe("agentproto mcp-bridge, stdio handshake never blocks on the daemon", () => {
  it("answers initialize while the daemon is still initializing, then lists its tools", async () => {
    const port = await deadPort()
    const daemon = await startFakeDaemon(port, UPSTREAM_INIT_DELAY_MS)
    const bridge = spawnBridge(`http://127.0.0.1:${daemon.port}/mcp`, {
      CLAUDE_CODE_SESSION_ID: SESSION_ID,
    })
    try {
      // The child is spawned and its stdio side is up; only NOW does the
      // clock start, so this times the MCP handshake and nothing else.
      await bridge.ready
      const startedAt = Date.now()
      await bridge.client.connect(bridge.transport)
      const handshakeMs = Date.now() - startedAt
      // Far below the host's ~30 s connect timeout, and below the 40 s the
      // daemon takes to answer our `initialize`, which is the whole point.
      expect(handshakeMs).toBeLessThan(1_000)

      // Resolves only once the daemon finally answers (~40 s in).
      const { tools } = await bridge.client.listTools()
      expect(tools.map(t => t.name)).toContain(PROBE_TOOL.name)

      // The background connection still attests the Claude Code session.
      expect(daemon.sessionHeaders).toContain(SESSION_ID)

      expect(await callProbe(bridge.client)).toContain(PROBE_TOOL.text)
    } finally {
      await bridge.close()
      await daemon.stop()
    }
  }, 120_000)

  it("stays up (and errors clearly) when the daemon is down at startup", async () => {
    const port = await deadPort()
    const bridge = spawnBridge(`http://127.0.0.1:${port}/mcp`, {
      AGENTPROTO_MCP_READY_TIMEOUT_MS: "1500",
    })
    try {
      await bridge.ready
      const startedAt = Date.now()
      await bridge.client.connect(bridge.transport)
      expect(Date.now() - startedAt).toBeLessThan(1_000)

      await expect(bridge.client.listTools()).rejects.toThrow(/not connected yet/)

      // The old bridge exited 1 here; this one is still running.
      expect(bridge.exitCode()).toBe(null)

      // A second call gets the same MCP error rather than a dead transport.
      await expect(bridge.client.listTools()).rejects.toThrow(/agentproto serve/)
      expect(bridge.exitCode()).toBe(null)
    } finally {
      await bridge.close()
    }
  }, 30_000)

  it("lists the last known tools at once when a later bridge finds the daemon down", async () => {
    const port = await deadPort()
    const url = `http://127.0.0.1:${port}/mcp`
    const daemon = await startFakeDaemon(port, 0)
    const first = spawnBridge(url)
    try {
      await first.ready
      await first.client.connect(first.transport)
      expect((await first.client.listTools()).tools.map(t => t.name)).toContain(PROBE_TOOL.name)
      await sleep(200)
    } finally {
      await first.close()
      await daemon.stop()
    }

    const second = spawnBridge(url)
    try {
      await second.ready
      await second.client.connect(second.transport)
      const startedAt = Date.now()
      expect((await second.client.listTools()).tools.map(t => t.name)).toContain(PROBE_TOOL.name)
      // The host's own limit is 60 s; the bridge waits 3 s for the daemon.
      expect(Date.now() - startedAt).toBeLessThan(8_000)
      expect(second.client.getServerCapabilities()?.tools?.listChanged).toBe(true)
    } finally {
      await second.close()
    }
  }, 30_000)

  it("reconnects on its own after a daemon restart, no client restart", async () => {
    const port = await deadPort()
    const first = await startFakeDaemon(port, 0)
    const bridge = spawnBridge(`http://127.0.0.1:${first.port}/mcp`, {
      AGENTPROTO_MCP_READY_TIMEOUT_MS: "2000",
    })
    try {
      await bridge.ready
      await bridge.client.connect(bridge.transport)
      expect(await callProbe(bridge.client)).toContain(PROBE_TOOL.text)

      await first.stop()

      // Down: the call fails with a clear error rather than hanging forever.
      await expect(callProbe(bridge.client)).rejects.toThrow(
        /not connected yet|Connection closed|fetch failed/i,
      )
      expect(bridge.exitCode()).toBe(null)

      // Same port, as a restarted daemon would be.
      const second = await startFakeDaemon(port, 0)
      try {
        const deadline = Date.now() + 30_000
        let recovered = false
        while (Date.now() < deadline) {
          try {
            expect(await callProbe(bridge.client)).toContain(PROBE_TOOL.text)
            recovered = true
            break
          } catch {
            await sleep(500)
          }
        }
        expect(recovered).toBe(true)
      } finally {
        await second.stop()
      }
    } finally {
      await bridge.close()
    }
  }, 60_000)
})
