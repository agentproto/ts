import { exposedToolName, type AppExposedTool } from "@agentproto/app"
import { gatewayToolRefusal } from "../tools/tool-deny-gate.js"
import { grantsOfCaller } from "../tools/inherit-deny.js"
import { exposedToolVisible, type ExposedToolCaller, type ExposedToolsMode } from "../tools/exposed-tools-policy.js"
import type { ToolLists } from "../tools/tool-subset.js"
import type { InstalledApp } from "./registry.js"

/**
 * Why the HTTP twin refuses this `exposes.tools` call, or undefined when it may
 * run. Same rules as the gateway: its deny grants and deny/allow lists
 * (`gatewayToolRefusal`, any access class), then its visibility rule
 * (`exposedToolVisible`); a `write` or `approve` tool also needs a caller
 * session, so an anonymous request only ever reaches `read` tools.
 */
export function exposedCallRefusal(
  installed: InstalledApp,
  entry: AppExposedTool,
  mode: ExposedToolsMode,
  caller: ExposedToolCaller | undefined,
  toolLists: ToolLists | undefined,
): string | undefined {
  if (entry.access !== "read" && caller?.sessionId === undefined) {
    return `is exposed as access: ${entry.access}, which needs a caller session; none was given.`
  }
  let name: string
  try {
    name = exposedToolName(installed.exposes?.prefix ?? "", entry)
  } catch (err) {
    return `has no MCP name: ${err instanceof Error ? err.message : String(err)}`
  }
  const gateRefusal = gatewayToolRefusal(name, {
    ...toolLists,
    denyGrants: grantsOfCaller(caller, name, caller?.sessionId),
    callerSessionId: caller?.sessionId,
  })
  if (gateRefusal !== undefined) return `("${name}") ${gateRefusal}`
  if (exposedToolVisible(mode, { appId: installed.appId, entry, name }, caller)) return undefined
  return entry.access === "read"
    ? `is exposed as access: read, which defaults.apps.exposedTools "${mode}" does not allow.`
    : `is exposed as access: ${entry.access}; the caller's AGENT.md does not opt in to "${name}" and its app's requires.apps does not grant it.`
}
