import { type IncomingMessage, type ServerResponse } from "node:http"
import { McpLoginError, mcpLoginSessions, type McpLoginErrorCode, type McpLoginProxy, type McpLoginSessions } from "../../mcp/login-session.js"
import { readBoundedJson } from "../http-request-body.js"
import type { ProviderCredentialGuards } from "./provider-credentials.js"

const STATUS: Readonly<Record<McpLoginErrorCode, number>> = {
  invalid_input: 400,
  unknown_import: 404,
  not_remote: 422,
  no_secret_store: 503,
  unknown_login: 404,
  login_in_progress: 409,
  too_many_logins: 429,
  already_finished: 409,
  callback_already_submitted: 409,
  start_failed: 502,
}

/**
 * Connect an imported OAuth MCP server without a terminal. Returns `true`
 * when it handled the request.
 *
 *   POST   /mcps/login                { alias, scope? }              → 202 { login, authorizationUrl, instruction }
 *   POST   /mcps/login/:id/complete   { callbackUrl?, waitMs? }      → { login }  (waits for the outcome)
 *   DELETE /mcps/login/:id                                           → { login }  (cancel)
 *
 * Same rules as `/auth/logins`: the call needs the daemon token itself (an
 * allowed browser `Origin` is not enough), a session is refused, and every
 * response is `no-store`: the authorization link belongs to the person who
 * will approve. Nothing but that link is ever returned; the code, the `state`
 * and the tokens stay inside the daemon.
 */
export async function handleMcpLoginRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  guards: ProviderCredentialGuards,
  deps: { proxy?: McpLoginProxy | undefined; sessions?: McpLoginSessions } = {},
): Promise<boolean> {
  const match = /^\/mcps\/login(?:\/([^/]+)(\/complete)?)?$/.exec(path)
  if (!match) return false
  const id = match[1] === undefined ? undefined : decodeURIComponent(match[1])
  const isComplete = match[2] !== undefined
  const json = (status: number, body: unknown): true => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify(body))
    return true
  }
  if (guards.refuseWrite("/mcps/login")) return true
  if (!guards.presentsDaemonToken()) {
    return json(401, { error: "daemon_token_required", message: "connecting a service needs the daemon token itself; an allowed browser origin is not enough" })
  }
  if (guards.isSessionPrincipal()) {
    return json(403, { error: "operator_only", message: "this route is reserved to the operator; a session uses the mcp_login_* tools" })
  }
  const sessions = deps.sessions ?? mcpLoginSessions()
  try {
    if (id === undefined && req.method === "POST") {
      const body = (await readBoundedJson(req, 32 * 1024).catch(() => null)) as Record<string, unknown> | null
      const { alias, scope, url, allowTools, authorizationParams, client } = body ?? {}
      if (
        typeof alias !== "string" ||
        alias === "" ||
        (scope !== undefined && typeof scope !== "string") ||
        (url !== undefined && typeof url !== "string") ||
        (allowTools !== undefined && (!Array.isArray(allowTools) || (allowTools as unknown[]).some(v => typeof v !== "string"))) ||
        (authorizationParams !== undefined && (typeof authorizationParams !== "object" || authorizationParams === null || Array.isArray(authorizationParams))) ||
        (client !== undefined && (typeof client !== "object" || client === null || Array.isArray(client)))
      ) {
        return json(400, {
          error: "invalid_body",
          message:
            "body must be { alias: string, url?: string, scope?: string, allowTools?: string[], authorizationParams?: Record<string,string>, client?: { clientId?: string, clientSecret?: string, clientMetadataUrl?: string } }",
        })
      }
      if (authorizationParams && Object.values(authorizationParams as Record<string, unknown>).some(v => typeof v !== "string")) {
        return json(400, { error: "invalid_body", message: "authorizationParams values must be strings" })
      }
      if (client) {
        const c = client as Record<string, unknown>
        const ok = ["clientId", "clientSecret", "clientMetadataUrl"].every(k => c[k] === undefined || typeof c[k] === "string")
        if (!ok) return json(400, { error: "invalid_body", message: "client fields must be strings when present" })
      }
      const { authorizationUrl, instruction, ...login } = await sessions.start(
        {
          alias,
          ...(scope !== undefined ? { scope } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(allowTools !== undefined ? { allowTools: allowTools as string[] } : {}),
          ...(authorizationParams !== undefined ? { authorizationParams: authorizationParams as Record<string, string> } : {}),
          ...(client !== undefined ? { client: client as { clientId?: string; clientSecret?: string; clientMetadataUrl?: string } } : {}),
        },
        { ...(deps.proxy ? { proxy: deps.proxy } : {}) },
      )
      return json(202, { login, authorizationUrl, instruction })
    }
    if (id !== undefined && isComplete && req.method === "POST") {
      const body = ((await readBoundedJson(req, 16 * 1024).catch(() => null)) ?? {}) as Record<string, unknown>
      const { callbackUrl, waitMs } = body
      if ((callbackUrl !== undefined && typeof callbackUrl !== "string") || (waitMs !== undefined && typeof waitMs !== "number")) {
        return json(400, { error: "invalid_body", message: "body must be { callbackUrl?: string, waitMs?: number }" })
      }
      return json(200, {
        login: await sessions.complete({
          loginId: id,
          ...(callbackUrl !== undefined ? { callbackUrl } : {}),
          ...(waitMs !== undefined ? { waitMs } : {}),
        }),
      })
    }
    if (id !== undefined && !isComplete && req.method === "DELETE") return json(200, { login: await sessions.cancel(id) })
    return json(405, { error: "method_not_allowed" })
  } catch (err) {
    if (err instanceof McpLoginError) {
      return json(STATUS[err.code], { error: err.code, message: err.message, ...(err.loginId !== undefined ? { loginId: err.loginId } : {}) })
    }
    return json(500, { error: "login_failed", message: "the connection could not be handled" })
  }
}
