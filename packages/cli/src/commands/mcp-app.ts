/**
 * `agentproto mcp-app <appId>` — stdio MCP server scoped to ONE installed
 * app's tools, for distributing an app (e.g. a book bundle) to buyers'
 * Codex/Cursor/Windsurf MCP clients without exposing the full daemon `/mcp`
 * gateway (~100 tools including `command_execute`, fs, `agent_*`).
 *
 * v1 is a thin proxy, reusing existing daemon primitives rather than
 * building new dispatch logic:
 *   - `findInstalledAppDir` / `readDeclaredExposedTools` (../app-serve.js)
 *     read the app's `exposes.tools` off its installed APP.md. Only the
 *     `--access` classes asked for are registered (default `read`), under the
 *     MCP-safe name `exposedToolName` computes, with the tool's real input
 *     schema and `readOnlyHint`/`destructiveHint` annotations.
 *   - An app with no `exposes.tools` keeps the previous behaviour (every
 *     `ui.tools` name, verbatim, generic `{ args }`) with a stderr warning.
 *   - Every call forwards the ORIGINAL tool id to the daemon's
 *     `POST /apps/:appId/tool-call` route — the same allowlist+dispatch
 *     chokepoint (`performAppToolCall`) the browser bridge (`app serve`)
 *     and the `app_tool_call` MCP verb already share, so this surface
 *     can't drift from either and re-enforces the allowlist server-side
 *     even if this file's own filtering ever had a bug.
 *
 * Registering the tool list needs no running daemon (it only reads APP.md
 * off disk); only an actual tool CALL needs `agentproto serve` up, and
 * returns a clear error result rather than crashing when it isn't.
 *
 * Usage:
 *   agentproto mcp-app <appId> [--ensure-daemon]
 *
 * `--ensure-daemon`: the tool list still needs no daemon. At the first tool
 * call, if the daemon is unreachable, `agentproto daemon start` is launched
 * once (detached, machine-wide lock) and `GET /health` is awaited up to 20 s;
 * past that the call returns an error naming the command to run.
 *
 * Configuration:
 *   AGENTPROTO_DAEMON_URL  — daemon base URL override (e.g.
 *                            http://127.0.0.1:18790), same env var
 *                            `_daemon-helpers.ts` reads elsewhere in the CLI
 *   ~/.agentproto/config.json → daemon.port (default 18790)
 *
 * Register in a stdio MCP client:
 *   {
 *     "mcpServers": {
 *       "<appId>": { "command": "agentproto", "args": ["mcp-app", "<appId>"] }
 *     }
 *   }
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import type { ZodRawShape } from "zod"
import { EXPOSED_TOOL_ACCESS, type AppExposedToolAccess } from "@agentproto/app"
import { findInstalledAppDir, readDeclaredExposedTools, readDeclaredUITools } from "../app-serve.js"
import { runMcpAppHttp } from "./mcp-app-http.js"
import { ensureDaemon } from "./ensure-daemon.js"
import { sessionTokenHeaders } from "@agentproto/runtime/operator-credential"
import { createForwardGuard, resolveDaemonTarget } from "../daemon-target.js"

const USAGE = `agentproto mcp-app <appId> — stdio MCP server scoped to one installed app

Usage:
  agentproto mcp-app <appId> [--access read[,write][,approve]] [--ensure-daemon]
  agentproto mcp-app --http <appDir> [--port N] [--host H] [--tenants <file.json>]
      standalone streamable-HTTP MCP App: the app's own bundled tools + its UI, no daemon

Registers the MCP tools the app declares under \`exposes.tools\` (APP.md
frontmatter), named <prefix>_<name>, each forwarding to the daemon's
POST /apps/:appId/tool-call route. Only the \`--access\` classes asked for are
registered; the default is read, so write and approve tools stay hidden until
you opt in. An app with no \`exposes.tools\` falls back to its whole
\`ui.tools\` allowlist (unclassified) with a warning. The app must already be
installed (\`agentproto app install <dir>\`) and declare one of the two;
mcp-app refuses to serve an app with neither rather than falling back to
exposing every daemon tool.

The daemon (\`agentproto serve\`) does not need to be running to start this
process — only to actually dispatch a tool call. With \`--ensure-daemon\`, the
first tool call that finds the daemon down launches \`agentproto daemon start\`
once (detached) and waits up to 20 s for GET /health, else returns an error
naming the command to run.
`

function parseArgs(args: readonly string[]): {
  appId?: string
  access: Set<AppExposedToolAccess>
  warnings: string[]
  ensureDaemon: boolean
  error?: string
} {
  const warnings: string[] = []
  let ensure = false
  let appId: string | undefined
  let accessRaw = "read"
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--ensure-daemon") ensure = true
    else if (a === "--access") {
      const v = args[++i]
      if (v === undefined) return { access: new Set(), warnings, ensureDaemon: ensure, error: "--access needs a value" }
      accessRaw = v
    } else if (a.startsWith("--access=")) accessRaw = a.slice("--access=".length)
    else if (a.startsWith("-")) warnings.push(`ignoring unknown flag ${a}`)
    else if (appId === undefined) appId = a
    else warnings.push(`ignoring unexpected argument ${a}`)
  }
  const access = new Set<AppExposedToolAccess>()
  for (const part of accessRaw.split(",")) {
    if (!EXPOSED_TOOL_ACCESS.includes(part as AppExposedToolAccess)) {
      return { access, warnings, ensureDaemon: ensure, error: `--access takes ${EXPOSED_TOOL_ACCESS.join(", ")} (comma-separated), got "${part}"` }
    }
    access.add(part as AppExposedToolAccess)
  }
  return { ...(appId !== undefined ? { appId } : {}), access, warnings, ensureDaemon: ensure }
}

/** A JSON-Schema object's properties as a zod raw shape; undefined when it is not a flat object schema. */
function shapeFromInputs(inputs: Record<string, unknown> | undefined): ZodRawShape | undefined {
  if (!inputs) return undefined
  try {
    const schema = z.fromJSONSchema(inputs as Parameters<typeof z.fromJSONSchema>[0]) as { shape?: unknown }
    return schema.shape && typeof schema.shape === "object" ? (schema.shape as ZodRawShape) : undefined
  } catch {
    return undefined
  }
}

