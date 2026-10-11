/**
 * `agentproto mcp-bridge` — stdio MCP server that proxies to the
 * daemon's HTTP `/mcp` orchestration endpoint.
 *
 * Stdio-only MCP clients (Codex, Cursor, Claude Desktop, Hermes) can
 * use agentproto's orchestration tools uniformly through this bridge
 * — no third-party bridge needed.
 *
 * Usage:
 *   agentproto mcp-bridge
 *
 * Configuration:
 *   AGENTPROTO_MCP_URL   , explicit URL (e.g. http://127.0.0.1:18790/mcp)
 *   AGENTPROTO_MCP_HOST  , `?host=` label for this client (default claude-code)
 *   CLAUDE_CODE_SESSION_ID, the caller's own session id; the bridge rides it
 *                          onto the upstream URL as `?callerSessionId=`
 *                          (Claude Code does NOT expand it inside an HTTP
 *                          MCP `url`, so an HTTP entry cannot carry it)
 *   ~/.agentproto/config.json → daemon.port (default 18790)
 *
 * Register in a stdio MCP client:
 *   {
 *     "agentproto": {
 *       "command": "agentproto",
 *       "args": ["mcp-bridge"],
 *       "env": { "AGENTPROTO_MCP_URL": "http://127.0.0.1:18790/mcp" }
 *     }
 *   }
 *
 * Port gotcha: if daemon.port is not 18790, set AGENTPROTO_MCP_URL
 * to match, else the bridge connects to the wrong port silently.
 *
 * **The stdio handshake never waits on the daemon.** The host's MCP connect
 * timeout is ~30 s; a loaded daemon spends longer than that on its own
 * `initialize`. So `StdioServerTransport` connects first, the upstream
 * connection + `tools/list` run in the background behind one shared `ready`
 * gate, and every tool request awaits that gate with a bounded timeout
 * (`READY_TIMEOUT_MS`). A daemon that is down at startup is retried forever
 * with backoff, so a daemon restart no longer needs a bridge restart.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ErrorCode,
  type Tool,
  type CallToolRequest,
  type ReadResourceRequest,
} from "@modelcontextprotocol/sdk/types.js"
import { loadConfig } from "@agentproto/runtime/config"
import {
  DEFAULT_MCP_HOST_LABEL,
  readCallerSessionId,
  resolveUpstreamUrl,
  stampOrigin,
  exitOnStdinClose,
  watchParentExit,
} from "./mcp-bridge.logic.js"

/** How long a tool request waits for the upstream before failing (the host's
 *  own connect timeout is ~30 s; a call issued once the handshake is done is
 *  a re-connection wait, so it gets a far longer leash). */
const READY_TIMEOUT_MS = 120_000
/** Reconnect backoff bounds, a daemon restart should recover unaided. */
const RECONNECT_BASE_MS = 500
const RECONNECT_MAX_MS = 10_000

type CallToolParams = CallToolRequest["params"]
type CallToolResult = Awaited<ReturnType<Client["callTool"]>>

const NOT_READY_ERROR = "the agentproto daemon is not connected yet"

