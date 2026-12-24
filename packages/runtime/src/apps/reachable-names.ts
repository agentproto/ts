/**
 * The names an explicit refusal may use for an app tool: its exposed MCP name when it has one (`<prefix>_<name>`; then only that name
 * counts, so a session refused the general door alone is not refused a tool it may call by name), otherwise the general door
 * (`app_tool_call`) and the tool's own target and id. One list for every place that judges an app tool for a refusal.
 */

import { normalizeToolId } from "@agentproto/driver"
import { exposedToolName } from "@agentproto/app"
import { appToolModeTarget } from "../tool-mode/index.js"

export function reachableNames(
  installed: { exposes?: { prefix?: string; tools?: readonly { id: string }[] } } | undefined,
  toolId: string,
  appId: string,
): string[] {
  const prefix = installed?.exposes?.prefix
  const named = prefix === undefined ? [] : (installed?.exposes?.tools ?? []).flatMap(entry => {
    try { return normalizeToolId(entry.id) === toolId ? [exposedToolName(prefix, entry as never)] : [] } catch { return [] }
  })
  return named.length > 0 ? named : ["app_tool_call", appToolModeTarget(appId, toolId), toolId]
}