const GENERIC_ARGS_SHAPE: ZodRawShape = {
  args: z.record(z.string(), z.unknown()).optional().describe("Arguments for the underlying tool."),
}

/**
 * Arguments of a legacy `ui.tools` mcp-app tool. The historical form is
 * `{ args: {...} }`; a flat call (`{ path, appId, input }`) is forwarded as
 * those top-level keys, never collapsed to `{}`. `{ args }` alone (or with
 * undefined siblings) still unwraps so existing clients keep working.
 */
export function legacyToolArgs(input: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(input).filter(key => input[key] !== undefined)
  const onlyWrapper = keys.length === 1 && keys[0] === "args"
  if (onlyWrapper && input.args && typeof input.args === "object" && !Array.isArray(input.args)) {
    return input.args as Record<string, unknown>
  }
  const { args: _args, ...rest } = input
  return rest
}

export async function runMcpApp(args: readonly string[]): Promise<number> {
  if (args[0] === "--http") return runMcpAppHttp(args.slice(1))
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }

  const parsed = parseArgs(args)
  if (parsed.error) {
    process.stderr.write(`agentproto mcp-app: ${parsed.error}\n${USAGE}`)
    return 2
  }
  for (const w of parsed.warnings) process.stderr.write(`agentproto mcp-app: warning: ${w}\n`)
  const appId = parsed.appId
  if (!appId) {
    process.stderr.write(USAGE)
    return 2
  }

  const appDir = findInstalledAppDir(appId)
  if (!appDir) {
    process.stderr.write(
      `agentproto mcp-app: no installed app "${appId}" — run \`agentproto app install <dir>\` first.\n`,
    )
    return 1
  }

  let exposed: Awaited<ReturnType<typeof readDeclaredExposedTools>>
  try {
    exposed = await readDeclaredExposedTools(appDir)
  } catch (err) {
    process.stderr.write(`agentproto mcp-app: invalid \`exposes.tools\`: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }

  if (exposed?.length === 0) {
    process.stderr.write(
      `agentproto mcp-app: app "${appId}" declares \`exposes.tools: []\`, so there is nothing to serve. ` +
        "List the tools to expose, or drop the `exposes` block to use the `ui.tools` allowlist.\n",
    )
    return 1
  }

  let legacyTools: string[] | undefined
  if (exposed === undefined) {
    legacyTools = await readDeclaredUITools(appDir)
    if (legacyTools === undefined) {
      process.stderr.write(
        `agentproto mcp-app: app "${appId}" has no \`ui.tools\` allowlist declared in APP.md — ` +
          "mcp-app requires an explicit allowlist to scope what a buyer's MCP client can see. " +
          "Add `exposes: { prefix, tools: [...] }` (or `ui: { tools: [...] }`) to APP.md.\n",
      )
      return 1
    }
    process.stderr.write(
      `agentproto mcp-app: warning: app "${appId}" declares no \`exposes.tools\`; serving all ${legacyTools.length} ` +
        "`ui.tools` entries unclassified (read and write alike). Declare `exposes.tools` with an access class to scope it.\n",
    )
  }

  const daemonBase = await resolveDaemonBaseUrl()
  const ensure = parsed.ensureDaemon ? () => ensureDaemon(daemonBase) : undefined
  const toolCallUrl = `${daemonBase}/apps/${encodeURIComponent(appId)}/tool-call`

  const server = new McpServer({ name: `agentproto-mcp-app-${appId}`, version: "0.1.0" })

  let served = 0
  let hidden = 0
  if (exposed !== undefined) {
    for (const { entry, name, inputs } of exposed) {
      if (!parsed.access.has(entry.access)) {
        hidden++
        continue
      }
      const shape = shapeFromInputs(inputs)
      server.tool(
        name,
        entry.description,
        shape ?? GENERIC_ARGS_SHAPE,
        entry.access === "read" ? { readOnlyHint: true } : { destructiveHint: true },
        async (input: Record<string, unknown>) =>
          callScopedTool(toolCallUrl, entry.id, shape ? input : ((input.args as Record<string, unknown> | undefined) ?? {}), process.env, ensure, entry.access === "read"),
      )
      served++
    }
  } else {
    // Legacy `ui.tools` apps have no declared input schema. Accept both the
    // historical `{ args: {...} }` wrapper and flat top-level arguments (the
    // shape a caller sends when it reads the tool's name only); never silently
    // drop a flat call and forward `{}` to the daemon.
    const legacySchema = z.object(GENERIC_ARGS_SHAPE).passthrough()
    for (const toolName of legacyTools ?? []) {
      server.registerTool(
        toolName,
        {
          description:
            `Scoped proxy for installed app "${appId}"'s "${toolName}" tool (see the app's ui.tools allowlist). ` +
            "Arguments may be passed flat or wrapped as { args: {...} }.",
          inputSchema: legacySchema,
        },
        async (input: Record<string, unknown>) =>
          callScopedTool(toolCallUrl, toolName, legacyToolArgs(input), process.env, ensure),
      )
      served++
    }
  }

  const transport = new StdioServerTransport()
  await server.connect(transport)

  process.stderr.write(
    `agentproto mcp-app: serving ${served} tool(s) for app "${appId}" (dispatching to ${toolCallUrl})` +
      (hidden > 0 ? `; ${hidden} hidden by --access ${[...parsed.access].join(",")}` : "") +
      "\n",
  )

  // Park forever — StdioServerTransport stays alive until stdin closes or
  // the process is killed (mirrors mcp-bridge.ts).
  await new Promise<never>(() => {})
  // Unreachable — satisfies TS strict return check (Promise<never> never resolves).
  return 0
}

