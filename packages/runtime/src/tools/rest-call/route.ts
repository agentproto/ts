/**
 * `GET /tools` and `POST /tools/<name>`: one generic REST path onto the tools
 * `/mcp` serves. The server is the one `mcpServerFactory` builds for `/mcp`
 * (deferred loading off), driven by an in-memory MCP client, so identity,
 * rights, validation, the approval gate and the handler are the MCP ones and a
 * tool written once is callable by its MCP name. A call's MCP result is read
 * once into a neutral result (`result/result.ts`) and answered in its REST form
 * (`result/rest.ts`): a value, a page, a detached job (202, read again at
 * `GET /tools/jobs/<id>` through `tool_job_get`), or an error with its code.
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
import { errorResult, resultOfJob, resultOfMcp, type McpToolResult, type ToolResult } from "./result/result.js"
import { restAnswerOf, TOOL_JOBS_PATH, type RestAnswer } from "./result/rest.js"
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

function send(res: ServerResponse, status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void {
  res.writeHead(status, { ...headers, "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

function answer(res: ServerResponse, result: ToolResult): void {
  const out = restAnswerOf(result)
  send(res, out.status, out.body, out.headers)
}

/** The caller claim the request carried in its query, which a job's `Location` repeats. */
function queryClaimOf(req: IncomingMessage): string | undefined {
  const url = req.url ?? ""
  const q = url.indexOf("?")
  const claim = q === -1 ? null : new URLSearchParams(url.slice(q + 1)).get("callerSessionId")
  return claim ? claim : undefined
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

type ToolsPath = { kind: "list" } | { kind: "call"; name: string } | { kind: "job"; jobId: string }

/** What a `/tools...` path addresses; not ok when a segment is malformed percent-encoding. */
function toolsPathOf(path: string): { ok: true; target: ToolsPath } | { ok: false } {
  if (path === TOOLS_PATH) return { ok: true, target: { kind: "list" } }
  try {
    if (path.startsWith(`${TOOL_JOBS_PATH}/`)) return { ok: true, target: { kind: "job", jobId: decodeURIComponent(path.slice(TOOL_JOBS_PATH.length + 1)) } }
    return { ok: true, target: { kind: "call", name: decodeURIComponent(path.slice(TOOLS_PATH.length + 1)) } }
  } catch {
    return { ok: false }
  }
}

/** The tool a detached call is read back with. */
const JOB_READ_TOOL = "tool_job_get"

/** Serves `/tools`, `/tools/<name>` and `/tools/jobs/<id>`. The caller has already passed the origin gate of `/mcp`. */
export async function serveTools(req: IncomingMessage, res: ServerResponse, path: string, deps: ToolsRouteDeps): Promise<void> {
  const decoded = toolsPathOf(path)
  if (!decoded.ok) {
    answer(res, errorResult("invalid_input", "the tool name in the path is not valid percent-encoding"))
    return
  }
  const target = decoded.target
  const allowed =
    target.kind === "list" ? req.method === "GET" : target.kind === "job" ? req.method === "GET" && target.jobId !== "" && !target.jobId.includes("/") : req.method === "POST" && target.name !== "" && !target.name.includes("/")
  if (!allowed) {
    send(res, 405, { error: "method_not_allowed", message: "GET /tools lists the tools, POST /tools/<name> calls one, GET /tools/jobs/<id> reads a detached call" })
    return
  }
  if (deps.foreignCredential !== undefined) {
    answer(res, errorResult("tools_forbidden_credential", `a ${deps.foreignCredential} credential cannot use /tools`))
    return
  }
  const rawToken = req.headers[SESSION_TOKEN_HEADER]
  const caller = decideToolsCaller({ ...deps, tokenPresented: Boolean((Array.isArray(rawToken) ? rawToken[0] : rawToken)?.trim()) })
  if (!caller.ok) {
    deps.identityRefused?.(caller.kind)
    answer(res, errorResult(caller.code, caller.message))
    return
  }
  let body: Record<string, unknown> = {}
  if (target.kind === "call") {
    const read = await readJsonObject(req)
    if (!read.ok) {
      answer(res, errorResult("invalid_input", read.message))
      return
    }
    body = read.value
  }
  const server = await deps.buildServer(caller)
  const toRest = (result: ToolResult): RestAnswer => restAnswerOf(result, { callerSessionId: queryClaimOf(req) })
  const abort = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) abort.abort()
  })
  const out = await withClient<RestAnswer | ListedTool[]>(server, async client => {
    const tools = await listAll(client)
    if (target.kind === "list") {
      const appAccess = await appAccessOf(deps.appRegistry)
      return tools.map(t => ({ name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), inputSchema: t.inputSchema, access: accessOf(t, appAccess) }))
    }
    const call = async (name: string, args: Record<string, unknown>): Promise<McpToolResult | ToolResult> => {
      try {
        return (await client.callTool({ name, arguments: args }, undefined, { signal: abort.signal, timeout: 30 * 60_000, resetTimeoutOnProgress: true })) as McpToolResult
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return (err as { code?: unknown }).code === -32602 ? errorResult("invalid_input", message) : errorResult("tool_failed", message, {}, "failed")
      }
    }
    const isNeutral = (r: McpToolResult | ToolResult): r is ToolResult => "kind" in r
    if (target.kind === "job") {
      const read = tools.find(t => t.name === JOB_READ_TOOL)
      if (!read) return toRest(errorResult("tool_not_found", `no tool "${JOB_READ_TOOL}" is available to this caller`))
      const got = await call(JOB_READ_TOOL, { jobId: target.jobId })
      if (isNeutral(got)) return toRest(got)
      const job = resultOfMcp(got, read)
      if (job.kind !== "value" || typeof job.value !== "object" || job.value === null || Array.isArray(job.value)) return toRest(job)
      return toRest(resultOfJob(job.value as Record<string, unknown>, name => tools.find(t => t.name === name)?.inputSchema))
    }
    const name = target.name
    const tool = tools.find(t => t.name === name)
    if (!tool) return toRest(errorResult("tool_not_found", `no tool "${name}" is available to this caller`))
    const unknown = unknownFields(tool.inputSchema, body)
    if (unknown.length > 0) return toRest(errorResult("invalid_input", `unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`, { fields: unknown }))
    const got = await call(name, body)
    return toRest(isNeutral(got) ? got : resultOfMcp(got, tool))
  })
  if (res.writableEnded || res.destroyed) return
  if (Array.isArray(out)) send(res, 200, { tools: out })
  else send(res, out.status, out.body, out.headers)
}
