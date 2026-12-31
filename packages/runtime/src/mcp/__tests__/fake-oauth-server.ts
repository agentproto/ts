/**
 * A small fake OAuth-protected MCP server for the login-session tests:
 * RFC 9728 + RFC 8414 metadata, dynamic client registration, PKCE authorize
 * (a "browser" is a plain fetch that follows the redirect by hand), a token
 * endpoint, and a bearer-gated `/mcp` with one tool. No real service, no real
 * credential.
 */

import { createHash, randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"

export interface FakeOAuthServerCounts {
  metadata: number
  register: number
  authorize: number
  token: number
  mcp: number
}

export interface FakeOAuthServer {
  url: string
  origin: string
  /** Every access/refresh token this server ever issued. */
  issued: string[]
  /** Every authorization code this server ever issued. */
  codes: string[]
  /** Call count per endpoint group. */
  counts: FakeOAuthServerCounts
  /** Make refresh grants fail with `invalid_grant` (revoked refresh token). */
  revokeRefreshTokens(): void
  /** Make the token endpoint answer `status` for the next `times` calls, then recover. */
  failTokenNext(status: number, times: number): void
  /** Make the current access tokens invalid so /mcp answers 401 (revoked access token). */
  revokeAccessTokens(): void
  /** Make the current access tokens invalid so /mcp answers 401 (expired access token). */
  expireAccessTokens(): void
  /** Make refresh grants fail with `code` (e.g. `invalid_client`). */
  refuseRefreshAs(code: string): void
  /** Query parameters of every /authorize request, in order. */
  authorizeQueries: URLSearchParams[]
  /** How each accepted token request authenticated the client (own-client mode). */
  tokenClientAuth: Array<"basic" | "post">
  /** Toggle whether /authorize denies the request. */
  setDeny(deny: boolean): void
  /** Make `/mcp` answer this response instead of serving MCP (undefined clears it). */
  setMcpResponse(response: { status: number; body?: string; headers?: Record<string, string> } | undefined): void
  close(): Promise<void>
}

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

const json = (res: ServerResponse, status: number, value: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value))
}

