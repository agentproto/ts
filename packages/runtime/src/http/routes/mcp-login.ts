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
      const aliasRaw = body?.alias
      const scopeRaw = body?.scope
      const urlRaw = body?.url
      const allowToolsRaw = body?.allowTools
      const authorizationParamsRaw = body?.authorizationParams
      const clientRaw = body?.client
      if (
        typeof aliasRaw !== "string" ||
        aliasRaw === "" ||
        (scopeRaw !== undefined && typeof scopeRaw !== "string") ||
        (urlRaw !== undefined && typeof urlRaw !== "string") ||
        (allowToolsRaw !== undefined && (!Array.isArray(allowToolsRaw) || allowToolsRaw.some(v => typeof v !== "string"))) ||
        (authorizationParamsRaw !== undefined && (typeof authorizationParamsRaw !== "object" || authorizationParamsRaw === null || Array.isArray(authorizationParamsRaw))) ||
        (clientRaw !== undefined && (typeof clientRaw !== "object" || clientRaw === null || Array.isArray(clientRaw)))
      ) {
        return json(400, {
          error: "invalid_body",
          message:
            "body must be { alias: string, url?: string, scope?: string, allowTools?: string[], authorizationParams?: Record<string,string>, client?: { clientId?: string, clientSecret?: string, clientMetadataUrl?: string } }",
        })
      }
      const authorizationParamsObj =
        authorizationParamsRaw !== undefined && typeof authorizationParamsRaw === "object" && authorizationParamsRaw !== null && !Array.isArray(authorizationParamsRaw)
          ? (authorizationParamsRaw as Record<string, unknown>)
          : undefined
      if (authorizationParamsRaw !== undefined && !authorizationParamsObj) {
        return json(400, { error: "invalid_body", message: "authorizationParams must be an object" })
      }
      if (authorizationParamsObj && Object.values(authorizationParamsObj).some(v => typeof v !== "string")) {
        return json(400, { error: "invalid_body", message: "authorizationParams values must be strings" })
      }
      const clientObj =
        clientRaw !== undefined && typeof clientRaw === "object" && clientRaw !== null && !Array.isArray(clientRaw)
          ? (clientRaw as Record<string, unknown>)
          : undefined
      if (clientRaw !== undefined && !clientObj) {
        return json(400, { error: "invalid_body", message: "client must be an object" })
      }
      if (clientObj) {
        const ok = ["clientId", "clientSecret", "clientMetadataUrl"].every(k => clientObj[k] === undefined || typeof clientObj[k] === "string")
        if (!ok) return json(400, { error: "invalid_body", message: "client fields must be strings when present" })
      }
      const scope = typeof scopeRaw === "string" ? scopeRaw : undefined
      const url = typeof urlRaw === "string" ? urlRaw : undefined
      const allowTools = Array.isArray(allowToolsRaw) ? allowToolsRaw.filter((v): v is string => typeof v === "string") : undefined
      const authorizationParams = authorizationParamsObj
        ? Object.fromEntries(Object.entries(authorizationParamsObj).map(([k, v]) => [k, String(v)]))
        : undefined
      const client = clientObj
        ? {
            ...(typeof clientObj.clientId === "string" ? { clientId: clientObj.clientId } : {}),
            ...(typeof clientObj.clientSecret === "string" ? { clientSecret: clientObj.clientSecret } : {}),
            ...(typeof clientObj.clientMetadataUrl === "string" ? { clientMetadataUrl: clientObj.clientMetadataUrl } : {}),
          }
        : undefined
      const { authorizationUrl, instruction, ...login } = await sessions.start(
        {
          alias: aliasRaw,
          ...(scope !== undefined ? { scope } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(allowTools !== undefined ? { allowTools } : {}),
          ...(authorizationParams !== undefined ? { authorizationParams } : {}),
          ...(client !== undefined ? { client } : {}),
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
