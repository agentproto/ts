import { type IncomingMessage, type ServerResponse } from "node:http"
import { completeModel } from "../../accounts/model-complete.js"
import { injectProviderKeysIntoEnv } from "../../accounts/providers-store.js"
import { readJsonBody } from "../http-request-body.js"
import { handleLoginRoutes } from "./logins.js"
import { handleMcpLoginRoutes } from "./mcp-login.js"
import type { McpLoginProxy } from "../../mcp/login-session.js"

/** Auth guards supplied by the server; each returns true once it has written a refusal. */
export interface ProviderCredentialGuards {
  /** Per-boot token gate. */
  refuseToken(): boolean
  /** Token gate plus origin guard and a JSON content-type precondition. */
  refuseWrite(label: string): boolean
  /** The request carries the per-boot token itself, not an allowed `Origin` or
   *  another stand-in `refuseToken` takes. */
  presentsDaemonToken(): boolean
  /** The call comes from a session of this daemon, not from the operator. */
  isSessionPrincipal(): boolean
  /** The MCP proxy a finished MCP connection refreshes (`/mcps/login…`). */
  mcpProxy?: McpLoginProxy | undefined
}

const MODEL_COMPLETE_STATUS: Readonly<Record<string, number>> = {
  invalid_input: 400,
  model_not_allowed: 400,
  profile_not_found: 404,
  profile_disabled: 409,
  credential_missing: 409,
  unsupported_for_oneshot: 422,
  rate_limit: 429,
  usage_limit: 429,
  slot_exhausted: 429,
  timeout: 504,
}

/**
 * Routes that use credentials the daemon holds. Returns `true` when it
 * handled the request.
 *
 *   POST /providers/reload  hot-reload `providers.json` into the daemon env
 *                           (only vars not already set; never returns key material)
 *   POST /model/complete    one-shot model completion, same operation as the
 *                           `model_complete` MCP tool: no session, spends tokens
 *   /auth/logins…           log an account in without a terminal, see `logins.ts`
 *   /mcps/login…            connect an imported OAuth MCP server without a terminal, see `mcp-login.ts`
 */
export async function handleProviderCredentialRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  guards: ProviderCredentialGuards,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (await handleLoginRoutes(req, res, path, guards)) return true
  if (await handleMcpLoginRoutes(req, res, path, guards, { proxy: guards.mcpProxy })) return true

  if (path === "/providers/reload" && req.method === "POST") {
    if (guards.refuseToken()) return true
    try {
      json(200, { ok: true, providers: await injectProviderKeysIntoEnv(process.env) })
    } catch (err) {
      json(500, { error: "providers_reload_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  if (path === "/model/complete" && req.method === "POST") {
    if (guards.refuseWrite("/model/complete")) return true
    const result = await completeModel(await readJsonBody(req).catch(() => undefined))
    json(result.ok ? 200 : (MODEL_COMPLETE_STATUS[result.error] ?? 502), result)
    return true
  }

  return false
}
