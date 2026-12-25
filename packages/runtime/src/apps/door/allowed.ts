/**
 * What the session of an app may call through its access. A closed list: a tool that is new, imported or simply not named here is
 * refused. Nothing in it writes outside the app's directories, starts another program unconfined, or reaches another app. Two of them
 * go further than those directories: `message_parent` writes to the session that started this one, which may belong to no app, and
 * `fetch_page` reads the internet.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { withToolSubset } from "../../tools/tool-subset.js"
import { APP_DOORS, sameApp } from "../isolated/reach.js"

export const APP_SESSION_TOOLS: ReadonlySet<string> = new Set([
  "file_read", "file_write", "file_info", "file_delete", "directory_create", "directory_list",
  "command_execute", "tool_job_get", "tool_job_cancel",
  "app_data_list", "app_data_read", "app_data_write", "app_state_get", "app_state_list", "app_artifact_get", "app_skill_get",
  "fetch_page", "message_parent", "tool_help",
])

/** Why the session of app `appId` may not make this call through its access, or undefined. */
export function doorCallRefusal(appId: string, tool: string, args: unknown): string | undefined {
  // The name is the caller's text, and ends up in the daemon's log.
  if (!APP_SESSION_TOOLS.has(tool)) return `${JSON.stringify(tool.slice(0, 100))} is not open to a session of app '${appId}'`
  const door = APP_DOORS[tool]
  if (door === undefined || "public" in door) return undefined
  const named = door.apps(args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {})
  return named.every(id => sameApp(id, appId)) ? undefined : `a session of app '${appId}' only reaches that app`
}

/** Whether the call being served came through the access of an app's session. */
export const cameThroughDoor = (): boolean => currentCallerProof()?.kind === "app"

/** The zones of a command such a call runs: no address of this machine is open to it, not even the access. */
export const closedForDoor = <Z extends object>(zones: Z): Z & { localPorts?: number[] } => (cameThroughDoor() ? { ...zones, localPorts: [] } : zones)

/**
 * The server built for a request that came through an app's access: only the tools of the list are registered, and no resource or
 * prompt. Any other request: the server as it is.
 */
export function withDoorTools(server: McpServer): McpServer {
  if (!cameThroughDoor()) return server
  return new Proxy(withToolSubset(server, APP_SESSION_TOOLS), {
    get(target, prop, receiver) {
      if (prop === "resource" || prop === "registerResource" || prop === "prompt" || prop === "registerPrompt") return (): undefined => undefined
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
