/**
 * Call-time gate for the tool deny grants a session carries from its AGENT
 * manifest (`SessionDescriptor.toolDenyGrants`, see `spawn-agent-manifest.ts`).
 *
 * The grants are composed as one policy `{ default: "allow", grants: denyGrants }`, so the
 * only way a call is refused is an explicit deny (or grants that cannot be
 * read): a session is never switched to AIP-38 default deny. The decision is
 * `decide("tool.invoke")`, the same engine as every other grant check.
 *
 * Two dispatch sites use it: `withToolDenyGate` wraps the handlers of the
 * built-ins (`agentproto/<name>`) on the `/mcp` server a session reaches, and
 * `createImportedCallGuard` calls `toolDenyRefusal` for `<server>/<name>`. A
 * caller with no grants is never evaluated, so nothing changes for it.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { Grant } from "@agentproto/policy"

import type { ActionGate } from "../permissions/action-gate.js"
import { decide, type Decision } from "../permissions/permissions.js"
import { toolListsAdmit, type ToolLists } from "./tool-subset.js"
import { isAnswerTool, installedCallGate, logPass, refusalResult, type GateCall } from "../approvals/call-gate/index.js"
import { nativeTarget } from "../permissions/target-id.js"
import { grantsForCall, type InheritedRefusals } from "./inherit-deny.js"
export { denyGrantsWithInherited, inheritedFor } from "./inherit-deny.js"

export interface ToolDenyRefusal {
  /** The qualified `<server>/<name>` that was refused. */
  tool: string
  rule: string
  /** Names the tool and the grant that refused it. */
  reason: string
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
    { policy: { inputs: [{ default: "allow", grants: [...grants] }] } },
  )
  if (decision.allow) return undefined
  return {
    tool: decision.resourceId ?? tool,
    rule: decision.rule,
    reason: decision.reason,
  }
}

/**
 * Why the `/mcp` gateway would refuse `name` for this caller, or undefined when
 * it admits it: the caller's deny grants ({@link toolDenyRefusal}, what
 * `withToolDenyGate` applies), then the mount's `?denyTools=` / `?allowTools=`
 * ({@link toolListsAdmit}, what `withToolExclusion` / `withToolSubset` apply).
 * For a surface that dispatches a gateway tool without registering it on a
 * wrapped server, so it refuses exactly what `/mcp` would.
 */
export function gatewayToolRefusal(
  name: string,
  gate: ToolLists & { readonly denyGrants?: readonly Grant[] | undefined; readonly callerSessionId?: string | undefined },
): string | undefined {
  const denied = toolDenyRefusal(gate.denyGrants, name, gate.callerSessionId)
  if (denied) return `is denied for this session: ${denied.reason}`
  if (!toolListsAdmit(name, gate)) return `is not available on this mount (denyTools/allowTools filter).`
  return undefined
}

/** The typed MCP error a refused built-in call returns. */
export function toolDeniedResult(refusal: ToolDenyRefusal): {
  isError: true
  content: Array<{ type: "text"; text: string }>
} {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: "tool_denied", ...refusal }) }],
  }
}

/** `readOnlyHint: true` among the registration arguments, whichever overload carries it:
 *  `registerTool(name, { annotations })` or `tool(name, ..., annotations, cb)`. */
export function readOnlyHintOf(args: readonly unknown[]): boolean | undefined {
  for (const arg of args) {
    if (typeof arg !== "object" || arg === null) continue
    const a = arg as { readOnlyHint?: unknown; annotations?: { readOnlyHint?: unknown } }
    if (typeof a.readOnlyHint === "boolean") return a.readOnlyHint
    if (typeof a.annotations?.readOnlyHint === "boolean") return a.annotations.readOnlyHint
  }
  return undefined
}

/** What the gate said: a refusal to hand back as the call's answer, or undefined when the call may run. */
export type GateAnswer = ReturnType<typeof toolDeniedResult> | undefined

/**
 * The one decision a call of a built-in tool meets for a session: its explicit refusals, the action gate when one is given, then the
 * written rules (asked and held when a rule says ask). Undefined means the call may run. The `/mcp` wrapper and a workflow's tool
 * step use this same function, so a step is judged exactly as the session calling the tool itself would be.
 */
