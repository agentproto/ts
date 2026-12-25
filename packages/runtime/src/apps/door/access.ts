/**
 * One access: a server on a port of its own, for one start of one app session. It answers `POST /mcp` and nothing else, and calls the
 * daemon's tool factory directly.
 *
 * Who is calling is fixed when the access opens. What the request says about its caller is not read, and is removed before anything
 * downstream could read it: only the headers of {@link KEPT_HEADERS} go on. The port can be reached by any program of this machine and
 * by a web page, so a request also needs the secret of the access, the exact `Host`, and no `Origin`.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { runWithProof } from "../../operator-proof/context.js"
import { countCallerProof } from "../../operator-proof/counts.js"
import { runWithReach } from "../isolated/reach.js"
import { doorCallRefusal } from "./allowed.js"

/** What the daemon lends an access: how it builds the tools of a session, and how it serves one MCP request. */
export interface DoorDaemon {
  readonly buildServer: (sessionId: string) => Promise<McpServer>
  readonly serve: (req: IncomingMessage, res: ServerResponse, server: McpServer, sessionId: string, body: unknown) => Promise<void>
}

export interface Access {
  readonly port: number
  /** Given once, to the session's adapter. The access keeps its hash. */
  readonly secret: string
  close(): Promise<void>
}

export interface AccessOptions {
  readonly sessionId: string
  readonly appId: string
  readonly daemon: DoorDaemon
  /** The app `sessionId` belongs to now: an access is worth nothing for a session that is not its app's. */
  readonly appOfSession: (sessionId: string) => string | undefined
  readonly log?: (line: string) => void
}

const MAX_BODY_BYTES = 16 * 1024 * 1024
/** The headers the MCP transport needs. No other one goes further than this file. */
const KEPT_HEADERS: ReadonlySet<string> = new Set(["host", "accept", "content-type", "content-length", "mcp-protocol-version"])
/** The MCP methods an access answers; a notification needs no answer and is let through. */
const METHODS: ReadonlySet<string> = new Set(["initialize", "ping", "tools/list", "tools/call"])

const sha256 = (v: string): Buffer => createHash("sha256").update(v, "utf8").digest()

export async function openAccess(opts: AccessOptions): Promise<Access> {
  const secret = randomBytes(32).toString("base64url")
  const expected = sha256(`Bearer ${secret}`)
  const log = opts.log ?? (line => console.warn(line))
  const said = new Set<string>()
  let port = 0

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // A browser page is refused before anything else, and gets no CORS header.
    if (req.headers.origin !== undefined) return refuse(res, 403, "forbidden_origin")
    if (req.headers.host !== `127.0.0.1:${port}`) return refuse(res, 403, "forbidden_host")
    if (!timingSafeEqual(sha256(req.headers.authorization ?? ""), expected)) return refuse(res, 401, "unauthorized")
    if (req.url !== "/mcp") return refuse(res, 404, "not_found")
    if (req.method !== "POST") return refuse(res, 405, "method_not_allowed", { allow: "POST" })
    if (opts.appOfSession(opts.sessionId) !== opts.appId) return refuse(res, 403, "session_ended")
    dropClaims(req)
    const body = await readBody(req)
    if (body === undefined) return refuse(res, 413, "body_too_large")
    let message: unknown
    try {
      message = JSON.parse(body)
    } catch {
      return refuse(res, 400, "invalid_json")
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) return refuse(res, 400, "one_message_per_request")
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } }
    const answer = (payload: object): void => send(res, 200, { jsonrpc: "2.0", id, ...payload })
    if (id !== undefined && (typeof method !== "string" || !METHODS.has(method))) {
      return answer({ error: { code: -32601, message: "Method not found" } })
    }
    if (method === "tools/call") {
      const tool = String(params?.name)
      const why = doorCallRefusal(opts.appId, tool, params?.arguments)
      if (why !== undefined) {
        if (!said.has(why) && said.size < 200) {
          said.add(why)
          log(`[app-door] ${opts.sessionId}: ${why}`)
        }
        return answer({ result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "app_door", message: why }) }] } })
      }
    }
    const proof = { kind: "app", appId: opts.appId, sessionId: opts.sessionId } as const
    countCallerProof(proof.kind)
    await runWithProof({ current: () => proof }, () =>
      runWithReach(req, async () => opts.daemon.serve(req, res, await opts.daemon.buildServer(opts.sessionId), opts.sessionId, message)),
    )
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      log(`[app-door] ${opts.sessionId}: ${err instanceof Error ? err.message : String(err)}`)
      if (!res.headersSent) refuse(res, 500, "internal_error")
      else res.destroy()
    })
  })
  // Nothing but plain requests.
  server.on("upgrade", (_req, socket) => socket.destroy())
  server.on("connect", (_req, socket) => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  port = (server.address() as AddressInfo).port
  // An access never keeps the daemon alive by itself.
  server.unref()
  let closing: Promise<void> | undefined
  return {
    port,
    secret,
    close: () =>
      (closing ??= new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })),
  }
}

function send(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers })
  res.end(JSON.stringify(body))
}

/** Refused before the body is read: the connection is not kept for the rest of it. */
function refuse(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void {
  send(res, status, { error }, { ...headers, connection: "close" })
}

/** The transport reads both forms of the headers. */
function dropClaims(req: IncomingMessage): void {
  const raw: string[] = []
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    if (KEPT_HEADERS.has(req.rawHeaders[i]!.toLowerCase())) raw.push(req.rawHeaders[i]!, req.rawHeaders[i + 1]!)
  }
  req.headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => KEPT_HEADERS.has(name)))
  req.rawHeaders = raw
}

/** The body, or undefined when it is over the limit. */
async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}