async function resolveDaemonBaseUrl(): Promise<string> {
  return (await resolveDaemonTarget()).baseUrl
}

interface CallToolResult {
  content: { type: "text"; text: string }[]
  isError?: boolean
  [key: string]: unknown
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true }
}

/**
 * Forward one scoped tool call to `POST /apps/:appId/tool-call`. That
 * route (`performAppToolCall` under the hood) always answers 200 with an
 * MCP `CallToolResult` envelope for a well-formed body — allowlist
 * rejections and dispatch failures come back as `isError: true` results,
 * not HTTP error statuses — so the only HTTP-level failure this needs to
 * handle itself is the daemon being unreachable.
 */
const scopedGuards = new Map<string, ReturnType<typeof createForwardGuard>>()

async function foreignHomeRefusal(url: string, env: NodeJS.ProcessEnv, readOnly: boolean): Promise<string | undefined> {
  let guard = scopedGuards.get(url)
  if (guard === undefined) {
    guard = createForwardGuard(url, { env, verb: "mcp-app" })
    scopedGuards.set(url, guard)
  }
  return guard(readOnly)
}

export async function callScopedTool(
  url: string,
  tool: string,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  /** `--ensure-daemon`: launch the daemon when unreachable; resolves once healthy. */
  ensure?: () => Promise<{ ok: true } | { ok: false; message: string }>,
  /** The tool only reads: it is not held back when the daemon serves another home. */
  readOnly = false,
): Promise<CallToolResult> {
  const refusal = await foreignHomeRefusal(url, env, readOnly)
  if (refusal !== undefined) return errorResult(refusal)
  // The calling session, when this server runs inside one: the route needs it
  // for a write/approve tool and forwards it to an imported tool.
  const headers: Record<string, string> = { "content-type": "application/json" }
  const self = env.AGENTPROTO_SESSION_ID?.trim()
  if (self) headers["x-agentproto-caller-session-id"] = self
  // No operator proof here on purpose: this stdio server runs inside the session that mounted the app and
  // speaks for that session (it forwards AGENTPROTO_SESSION_ID), never for the operator. It proves that
  // session with its token when it has one.
  Object.assign(headers, sessionTokenHeaders({ url, headers, env }))
  const post = (): Promise<Response> =>
    fetch(url, { method: "POST", headers, body: JSON.stringify({ tool, args }) })
  let response: Response
  try {
    try {
      response = await post()
    } catch (err) {
      if (!ensure) throw err
      const ready = await ensure()
      if (!ready.ok) return errorResult(ready.message)
      response = await post()
    }
  } catch (err) {
    return errorResult(
      `could not reach the daemon at ${url}: ${err instanceof Error ? err.message : String(err)}. ` +
        "Start it: agentproto serve",
    )
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return errorResult(`daemon returned a non-JSON response (HTTP ${response.status}) from ${url}.`)
  }

  if (!response.ok) {
    const message =
      body && typeof body === "object" && "message" in (body as object)
        ? String((body as { message: unknown }).message)
        : `HTTP ${response.status}`
    return errorResult(message)
  }

  if (body && typeof body === "object" && Array.isArray((body as { content?: unknown }).content)) {
    return body as CallToolResult
  }
  return { content: [{ type: "text", text: JSON.stringify(body) }] }
}
