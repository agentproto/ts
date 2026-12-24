/**
 * The names an explicit refusal may use for an app tool: its exposed MCP name when it has one (`<prefix>_<name>`; then only that name
 * counts, so a session refused the general door alone is not refused a tool it may call by name), otherwise the general door
 * (`app_tool_call`) and the tool's own target and id. One list for every place that judges an app tool for a refusal.
 */

import { normalizeToolId } from "@agentproto/driver"
import { exposedToolName } from "@agentproto/app"
import { appToolModeTarget } from "../tool-mode/index.js"

/** The exposed MCP names an installed app gives a tool (an imported tool is listed by its `imported:<alias>/<tool>` id); none when it exposes it under no name. */
export function exposedNamesOf(
  installed: { exposes?: { prefix?: string; tools?: readonly { id: string }[] } } | undefined,
  toolId: string,
): string[] {
  const prefix = installed?.exposes?.prefix
  if (prefix === undefined) return []
  return (installed?.exposes?.tools ?? []).flatMap(entry => {
    try { return entry.id === toolId || normalizeToolId(entry.id) === toolId ? [exposedToolName(prefix, entry as never)] : [] } catch { return [] }
  })
}

export function reachableNames(
  installed: { exposes?: { prefix?: string; tools?: readonly { id: string }[] } } | undefined,
  toolId: string,
  appId: string,
): string[] {
  const named = exposedNamesOf(installed, toolId)
  return named.length > 0 ? named : ["app_tool_call", appToolModeTarget(appId, toolId), toolId]
}
