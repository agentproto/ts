/**
 * The `callAppTool` bridge method posts to its OWN app's route and names the
 * target in the query: `POST /apps/:originApp/tool-call?crossApp=<targetApp>`.
 * `crossAppCallRoute` turns that into the app every gate of the route is then
 * evaluated for (the target, never the origin), so the call meets exactly what
 * a direct `POST /apps/:targetApp/tool-call` meets. `crossAppCallRefusal`
 * decides, server-side, whether the declared origin may make the call at all.
 *
 * The origin is the app of the route, declared and not proven: see
 * `apps/cross-app/decide.ts`.
 */

import type { IncomingMessage } from "node:http"
import { presentsAppLinkSession } from "../../apps/link-gate.js"
import { decideCrossAppCall, type CrossAppRefusalCode } from "../../apps/cross-app/decide.js"
import { journalCrossAppCall } from "../../apps/cross-app/journal.js"
import type { AppRegistry } from "../../apps/registry.js"
import { extractDeviceToken } from "../../devices/access.js"

export interface CrossAppCall {
  /** The app of the route the page posted to. */
  readonly originAppId: string
  /** The app the call is aimed at. */
  readonly targetAppId: string
  /** A link-session or device token rode on the request: always refused. */
  readonly tokenPresented: boolean
}

/** The app the route's gates are evaluated for, and the cross-app call when the query names one. */
export function crossAppCallRoute(
  req: IncomingMessage,
  requestedAppId: string,
  servedAppId: (appId: string) => string,
  keyPath?: string,
): { routeAppId: string; crossCall: CrossAppCall | undefined } {
  const originAppId = servedAppId(requestedAppId)
  let named: string | null = null
  try {
    named = new URL(req.url ?? "", "http://daemon.invalid").searchParams.get("crossApp")
  } catch {
    named = null
  }
  if (named === null || named === "") return { routeAppId: originAppId, crossCall: undefined }
  const targetAppId = servedAppId(named)
  return {
    routeAppId: targetAppId,
    crossCall: {
      originAppId,
      targetAppId,
      tokenPresented: presentsAppLinkSession(req, keyPath) || extractDeviceToken(req) !== undefined,
    },
  }
}

/** Why this cross-app call is refused (journaled), or undefined when it may go on. */
export function crossAppCallRefusal(
  appRegistry: AppRegistry,
  call: CrossAppCall,
  tool: string,
  canKeepApproval = false,
): { code: CrossAppRefusalCode; message: string } | undefined {
  let refusal: { code: CrossAppRefusalCode; message: string } | undefined
  if (call.tokenPresented) {
    refusal = {
      code: "link_or_device_token",
      message: "a link-session or device token opens only its own app; it cannot make a cross-app call.",
    }
  } else {
    const decision = decideCrossAppCall(appRegistry, call.originAppId, call.targetAppId, tool, canKeepApproval)
    if (!decision.ok) refusal = { code: decision.code, message: decision.message }
  }
  if (refusal) {
    journalCrossAppCall({ originRouteApp: call.originAppId, targetApp: call.targetAppId, tool, result: `refused:${refusal.code}` })
  }
  return refusal
}
