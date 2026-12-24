/**
 * `GET /tools` and `POST /tools/<name>`: one generic REST path onto the tools
 * `/mcp` serves. The server is the one `mcpServerFactory` builds for `/mcp`
 * (deferred loading off), driven by an in-memory MCP client, so identity,
 * rights, validation, the approval gate and the handler are the MCP ones and a
 * tool written once is callable by its MCP name. Pagination and long jobs keep
 * their MCP form for now.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { READ_ONLY_NATIVE_TOOLS } from "../../permissions/default-action-declarations.js"
import type { AppRegistry } from "../../apps/registry.js"
import { NATIVE_TOOL_DECLARATIONS } from "../native-exposure/declarations.js"
import { planExposedTools } from "../exposed-tools-policy.js"
import { SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { decideToolsCaller, type ToolsCaller, type ToolsCallerInput } from "./caller.js"
import { answerOf, type McpToolResult, type ToolsAnswer } from "./outcome.js"
import { unknownFields } from "./strict-input.js"

export const TOOLS_PATH = "/tools"

export interface ToolsRouteDeps extends Omit<ToolsCallerInput, "tokenPresented"> {
  /** Counts a refusal this route issues on the caller's identity (`GET /identity`), as the `/mcp` gate counts its own. */
  identityRefused?: (kind: Extract<ToolsCaller, { ok: false }>["kind"]) => void
  /** A device, widget or link credential rides the request: none of them may call a tool. */
  foreignCredential: string | undefined
  /** The `/mcp` factory, with the resolved caller and deferred loading off. */
  buildServer: (caller: Extract<ToolsCaller, { ok: true }>) => Promise<McpServer>
  /** The installed apps: an app tool's access is the one its `exposes.tools` line declares. */
  appRegistry?: AppRegistry | undefined
}

export interface ListedTool {
  name: string
  description?: string
  inputSchema: unknown
  access: "read" | "write" | "approve"
}

const DECLARED = new Map(NATIVE_TOOL_DECLARATIONS.map(d => [d.name, d.access]))
const READ_ONLY = new Set<string>(READ_ONLY_NATIVE_TOOLS)

/**
 * The declared access of a native tool, else the one an app's `exposes.tools` line declares (`approve` included, which no MCP annotation
 * carries), else `read` for a tool annotated or listed read-only, else `write` (the cautious reading).
 */
function accessOf(tool: { name: string; annotations?: { readOnlyHint?: boolean } }, appAccess: ReadonlyMap<string, ListedTool["access"]>): ListedTool["access"] {
  return DECLARED.get(tool.name) ?? appAccess.get(tool.name) ?? (tool.annotations?.readOnlyHint === true || READ_ONLY.has(tool.name) ? "read" : "write")
}

/** The MCP name of each installed app tool and the access its app declares; empty without a registry. */
async function appAccessOf(registry: AppRegistry | undefined): Promise<ReadonlyMap<string, ListedTool["access"]>> {
  if (!registry) return new Map()
  const { tools } = await planExposedTools(registry)
  return new Map(tools.map(t => [t.name, t.entry.access]))
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

async function readJsonObject(req: IncomingMessage): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; message: string }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer)
    size += buf.length
    if (size > 4 * 1024 * 1024) return { ok: false, message: "the body is larger than 4 MiB" }
    chunks.push(buf)
  }
  if (size === 0) return { ok: true, value: {} }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return { ok: true, value: value as Record<string, unknown> }
  } catch {
    return { ok: false, message: "the body is not valid JSON" }
  }
  return { ok: false, message: "the body must be a JSON object of arguments" }
}

/** Run `fn` against a client wired to `server` in memory. */
async function withClient<T>(server: McpServer, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "agentproto-tools-api", version: "1" })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  try {
    return await fn(client)
  } finally {
    await client.close()
    await server.close()
  }
}

async function listAll(client: Client): Promise<Awaited<ReturnType<Client["listTools"]>>["tools"]> {
  const tools = []
  let cursor: string | undefined
  do {
    const page = await client.listTools(cursor ? { cursor } : {})
    tools.push(...page.tools)
    cursor = page.nextCursor
  } while (cursor)
  return tools
}

/** The tool a `/tools/<name>` path names, undefined for `/tools`; not ok when the name is malformed percent-encoding. */
function toolNameOf(path: string): { ok: true; name: string | undefined } | { ok: false } {
  if (path === TOOLS_PATH) return { ok: true, name: undefined }
  try {
    return { ok: true, name: decodeURIComponent(path.slice(TOOLS_PATH.length + 1)) }
  } catch {
    return { ok: false }
  }
}

/** Serves `/tools` and `/tools/<name>`. The caller has already passed the origin gate of `/mcp`. */
export async function serveTools(req: IncomingMessage, res: ServerResponse, path: string, deps: ToolsRouteDeps): Promise<void> {
  const decoded = toolNameOf(path)
  if (!decoded.ok) {
    send(res, 400, { error: "invalid_input", message: "the tool name in the path is not valid percent-encoding" })
    return
  }
  const name = decoded.name
  if (name === undefined ? req.method !== "GET" : req.method !== "POST" || name === "" || name.includes("/")) {
    send(res, 405, { error: "method_not_allowed", message: "GET /tools lists the tools, POST /tools/<name> calls one" })
    return
  }
  if (deps.foreignCredential !== undefined) {
    send(res, 403, { error: "tools_forbidden_credential", message: `a ${deps.foreignCredential} credential cannot use /tools` })
    return
  }
  const rawToken = req.headers[SESSION_TOKEN_HEADER]
  const caller = decideToolsCaller({ ...deps, tokenPresented: Boolean((Array.isArray(rawToken) ? rawToken[0] : rawToken)?.trim()) })
  if (!caller.ok) {
    deps.identityRefused?.(caller.kind)
    send(res, 403, { error: caller.code, message: caller.message })
    return
  }
  let body: Record<string, unknown> = {}
  if (name !== undefined) {
    const read = await readJsonObject(req)
    if (!read.ok) {
      send(res, 400, { error: "invalid_input", message: read.message })
      return
    }
    body = read.value
  }
  const server = await deps.buildServer(caller)
  const abort = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) abort.abort()
  })
  const answer = await withClient<ToolsAnswer | ListedTool[]>(server, async client => {
    const tools = await listAll(client)
    if (name === undefined) {
      const appAccess = await appAccessOf(deps.appRegistry)
      return tools.map(t => ({ name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), inputSchema: t.inputSchema, access: accessOf(t, appAccess) }))
    }
    const tool = tools.find(t => t.name === name)
    if (!tool) return { status: 404, body: { error: "tool_not_found", message: `no tool "${name}" is available to this caller` } }
    const unknown = unknownFields(tool.inputSchema, body)
    if (unknown.length > 0) return { status: 400, body: { error: "invalid_input", message: `unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`, fields: unknown } }
    try {
      return answerOf((await client.callTool({ name, arguments: body }, undefined, { signal: abort.signal, timeout: 30 * 60_000, resetTimeoutOnProgress: true })) as McpToolResult)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const invalid = (err as { code?: unknown }).code === -32602
      return { status: invalid ? 400 : 500, body: { error: invalid ? "invalid_input" : "tool_failed", message } }
    }
  })
  if (res.writableEnded || res.destroyed) return
  if (Array.isArray(answer)) send(res, 200, { tools: answer })
  else send(res, answer.status, answer.body)
}
