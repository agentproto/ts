import { type IncomingMessage, type ServerResponse } from "node:http"
import {
  LoginOperationError,
  loginOperations,
  type LoginOperationErrorCode,
  type LoginOperations,
} from "@agentproto/auth"
import { readBoundedJson } from "../http-request-body.js"
import type { ProviderCredentialGuards } from "./provider-credentials.js"

const STATUS: Readonly<Record<LoginOperationErrorCode, number>> = {
  unknown_target: 404,
  not_found: 404,
  invalid_target: 400,
  headless_unsupported: 422,
  login_exists: 409,
  login_in_progress: 409,
  too_many_logins: 429,
  input_not_expected: 409,
  invalid_input: 400,
}

/**
 * Log an account in on this machine without a terminal: the daemon runs the
 * vendor's own login CLI and the client polls the operation. Returns `true`
 * when it handled the request.
 *
 *   GET    /auth/logins        → { logins }
 *   POST   /auth/logins        { target, codexHome?, replace? } → 202 { login }
 *   GET    /auth/logins/:id    → { login }
 *   DELETE /auth/logins/:id    → { login }  (stop waiting)
 *   POST   /auth/logins/:id/input  { text } → { login }  (the code the page gave)
 *
 * `target` is an auth profile id or a parent (`codex`, …). `login.prompt` holds
 * the link and one-time code while the person has to act: whoever reads or
 * starts one could have this machine work on an account the operator did not
 * choose. So every call, reads included, needs the daemon token itself (an
 * allowed browser `Origin` is not enough: any local dev server has one),
 * sessions are refused, and every response is `no-store`.
 */
export async function handleLoginRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  guards: ProviderCredentialGuards,
  operations: LoginOperations = loginOperations,
): Promise<boolean> {
  const match = /^\/auth\/logins(?:\/([^/]+)(\/input)?)?$/.exec(path)
  if (!match) return false
  const id = match[1]
  const isInput = match[2] !== undefined
  const json = (status: number, body: unknown): true => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify(body))
    return true
  }

  if (req.method === "GET" ? guards.refuseToken() : guards.refuseWrite("/auth/logins")) return true
  if (!guards.presentsDaemonToken()) {
    return json(401, { error: "daemon_token_required", message: "logins need the daemon token itself; an allowed browser origin is not enough" })
  }
  if (guards.isSessionPrincipal()) {
    return json(403, { error: "operator_only", message: "logins are reserved to the operator; this call came from a session" })
  }

  try {
    if (id === undefined && req.method === "GET") return json(200, { logins: operations.list() })
    if (id === undefined && req.method === "POST") {
      const body = (await readBoundedJson(req, 16 * 1024).catch(() => null)) as Record<string, unknown> | null
      const { target, codexHome, replace } = body ?? {}
      if (typeof target !== "string" || target === "" || (codexHome !== undefined && typeof codexHome !== "string")) {
        return json(400, {
          error: "invalid_body",
          message: "body must be { target: string, codexHome?: string, replace?: boolean }",
        })
      }
      const login = await operations.start(target, {
        ...(codexHome !== undefined ? { codexHome } : {}),
        replace: replace === true,
      })
      return json(202, { login })
    }
    if (isInput) {
      if (req.method !== "POST") return json(405, { error: "method_not_allowed" })
      const { text } = ((await readBoundedJson(req, 16 * 1024).catch(() => null)) ?? {}) as { text?: unknown }
      if (typeof text !== "string") return json(400, { error: "invalid_body", message: "body must be { text: string }" })
      return json(200, { login: await operations.submit(id!, text) })
    }
    if (id !== undefined && req.method === "GET") return json(200, { login: operations.get(id) })
    if (id !== undefined && req.method === "DELETE") return json(200, { login: operations.cancel(id) })
    return json(405, { error: "method_not_allowed" })
  } catch (err) {
    if (err instanceof LoginOperationError) {
      return json(STATUS[err.code], {
        error: err.code,
        message: err.message,
        ...(err.operationId !== undefined ? { loginId: err.operationId } : {}),
      })
    }
    return json(500, { error: "login_failed", message: "the login could not be started" })
  }
}
