import type { IncomingMessage, ServerResponse } from "node:http"

export { handleAppDeviceGrant, refuseUnusableDeviceToken } from "./app-device-grant.js"
import { APP_OPERATOR_HEADER, appOperatorEnabled, resolveAppOperator } from "../../apps/app-operator.js"
import { isSameOriginRequest } from "../../apps/link-gate.js"
import type { ToolLists } from "../../tools/tool-subset.js"
import { effectiveToolLists } from "../../tools/session-restrictions/restrictions.js"
import { resolveDottedNames, resolveDottedRecord, type ExposingApp } from "../../tools/session-restrictions/dotted-names.js"
import type { SessionToolRestrictions } from "../../tools/session-restrictions/types.js"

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
  restrictionsOf?: (sessionId: string) => SessionToolRestrictions | undefined,
  /** The session a verified token proved, as `/mcp` also reads it. */
  credentialSessionId?: string,
  /** The installed apps, to resolve a tool name written with dots in a list to the exposed tool it stands for (as `/mcp` does at mount). */
  exposedApps?: () => readonly ExposingApp[],
) {
  const requiresOperator = appOperatorEnabled(appId)
  const operator = requiresOperator && !scoped ? verifiedOperator(req, appId, local, sessionRunning) : undefined
  const callerId = scoped ? undefined : requiresOperator ? operator?.sessionId : legacyCaller(req)
  const sessionIds = scoped ? [] : [...new Set([callerId, credentialSessionId].filter((id): id is string => id !== undefined))]
  const apps = exposedApps ?? (() => [])
  const recorded = sessionIds.map(id => restrictionsOf?.(id)).filter((r): r is SessionToolRestrictions => r !== undefined).map(r => resolveDottedRecord(r, apps))
  const lists = {
    allowTools: resolveDottedNames(operator ? operator.allowTools : parseToolList(req.url ?? "", "allowTools"), apps, "allow"),
    denyTools: resolveDottedNames(operator ? operator.denyTools : parseToolList(req.url ?? "", "denyTools"), apps, "deny"),
  }
  return {
    callerId,
    anonymousOperator: requiresOperator && !scoped && !operator
      ? req.headers[APP_OPERATOR_HEADER] === undefined ? "read" as const : "refuse" as const
      : undefined,
    // What the session itself was restricted to at spawn narrows the request's lists.
    // Denials hold on every tool of the route, the allowlist on `exposes.tools`; the profile is not applied here.
    toolLists: recorded.reduce<ToolLists>((acc, r) => effectiveToolLists(acc, r, { profile: false }), lists),
  }
}
