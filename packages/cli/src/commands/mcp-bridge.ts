/**
 * `agentproto mcp-bridge` — stdio MCP server that proxies to the
 * daemon's HTTP `/mcp` orchestration endpoint.
 *
 * Stdio-only MCP clients (Codex, Cursor, Claude Desktop, Hermes) can
 * use agentproto's orchestration tools uniformly through this bridge
 * — no third-party bridge needed.
 *
 * Usage:
 *   agentproto mcp-bridge [--surface approval-cards]
 *   agentproto mcp-bridge --import <alias|importId>
 *   agentproto mcp-bridge --ensure-daemon
 *
 * `--ensure-daemon`: the bridge still answers `initialize` before the daemon
 * is up; in addition, when `GET /health` fails it launches `agentproto daemon
 * start` once (detached, machine-wide lock, never a second daemon on a port
 * held by a healthy one) while the usual background retries go on. Not used
 * by `probeMcpBridge`.
 *
 * `--surface <name>` sets `?surface=<name>` on the daemon URL (the default
 * one or AGENTPROTO_MCP_URL; any other query parameter in it is kept). Only
 * `approval-cards` is accepted: the human-facing Approve / Refuse cards for
 * Claude Desktop, see `install-mcp --approvals`.
 *
 * `--import <alias|importId>` dials `/mcp/imported/<alias|importId>` instead of
 * `/mcp`: the stdio client gets ONE imported server (for example `bureau`)
 * with its own native tool names, not the daemon's orchestration tools. The
 * daemon accepts the alias or the import id. Same auth and caller identity as
 * `/mcp`. Not combinable with `--surface`.
 *
 * Configuration:
 *   AGENTPROTO_MCP_URL  - explicit URL (e.g. http://127.0.0.1:18790/mcp);
 *                         its query string is passed to the daemon as is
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
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListResourceTemplatesRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { loadConfig } from "@agentproto/runtime/config"
import {
  claudeSessionHeaders,
  describeClaudeSessionAttestation,
  exitOnStdinClose,
  parseBridgeArgs,
  urlForLog,
  watchParentExit,
  withImport,
  withSurface,
} from "./mcp-bridge.logic.js"
import { forwardBridgeTool } from "./mcp-bridge-call.js"
import { DaemonUpstream, readyTimeoutMs } from "./mcp-bridge-upstream.js"
import { CachedToolsList, createToolsCacheStore, isToolsListCacheable } from "./mcp-bridge-tools-cache.js"
import { daemonBaseOf, ensureDaemon } from "./ensure-daemon.js"

/**
 * Parse the flags, resolve the daemon URL and log the startup lines shared by
 * `runMcpBridge` and `probeMcpBridge`. Returns the exit code on a usage error.
 */
async function prepareBridge(args: readonly string[]): Promise<DaemonUpstream | number> {
  const parsed = parseBridgeArgs(args)
  if ("error" in parsed) {
    process.stderr.write(`agentproto mcp-bridge: ${parsed.error}\n`)
    return 2
  }
  const baseUrl = process.env.AGENTPROTO_MCP_URL ?? (await resolveDefaultUrl())
  const url = parsed.importRef
    ? withImport(baseUrl, parsed.importRef)
    : parsed.surface
      ? withSurface(baseUrl, parsed.surface)
      : baseUrl

  if (!process.env.AGENTPROTO_MCP_URL) {
    process.stderr.write(
      `agentproto mcp-bridge: AGENTPROTO_MCP_URL not set, using ${urlForLog(url)}\n`
    )
  }

  // Under Claude Code the bridge inherits CLAUDE_CODE_SESSION_ID: attest it
  // on every request so the daemon can attribute the call to the real
  // `cc:<id>` row. A header, not the URL, so the mount URL stays stable.
  const sessionHeaders = claudeSessionHeaders(process.env)
  process.stderr.write(`${describeClaudeSessionAttestation(process.env, url)}\n`)

  return new DaemonUpstream(
    url,
    urlForLog(url),
    sessionHeaders,
    readyTimeoutMs(process.env),
    line => process.stderr.write(`${line}\n`),
    args.includes("--ensure-daemon") ? () => ensureForBridge(url) : undefined,
  )
}

/**
 * One connect attempt with exactly the URL, headers and startup lines the
 * bridge would use, then exit: 0 when the daemon answered `initialize` and
 * `tools/list`, 1 when it did not, 2 on a usage error. No stdio server.
 */
export async function probeMcpBridge(args: readonly string[]): Promise<number> {
  const upstream = await prepareBridge(args)
  if (typeof upstream === "number") return upstream
  return (await upstream.probeOnce()) ? 0 : 1
}