function log(line: string): void {
  process.stderr.write(`${line}\n`)
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** How long a tool request waits for the upstream before failing (the host's
 *  own connect timeout is ~30 s; a call issued once the handshake is done is
 *  a re-connection wait, so it gets a far longer leash). Overridable for
 *  hosts with an even tighter request budget. */
function readyTimeoutMs(): number {
  const raw = process.env.AGENTPROTO_MCP_READY_TIMEOUT_MS
  if (!raw) return READY_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : READY_TIMEOUT_MS
}

/**
 * The daemon side of the bridge: one upstream `Client` at a time, connected
 * in the background, reconnecting forever with backoff.
 *
 * Lifecycle: `start()` kicks off a loop that (1) builds a fresh
 * Client + StreamableHTTPClientTransport, (2) awaits `initialize`, (3) pulls
 * the tool list into a cache, (4) parks until the transport closes, then
 * loops. A failure anywhere in (1)-(3) is a retry, never an exit: the daemon
 * being down at startup is a transient state, not a crash.
 */
class DaemonUpstream {
  private client: Client | undefined
  private cachedTools: Tool[] | undefined
  private parkResolver: (() => void) | undefined
  private readonly waiters = new Set<() => void>()

  constructor(
    private readonly url: string,
    private readonly readyMs: number = READY_TIMEOUT_MS,
    /** Called after a refresh triggered by an upstream
     *  `notifications/tools/list_changed`, the bridge relays it downstream. */
    private readonly onToolListChanged: () => void = () => {},
  ) {}

  /** Kick off the background connect/retry loop. */
  start(): void {
    void this.loop()
  }

  /** The upstream tool list, or undefined while the daemon is unreachable. */
  get tools(): Tool[] | undefined {
    return this.cachedTools
  }

  /**
   * Wait until an upstream connection is live. Resolves immediately when it
   * already is (the cheap, common case); waits, with the bounded budget -
   * while it is not, which is what a daemon restart costs a caller. Rejects
   * with an MCP error when the budget runs out first.
   */
  async ready(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!this.client) {
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new McpError(
          ErrorCode.InternalError,
          `${NOT_READY_ERROR} (waited ${timeoutMs}ms for ${this.url}). ` +
            `Is the daemon running? Start it: agentproto serve`,
        )
      }
      // Bounded by the remaining budget, and woken early by every state
      // change, so this can never outlive `deadline`.
      await this.waitForChange(left)
    }
  }

  /** Forward a `tools/call` to the daemon verbatim. */
  async call(params: CallToolParams): Promise<CallToolResult> {
    await this.ready(this.readyMs)
    const client = this.client
    if (!client) throw new McpError(ErrorCode.InternalError, NOT_READY_ERROR)
    return (await client.callTool(params)) as CallToolResult
  }

  async listResources(): Promise<Awaited<ReturnType<Client["listResources"]>>> {
    await this.ready(this.readyMs)
    const client = this.client
    if (!client) throw new McpError(ErrorCode.InternalError, NOT_READY_ERROR)
    return client.listResources()
  }

  async listResourceTemplates(): Promise<Awaited<ReturnType<Client["listResourceTemplates"]>>> {
    await this.ready(this.readyMs)
    const client = this.client
    if (!client) throw new McpError(ErrorCode.InternalError, NOT_READY_ERROR)
    return client.listResourceTemplates()
  }

  async readResource(
    params: ReadResourceRequest["params"],
  ): Promise<Awaited<ReturnType<Client["readResource"]>>> {
    await this.ready(this.readyMs)
    const client = this.client
    if (!client) throw new McpError(ErrorCode.InternalError, NOT_READY_ERROR)
    return client.readResource(params)
  }

  private async loop(): Promise<void> {
    let backoff = RECONNECT_BASE_MS
    for (;;) {
      try {
        const tools = await this.connectOnce()
        backoff = RECONNECT_BASE_MS
        log(
          `agentproto mcp-bridge: connected to ${this.url}, ` +
            `proxying ${tools.length} tool(s) over stdio`,
        )
        // Park until this connection dies, then loop and re-establish it.
        await this.park()
        log(`agentproto mcp-bridge: daemon connection to ${this.url} closed, reconnecting`)
      } catch (err) {
        log(
          `agentproto mcp-bridge: daemon at ${this.url} not ready, ${errText(err)}; ` +
            `retrying in ${backoff}ms (Is the daemon running? Start it: agentproto serve)`,
        )
      }
      this.teardown()
      await sleep(backoff)
      backoff = Math.min(backoff * 2, RECONNECT_MAX_MS)
    }
  }

  /** One connect attempt: `initialize` plus the first `tools/list`. */
  private async connectOnce(): Promise<Tool[]> {
    const client = new Client(
      { name: "agentproto-mcp-bridge", version: "0.1.0" },
      {
        capabilities: {},
        // The daemon does not advertise `tools.listChanged` today, so this is
        // dormant plumbing: if it ever does, the SDK re-lists for us and the
        // refreshed list lands in the cache every `tools/list` reads.
        listChanged: {
          tools: {
            onChanged: (error, tools) => {
              if (error || !tools) return
              this.cachedTools = tools as Tool[]
              this.onToolListChanged()
            },
          },
        },
      },
    )
    const transport = new StreamableHTTPClientTransport(new URL(this.url))
    transport.onclose = () => this.teardown()
    transport.onerror = err => {
      log(`agentproto mcp-bridge: upstream transport error, ${errText(err)}`)
      this.teardown()
    }
    await client.connect(transport)
    this.client = client
    const { tools } = await client.listTools()
    this.cachedTools = tools as Tool[]
    this.poke()
    return this.cachedTools
  }

  /** Resolved by `teardown()`, the promise the loop parks on. */
  private park(): Promise<void> {
    return new Promise<void>(resolve => {
      this.parkResolver = resolve
    })
  }

  private teardown(): void {
    const client = this.client
    const resolve = this.parkResolver
    this.client = undefined
    this.cachedTools = undefined
    this.parkResolver = undefined
    resolve?.()
    // Wake anything blocked in `ready()`: it must now wait for a reconnect.
    this.poke()
    void client?.close().catch(() => {})
  }

  private poke(): void {
    const waiters = [...this.waiters]
    this.waiters.clear()
    for (const w of waiters) w()
  }

  /** Resolve on a state change, or after `ms`, whichever comes first. Never
   *  waits longer than `ms` so the caller's deadline always holds. */
  private waitForChange(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        this.waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.waiters.add(done)
    })
  }
}

