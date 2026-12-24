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
              const refusal = toolDenyRefusal(grants, name, callerSessionId)
              const action = actionGate?.decide({
                site: "native",
                tool: `agentproto/${name}`,
                callerSessionId,
                grantRefusal: refusal?.reason,
                readOnlyHint,
              })
              const own = (): unknown => {
                if (refusal) return toolDeniedResult(refusal)
                if (action?.verdict === "deny") {
                  return toolDeniedResult({ tool: `agentproto/${name}`, rule: "unclassified-action", reason: action.reason ?? "unclassified action" })
                }
                return (handler as (...a: unknown[]) => unknown)(...args)
              }
              // The tools that ask for, wait on and answer approvals are never held by a rule (`call-gate/exempt.ts`).
              const gate = installedCallGate()
              // An explicit refusal (AIP-38 grant, action-gate `deny`) keeps exactly its own answer, before any rule is read: nothing lifts it.
              if (gate === undefined || isAnswerTool(name) || refusal || action?.verdict === "deny") return own()
              const input = typeof args[0] === "object" && args[0] !== null && !Array.isArray(args[0]) ? (args[0] as Record<string, unknown>) : undefined
              const call: GateCall = {
                site: "daemon", target: nativeTarget(name), payload: { tool: name, args: input ?? null },
                // The host writes `auto` for its own tools: only a rule that names one changes it, and `"*": ask` does not.
                declaredDefault: "auto",
                // A created tool is always asked: the agent wrote it, the name does not tell what it does. A rule may only refuse it.
                ...(name === "created_tool_call" ? { hardenOnly: true as const } : {}),
                ...(callerSessionId !== undefined ? { sessionId: callerSessionId } : {}),
                ...(input !== undefined ? { input } : {}),
              }
              return gate.check(call).then(async g => {
                if (g.kind === "refuse") return refusalResult(g.refusal)
                if (g.kind === "approved") {
                  try {
                    gate.consume(g.id, callerSessionId, call.payload)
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
