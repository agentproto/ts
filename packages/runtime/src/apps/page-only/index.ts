/**
 * Tools an app reserves to its own page (`ui.pageTools`). Every door that runs
 * an app tool asks here first; the answer is "refused" unless the door itself
 * set `pageCall`, which only the page's HTTP route does, and only when the
 * request names no session. A tool listed here stays reserved even if a
 * hand-written record also lists it in `ui.tools`, `exposes.tools` or
 * `ui.toolScope`.
 */

import { loadAppHandle } from "@agentproto/app"
import { normalizeToolId } from "@agentproto/driver"
import { APP_UI_DISCOVERY_TOOLS } from "@agentproto/app-client/runner-select"
import type { IncomingMessage } from "node:http"
import { SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { CALLER_SESSION_ID_HEADER } from "../../sessions/env.js"
import { APP_OPERATOR_HEADER } from "../app-operator.js"
import type { InstalledApp } from "../registry.js"

type WithPageTools = Pick<InstalledApp, "ui" | "exposes"> | undefined

const keys = (id: string): string[] => [id, id.trim(), normalizeToolId(id)]

/** The ids the app reserves to its page. */
export function pageOnlyIds(installed: WithPageTools): ReadonlySet<string> {
  return new Set((installed?.ui?.pageTools ?? []).flatMap(keys))
}

/** Includes the runner-picker reads and the tools reserved to this app's own page. */
export function appUiToolAllowlist(declared: readonly string[], installed: WithPageTools, pageCall?: boolean): readonly string[] {
  return [...declared, ...APP_UI_DISCOVERY_TOOLS, ...(pageCall ? pageOnlyIds(installed) : [])]
}

/** True when `tool` (as received, or normalised like a driver id) is reserved to the page of `installed`. */
export function isPageOnly(installed: WithPageTools, tool: string): boolean {
  const ids = pageOnlyIds(installed)
  return ids.size > 0 && keys(tool).some(k => ids.has(k))
}

/** The refusal text, or undefined when the call may go on. `pageCall` is true only on the page's own route. */
export function pageOnlyRefusal(
  installed: (WithPageTools & { appId?: string }) | undefined,
  tool: string,
  pageCall: boolean | undefined,
): string | undefined {
  if (pageCall === true || !isPageOnly(installed, tool)) return undefined
  return `app_tool_call: tool "${tool}" of app "${installed?.appId ?? ""}" is reserved to the app's own page; a session cannot call it.`
}

/** An installed record as an agent may see it: the page-only list is left out. */
export function withoutPageTools<T extends { ui?: object | undefined }>(app: T): T {
  const ui = app.ui as { pageTools?: unknown } | undefined
  if (ui === undefined || ui.pageTools === undefined) return app
  const { pageTools: _omit, ...rest } = ui
  return { ...app, ui: rest }
}

/** The ids reserved to the page of the app at `dir`: its installed record and its APP.md, whichever names one. */
export async function pageOnlyIdsAt(dir: string, installed: WithPageTools): Promise<ReadonlySet<string>> {
  const ids = new Set(pageOnlyIds(installed))
  try {
    for (const id of (await loadAppHandle(dir)).ui?.pageTools ?? []) for (const k of keys(id)) ids.add(k)
  } catch { /* an app that does not load keeps what its record names */ }
  return ids
}

const SESSION_HEADERS = [SESSION_TOKEN_HEADER, CALLER_SESSION_ID_HEADER, "x-agentproto-claude-session", APP_OPERATOR_HEADER]

/** True when the request carries no sign of a session: no session header, no operator grant, no session in the URL. */
export function namesNoSession(req: IncomingMessage): boolean {
  if (SESSION_HEADERS.some(h => req.headers[h] !== undefined)) return false
  return !/callerSessionId/i.test(req.url ?? "")
}

/** Why `pageTools` may not name one of the daemon's own tools, or undefined. */
export function pageToolsDaemonProblem(pageTools: readonly string[] | undefined, daemonToolNames: Iterable<string>): string | undefined {
  const daemon = new Set(daemonToolNames)
  const clash = (pageTools ?? []).find(id => keys(id).some(k => daemon.has(k)))
  return clash === undefined ? undefined : `ui.pageTools entry '${clash}' is a daemon tool; a page-only tool is one the app bundles itself.`
}