export async function runMcpBridge(args: readonly string[]): Promise<number> {
  // The daemon connection is made in the background, with retry and backoff
  // (mcp-bridge-upstream.ts): the stdio handshake below never waits on it, the
  // bridge stays up while the daemon is down, and a daemon restart is
  // recovered without restarting the host. Requests that need the daemon wait
  // for it, up to AGENTPROTO_MCP_READY_TIMEOUT_MS (default 120 s).
  const upstream = await prepareBridge(args)
  if (typeof upstream === "number") return upstream
  const url = upstream.url

  // Resources must be forwarded too: MCP Apps hosts (Claude Desktop/Cowork)
  // resolve a tool's `_meta.ui.resourceUri` via `resources/read`. A bridge
  // that only forwards tools answers -32601 there and the host renders
  // "cannot reach <server>" even though every tool call succeeds.
  const server = new Server(
    { name: "agentproto-mcp-bridge", version: "0.1.0" },
    { capabilities: { tools: { listChanged: true }, resources: {} } }
  )

  // Pass-through: forward the daemon's tool list with original JSON schemas
  // intact so stdio clients see the real parameter names and types. When the
  // daemon is slow or down, the last list it gave is served instead and
  // refreshed behind (mcp-bridge-tools-cache.ts).
  const toolsList = new CachedToolsList({
    fetchLive: () => upstream.withClient(c => c.listTools()),
    ...(isToolsListCacheable(url, upstream.headers) ? { store: createToolsCacheStore(url) } : {}),
    onChanged: () => void server.sendToolListChanged().catch(() => {}),
    log: line => process.stderr.write(`${line}\n`),
  })
  upstream.onTools = list => toolsList.observe(list)
  server.setRequestHandler(ListToolsRequestSchema, () => toolsList.list())

  // Pass-through: forward call-tool requests verbatim to the daemon.
  // Auto-stamp origin: the host announced itself in initialize
  // (clientInfo.name); ride it onto any spawn we forward so a bridge-routed
  // host gets a source node in the tree (#575). Never overrides an explicit
  // origin; only session-creating tools (mcp-bridge.logic.ts).
  server.setRequestHandler(CallToolRequestSchema, (req) =>
    upstream.withClient(c => forwardBridgeTool(c, url, req.params, server.getClientVersion()?.name))
  )

  // Pass-through: resources (ui:// panels for MCP Apps hosts).
  server.setRequestHandler(ListResourcesRequestSchema, () =>
    upstream.withClient(c => c.listResources())
  )
  server.setRequestHandler(ReadResourceRequestSchema, (req) =>
    upstream.withClient(c => c.readResource(req.params))
  )
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () =>
    upstream.withClient(c => c.listResourceTemplates())
  )

  const stdioTransport = new StdioServerTransport()

  // A stdio MCP server lives exactly as long as its stdio peer. The host
  // holds our stdin open; when it exits (cleanly or killed) that pipe closes
  // and stdin hits EOF. Exit on it — otherwise the parked promise below and
  // the keep-alive HTTP client transport outlive the parent, leaving one
  // orphaned bridge per session (ppid 1, ~35 MB each) until the host swaps.
  const shutdown = (code: number): void => {
    void upstream.close().catch(() => {})
    // A tool list still being written is what the next bridge starts from.
    void toolsList.flush().finally(() => process.exit(code))
  }
  exitOnStdinClose(process.stdin, shutdown)
  // Also covers a transport-level close (e.g. an stdin read error) and a
  // parent that dies without closing an inherited stdin (POSIX reparenting).
  stdioTransport.onclose = () => shutdown(0)
  watchParentExit(shutdown)

  await server.connect(stdioTransport)
  process.stderr.write(
    `agentproto mcp-bridge: stdio bridge up, connecting to ${urlForLog(url)} in the background\n`
  )
  upstream.start()

  // Park forever — the lifecycle hooks above stop the process when the stdio
  // peer disappears, so this promise is no longer what decides the lifetime.
  await new Promise<never>(() => {})
  // Unreachable — satisfies TS strict return check (Promise<never> never resolves).
  return 0
}

async function ensureForBridge(url: string): Promise<void> {
  const res = await ensureDaemon(daemonBaseOf(url))
  if (res.ok && res.launched) process.stderr.write("agentproto mcp-bridge: daemon was down, started it\n")
  else if (!res.ok) process.stderr.write(`agentproto mcp-bridge: ${res.message}\n`)
}

async function resolveDefaultUrl(): Promise<string> {
  const cfg = await loadConfig()
  const port = cfg.daemon?.port ?? 18790
  return `http://127.0.0.1:${port}/mcp`
}