export async function startFakeOAuthServer(
  opts: {
    deny?: boolean
    tool?: string
    tokenPath?: string
    sse?: boolean
    /** Own-client mode: no registration endpoint, a confidential client is required at /token. */
    requireClient?: { id: string; secret: string }
  } = {}
): Promise<FakeOAuthServer> {
  const pending = new Map<string, { challenge: string; redirect: string }>()
  const valid = new Set<string>()
  const refreshes = new Set<string>()
  let tokenFailures: { status: number; remaining: number } | undefined
  let refreshRefusal: string | undefined
  const tokenPath = opts.tokenPath ?? "/token"
  let deny = opts.deny === true
  let mcpResponse: { status: number; body?: string; headers?: Record<string, string> } | undefined
  const sseSessions = new Map<string, { transport: SSEServerTransport; mcp: McpServer }>()
  const newMcp = (): McpServer => {
    const mcp = new McpServer({ name: "fake-shop", version: "0.0.0" })
    mcp.tool(opts.tool ?? "search_catalog", "Search the catalog (read-only)", async () => ({
      content: [{ type: "text", text: "[]" }],
    }))
    return mcp
  }
  const state: FakeOAuthServer = {
    url: "",
    origin: "",
    issued: [],
    codes: [],
    authorizeQueries: [],
    tokenClientAuth: [],
    counts: { metadata: 0, register: 0, authorize: 0, token: 0, mcp: 0 },
    revokeRefreshTokens() {
      refreshes.clear()
    },
    failTokenNext(status: number, times: number) {
      tokenFailures = { status, remaining: times }
    },
    revokeAccessTokens() {
      valid.clear()
    },
    expireAccessTokens() {
      valid.clear()
    },
    refuseRefreshAs(code: string) {
      refreshRefusal = code
    },
    setDeny(value: boolean) {
      deny = value
    },
    setMcpResponse(response) {
      mcpResponse = response
    },
    close: async () => {},
  }
  const server: Server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", state.origin)
    if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
      state.counts.metadata++
      return json(res, 200, { resource: `${state.origin}/mcp`, authorization_servers: [state.origin] })
    }
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      state.counts.metadata++
      return json(res, 200, {
        issuer: state.origin,
        authorization_endpoint: `${state.origin}/authorize`,
        token_endpoint: `${state.origin}${tokenPath}`,
        ...(opts.requireClient ? {} : { registration_endpoint: `${state.origin}/register` }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: opts.requireClient
          ? ["client_secret_basic", "client_secret_post"]
          : ["none"],
      })
    }
    if (u.pathname === "/register" && req.method === "POST") {
      state.counts.register++
      const reg = JSON.parse(await readBody(req)) as Record<string, unknown>
      return json(res, 201, { ...reg, client_id: `client-${randomBytes(4).toString("hex")}` })
    }
    if (u.pathname === "/authorize") {
      state.counts.authorize++
      state.authorizeQueries.push(new URLSearchParams(u.searchParams))
      const redirect = u.searchParams.get("redirect_uri") ?? ""
      const back = new URL(redirect)
      back.searchParams.set("state", u.searchParams.get("state") ?? "")
      if (deny) {
        back.searchParams.set("error", "access_denied")
      } else {
        const code = `code-${randomBytes(6).toString("hex")}`
        state.codes.push(code)
        pending.set(code, { challenge: u.searchParams.get("code_challenge") ?? "", redirect })
        back.searchParams.set("code", code)
      }
      res.writeHead(302, { location: back.toString() }).end()
      return
    }
    if (u.pathname === tokenPath && req.method === "POST") {
      state.counts.token++
      if (tokenFailures && tokenFailures.remaining > 0) {
        tokenFailures.remaining--
        const status = tokenFailures.status
        if (tokenFailures.remaining === 0) tokenFailures = undefined
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: "server_error" }))
        return
      }
      const form = new URLSearchParams(await readBody(req))
      if (opts.requireClient) {
        const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1]
        let id: string | null = form.get("client_id")
        let secret: string | null = form.get("client_secret")
        let method: "basic" | "post" = "post"
        if (basic) {
          const [i, ...rest] = Buffer.from(basic, "base64").toString("utf8").split(":")
          id = decodeURIComponent(i ?? "")
          secret = decodeURIComponent(rest.join(":"))
          method = "basic"
        }
        if (id !== opts.requireClient.id || secret !== opts.requireClient.secret) {
          return json(res, 401, { error: "invalid_client" })
        }
        state.tokenClientAuth.push(method)
      }
      const grant = form.get("grant_type")
      if (grant === "authorization_code") {
        const rec = pending.get(form.get("code") ?? "")
        const ok =
          rec &&
          createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === rec.challenge &&
          form.get("redirect_uri") === rec.redirect
        if (!ok) return json(res, 400, { error: "invalid_grant" })
        pending.delete(form.get("code") ?? "")
      } else if (grant === "refresh_token") {
        if (refreshRefusal) return json(res, 400, { error: refreshRefusal })
        if (!refreshes.has(form.get("refresh_token") ?? "")) return json(res, 400, { error: "invalid_grant" })
      } else {
        return json(res, 400, { error: "unsupported_grant_type" })
      }
      const access = `at-${randomBytes(8).toString("hex")}`
      const refresh = `rt-${randomBytes(8).toString("hex")}`
      valid.add(access)
      refreshes.add(refresh)
      state.issued.push(access, refresh)
      return json(res, 200, { access_token: access, token_type: "Bearer", refresh_token: refresh, expires_in: 3600, scope: "catalog.read" })
    }
    const authorized = (): boolean => {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]
      if (bearer && valid.has(bearer)) return true
      res
        .writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${state.origin}/.well-known/oauth-protected-resource/mcp"`,
        })
        .end()
      return false
    }
    if (u.pathname === "/mcp") {
      state.counts.mcp++
      if (mcpResponse) {
        res.writeHead(mcpResponse.status, mcpResponse.headers ?? {}).end(mcpResponse.body ?? "")
        return
      }
      if (!authorized()) return
      if (opts.sse) {
        if (req.method !== "GET") {
          res.writeHead(405).end()
          return
        }
        const transport = new SSEServerTransport("/messages", res)
        const mcp = newMcp()
        sseSessions.set(transport.sessionId, { transport, mcp })
        res.on("close", () => {
          sseSessions.delete(transport.sessionId)
          void transport.close()
          void mcp.close()
        })
        await mcp.connect(transport)
        return
      }
      const mcp = newMcp()
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on("close", () => {
        void transport.close()
        void mcp.close()
      })
      await mcp.connect(transport)
      await transport.handleRequest(req, res, JSON.parse((await readBody(req)) || "null"))
      return
    }
    if (u.pathname === "/messages" && req.method === "POST") {
      state.counts.mcp++
      if (!authorized()) return
      if (mcpResponse) {
        await readBody(req).catch(() => "")
        res.writeHead(mcpResponse.status, mcpResponse.headers ?? {}).end(mcpResponse.body ?? "")
        return
      }
      const sessionId = u.searchParams.get("sessionId") ?? ""
      const session = sseSessions.get(sessionId)
      if (!session) {
        await readBody(req).catch(() => "")
        res.writeHead(404).end("unknown SSE session")
        return
      }
      await session.transport.handlePostMessage(req, res)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()))
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  state.url = `${state.origin}/mcp`
  state.close = () =>
    new Promise<void>(r => {
      server.closeAllConnections()
      server.close(() => r())
    })
  return state
}

/** A person's browser: opens the authorization URL and returns where it was sent back to (not followed). */
export async function browserApproves(authorizationUrl: string): Promise<string> {
  const r = await fetch(authorizationUrl, { redirect: "manual" })
  return r.headers.get("location") ?? ""
}
