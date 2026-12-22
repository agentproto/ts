import type { IncomingMessage, ServerResponse } from "node:http"
import { APP_OPERATOR_HEADER, appOperatorEnabled, resolveAppOperator } from "../../apps/app-operator.js"
import { isSameOriginRequest } from "../../apps/link-gate.js"

function verifiedOperator(req: IncomingMessage, appId: string, local: boolean, sessionRunning: (id: string) => boolean) {
  if (!local || !isSameOriginRequest(req)) return undefined
  const grant = resolveAppOperator(appId, req.headers[APP_OPERATOR_HEADER])
  return grant && sessionRunning(grant.sessionId) ? grant : undefined
}

export function handleAppOperatorSession(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  installedAppId: (id: string) => string,
  local: boolean,
  sessionRunning: (id: string) => boolean,
): boolean {
  if (req.method !== "POST") return false
  const match = path.match(/^\/apps\/(.+)\/operator-session$/)
  if (!match) return false
  const appId = installedAppId(decodeURIComponent(match[1]!))
  const authenticated = verifiedOperator(req, appId, local, sessionRunning) !== undefined
  res.writeHead(authenticated ? 200 : 403, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify({ authenticated }))
  return true
}

/** Scoped device and link callers never gain a separate session's authority.
 * Operator-enabled apps only accept the caller and tool lists in the grant. */
export function resolveAppUiCaller(
  req: IncomingMessage,
  appId: string,
  local: boolean,
  sessionRunning: (id: string) => boolean,
  scoped: boolean,
  legacyCaller: (req: IncomingMessage) => string | undefined,
  parseToolList: (url: string, key: "allowTools" | "denyTools") => ReadonlySet<string> | undefined,
) {
  const requiresOperator = appOperatorEnabled(appId)
  const operator = requiresOperator && !scoped ? verifiedOperator(req, appId, local, sessionRunning) : undefined
  const callerId = scoped ? undefined : requiresOperator ? operator?.sessionId : legacyCaller(req)
  return {
    callerId,
    anonymousOperator: requiresOperator && !scoped && !operator
      ? req.headers[APP_OPERATOR_HEADER] === undefined ? "read" as const : "refuse" as const
      : undefined,
    toolLists: {
      allowTools: operator ? operator.allowTools : parseToolList(req.url ?? "", "allowTools"),
      denyTools: operator ? operator.denyTools : parseToolList(req.url ?? "", "denyTools"),
    },
  }
}