export async function runMcpBridge(_args: readonly string[]): Promise<number> {
  const explicit = process.env.AGENTPROTO_MCP_URL
  const url = resolveUpstreamUrl(
    explicit ?? (await resolveDefaultUrl()),
    process.env.CLAUDE_CODE_SESSION_ID,
    process.env.AGENTPROTO_MCP_HOST,
  )

  if (!explicit) {
    log(`agentproto mcp-bridge: AGENTPROTO_MCP_URL not set, using ${url}`)
  }
  const callerSessionId = readCallerSessionId(url)
  if (callerSessionId) {
    log(`agentproto mcp-bridge: claiming caller session ${callerSessionId} against ${url}`)
  }

  // The downstream side first: the host's handshake must be answerable before
  // the daemon is contacted at all.
  //
  // Resources must be forwarded too: MCP Apps hosts (Claude Desktop/Cowork)
  // resolve a tool's `_meta.ui.resourceUri` via `resources/read`. A bridge
  // that only forwards tools answers -32601 there and the host renders
  // "cannot reach <server>" even though every tool call succeeds.
  const server = new Server(
    { name: "agentproto-mcp-bridge", version: "0.1.0" },
    { capabilities: { tools: { listChanged: true }, resources: {} } },
  )

  // The daemon side runs in the background; nothing below blocks on it.
  const readyMs = readyTimeoutMs()
  const upstream = new DaemonUpstream(url, readyMs, () => {
    // An upstream `notifications/tools/list_changed` refreshed the cache -
    // tell the host so it re-lists instead of serving a stale list.
    // Dormant while the daemon advertises no `tools.listChanged`.
    void server.sendToolListChanged().catch(() => {})
  })
  upstream.start()

  // Pass-through: the daemon's tool list, cached after the first fetch so a
  // `tools/list` costs one local read instead of a daemon round trip.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await upstream.ready(readyMs)
    return { tools: upstream.tools ?? [] }
  })

  // Pass-through: forward call-tool requests verbatim to the daemon.
  // Auto-stamp origin: the host announced itself in initialize
  // (clientInfo.name); ride it onto any spawn we forward so a bridge-routed
  // host gets a source node in the tree (#575). Never overrides an explicit
  // origin; only session-creating tools (mcp-bridge.logic.ts).
  server.setRequestHandler(CallToolRequestSchema, req =>
    upstream.call(stampOrigin(req.params, server.getClientVersion()?.name)),
  )

  // Pass-through: resources (ui:// panels for MCP Apps hosts).
  server.setRequestHandler(ListResourcesRequestSchema, () => upstream.listResources())
  server.setRequestHandler(ReadResourceRequestSchema, req =>
    upstream.readResource(req.params),
  )
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () =>
    upstream.listResourceTemplates(),
  )

  // The handshake is answered by THIS connect, before the daemon is even
  // contacted, the host's connect timeout (~30 s) never sees the daemon.
  const stdioTransport = new StdioServerTransport()

  // A stdio MCP server lives exactly as long as its stdio peer: exit when
  // stdin hits EOF, on a transport-level close, or when the parent dies
  // without closing an inherited stdin (#2178). Otherwise the parked promise
  // below outlives the host and leaves one orphaned bridge per session.
  const shutdown = (code: number): never => {
    process.exit(code)
  }
  exitOnStdinClose(process.stdin, shutdown)
  stdioTransport.onclose = () => shutdown(0)
  watchParentExit(shutdown)

  await server.connect(stdioTransport)
  // A single, deterministic "the stdio side is live" line: the daemon side
  // logs its own state ("connected to …", "not ready, …") later, so a host
  // (or a test) can tell "still loading" from "connected" without guessing.
  log(`agentproto mcp-bridge: stdio bridge up, connecting to ${url} in the background`)

  // Park forever — the lifecycle hooks above stop the process when the stdio
  // peer disappears.
  await new Promise<never>(() => {})
  // Unreachable — satisfies TS strict return check (Promise<never> never resolves).
  return 0
}

async function resolveDefaultUrl(): Promise<string> {
  const cfg = await loadConfig()
  const port = cfg.daemon?.port ?? 18790
  return `http://127.0.0.1:${port}/mcp`
}