export function gateDaemonCall(input: {
  name: string
  input?: Record<string, unknown> | undefined
  grants: readonly Grant[] | undefined
  /** The session the rules look for; none means an unidentified caller. */
  sessionId: string | undefined
  /** The session the refusals were written for (differs from `sessionId` only when that session is gone). */
  grantsSessionId?: string | undefined
  actionGate?: ActionGate | undefined
  readOnlyHint?: boolean | undefined
}): GateAnswer | Promise<GateAnswer> {
  const { name, grants, sessionId, actionGate, readOnlyHint } = input
  const refusal = toolDenyRefusal(grants, name, input.grantsSessionId ?? sessionId)
  const action = actionGate?.decide({
    site: "native",
    tool: `agentproto/${name}`,
    callerSessionId: sessionId,
    grantRefusal: refusal?.reason,
    readOnlyHint,
  })
  const own = (): GateAnswer => {
    if (refusal) return toolDeniedResult(refusal)
    if (action?.verdict === "deny") {
      return toolDeniedResult({ tool: `agentproto/${name}`, rule: "unclassified-action", reason: action.reason ?? "unclassified action" })
    }
    return undefined
  }
  // The tools that ask for, wait on and answer approvals are never held by a rule (`call-gate/exempt.ts`).
  const gate = installedCallGate()
  // An explicit refusal (AIP-38 grant, action-gate `deny`) keeps exactly its own answer, before any rule is read: nothing lifts it.
  if (gate === undefined || isAnswerTool(name) || refusal || action?.verdict === "deny") return own()
  const args = input.input
  const call: GateCall = {
    site: "daemon", target: nativeTarget(name), payload: { tool: name, args: args ?? null },
    // The host writes `auto` for its own tools: only a rule that names one changes it, and `"*": ask` does not.
    declaredDefault: "auto",
    // A created tool is always asked: the agent wrote it, the name does not tell what it does. A rule may only refuse it.
    ...(name === "created_tool_call" ? { hardenOnly: true as const } : {}),
    ...(sessionId !== undefined ? { sessionId } : input.grantsSessionId !== undefined ? { unidentified: input.grantsSessionId } : {}),
    ...(args !== undefined ? { input: args } : {}),
  }
  return gate.check(call).then(async (g): Promise<GateAnswer> => {
    if (g.kind === "refuse") return refusalResult(g.refusal)
    if (g.kind === "approved") {
      try {
        gate.consume(g.id, sessionId ?? call.unidentified, call.payload)
      } catch (err) {
        return toolDeniedResult({ tool: `agentproto/${name}`, rule: "approvals.rules", reason: `the approval could not be used (${err instanceof Error ? err.message : String(err)})` })
      }
      return own()
    }
    if (g.kind === "pass") {
      logPass(undefined, call.target, g)
      if (action?.verdict !== "ask") return own()
    }
    if (g.kind === "ask") {
      const held = await gate.hold(call, g)
      if (!held.allow) return toolDeniedResult({ tool: `agentproto/${name}`, rule: g.open.facts.policyRuleId ?? "approvals.rules", reason: held.reason })
    }
    return own()
  })
}

/**
 * Wrap every handler registered through `server.tool()` / `registerTool()` so
 * a denied call returns {@link toolDeniedResult} instead of running. Tools are
 * still registered and listed; only the call is refused. Both SDK entry points
 * are covered (see `tool-subset.ts`); the handler is the last argument of each
 * overload, and the registration's return value passes through untouched.
 */
export function withToolDenyGate(
  server: McpServer,
  grants: readonly Grant[],
  callerSessionId: string | undefined,
  actionGate?: ActionGate,
  /** What the session inherits from the sessions that launched it (read at each call, see inherit-deny.ts). */
  inherited?: InheritedRefusals,
): McpServer {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool" || prop === "registerTool") {
        return (name: string, ...rest: unknown[]): unknown => {
          const last = rest.length - 1
          const handler = rest[last]
          const readOnlyHint = readOnlyHintOf(rest.slice(0, last))
          if (typeof handler === "function") {
            rest[last] = (...args: unknown[]): unknown => {
              const input = typeof args[0] === "object" && args[0] !== null && !Array.isArray(args[0]) ? (args[0] as Record<string, unknown>) : undefined
              const run = (): unknown => (handler as (...a: unknown[]) => unknown)(...args)
              // A session that inherits nothing (the usual case) is judged exactly as before, with no await.
              if (inherited !== undefined && inherited.grants().length > 0) {
                return grantsForCall({ own: grants, inherited, tool: name, sessionId: callerSessionId }).then(g => {
                  const a = gateDaemonCall({ name, input, grants: g, sessionId: callerSessionId, actionGate, readOnlyHint })
                  return Promise.resolve(a).then(r => (r === undefined ? run() : r))
                })
              }
              const answer = gateDaemonCall({ name, input, grants, sessionId: callerSessionId, actionGate, readOnlyHint })
              if (answer instanceof Promise) return answer.then(a => (a === undefined ? run() : a))
              return answer === undefined ? run() : answer
            }
          }
          return (target[prop] as unknown as (n: string, ...r: unknown[]) => unknown).call(target, name, ...rest)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/** Reserved-act observation on a server's registrations (operator credential PR). */
export { withReservedActCounting } from "../operator-proof/reserved-acts.js"
