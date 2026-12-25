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

/** What one gateway installs: the sessions it owns, and how it widens a grant that names a tool with dots. */
interface GrantExpander {
  /** Whether `sessionId` is one of the sessions of the gateway that installed this expander. */
  readonly owns: (sessionId: string) => boolean
  readonly expand: (grants: readonly Grant[]) => readonly Grant[]
}

const expanders = new Set<GrantExpander>()

/**
 * Installed by a gateway: widens the grants that name a tool with dots to the exposed tools it stands for, so every place
 * that judges a refusal reads the same one (see `session-restrictions/dotted-names.ts`). Each gateway adds its own, and a
 * refusal for a session is widened by the expander of the gateway that owns the session, with that gateway's apps only; a
 * session no gateway owns (one that is gone, still starting, or none) is widened by every installed expander, and the
 * grants it gets are the union: refusing more is the safe side, and a gateway that is gone gives back the grants as written.
 * Returns the function that removes it. None installed: grants are read as written.
 */
export function addGrantExpander(expander: GrantExpander): () => void {
  expanders.add(expander)
  return () => void expanders.delete(expander)
}

/** For tests: forget every installed expander. */
export function resetGrantExpanders(): void {
  expanders.clear()
}

function expandedGrants(grants: readonly Grant[], sessionId: string | undefined): readonly Grant[] {
  // A copy: an expander whose gateway is gone removes itself while it is asked.
  const installed = [...expanders]
  const owner = sessionId === undefined ? undefined : installed.find(e => e.owns(sessionId))
  if (owner !== undefined) return owner.expand(grants)
  const extra: Grant[] = []
  for (const e of installed) {
    const out = e.expand(grants)
    if (out !== grants) extra.push(...out.filter(g => !grants.includes(g)))
  }
  return extra.length === 0 ? grants : [...grants, ...extra]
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
    { policy: { inputs: [{ default: "allow", grants: [...expandedGrants(grants, callerSessionId)] }] } },
  )
  if (decision.allow) return undefined
  return {
    tool: decision.resourceId ?? tool,
    rule: decision.rule,
    reason: decision.reason,
  }
}
