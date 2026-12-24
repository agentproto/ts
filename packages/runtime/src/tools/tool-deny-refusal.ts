/**
 * The one explicit-refusal decision: whether a set of deny grants refuses a tool. A leaf module (it imports no gate), so both the
 * gate and the inherited-refusal code can use it without importing each other.
 */

import type { Grant } from "@agentproto/policy"

import { decide, type Decision } from "../permissions/permissions.js"

export interface ToolDenyRefusal {
  /** The qualified `<server>/<name>` that was refused. */
  tool: string
  rule: string
  /** Names the tool and the grant that refused it. */
  reason: string
}

let expandGrants: ((grants: readonly Grant[]) => readonly Grant[]) | undefined

/**
 * Installed once by the gateway: widens the grants that name a tool with dots to the exposed tools it stands for, so every
 * place that judges a refusal reads the same one (see `session-restrictions/dotted-names.ts`). Absent: grants are read as written.
 */
export function setGrantExpander(fn: ((grants: readonly Grant[]) => readonly Grant[]) | undefined): void {
  expandGrants = fn
}

/** The refusal for `tool` (a bare built-in name or `<server>/<name>`), or
 *  undefined when the grants admit it. Pure; reads the grants it is handed. */
export function toolDenyRefusal(
  grants: readonly Grant[] | undefined,
  tool: string,
  callerSessionId: string | undefined,
): ToolDenyRefusal | undefined {
  if (!grants || grants.length === 0) return undefined
  const decision: Decision = decide(
    callerSessionId
      ? { kind: "session", session: { id: callerSessionId } }
      : { kind: "operator", via: "anonymous-local" },
    "tool.invoke",
    { kind: "tool", name: tool },
    { policy: { inputs: [{ default: "allow", grants: [...(expandGrants ? expandGrants(grants) : grants)] }] } },
  )
  if (decision.allow) return undefined
  return {
    tool: decision.resourceId ?? tool,
    rule: decision.rule,
    reason: decision.reason,
  }
}
