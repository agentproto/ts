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
import { nativeApprovalMode, needsNativeApproval, nativePayloadOf, recordNativeApproval, type NativeApprovalEntry } from "../approvals/native-approval/index.js"
import { grantsForCall, readInheritedNow, type InheritedRefusals } from "./inherit-deny.js"
import { toolDenyRefusal, type ToolDenyRefusal } from "./tool-deny-refusal.js"
import { APP_SESSION_RULE, appSessionRefusal } from "../apps/session-refusals/refusal.js"
export { denyGrantsWithInherited, inheritedFor } from "./inherit-deny.js"

export { toolDenyRefusal, type ToolDenyRefusal } from "./tool-deny-refusal.js"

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

/** What the session of an app may never ask, whatever its grants and the written rules say. */
function refusedToAppSession(name: string, input: Record<string, unknown> | undefined, sessionId: string | undefined, carried: string | undefined): ToolDenyRefusal | undefined {
  const reason = appSessionRefusal(sessionId, name, input, carried)
  return reason === undefined ? undefined : { tool: `agentproto/${name}`, rule: APP_SESSION_RULE, reason }
}

/** What the gate said: a refusal to hand back as the call's answer, or undefined when the call may run. */
export type GateAnswer = ReturnType<typeof toolDeniedResult> | undefined

/** The answer of a call of a tool declared `approve` that no person let through: `approval_required`, a refusal on every surface. */
export function nativeApprovalRefused(name: string, reason: string): NonNullable<GateAnswer> {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: "approval_required", tool: `agentproto/${name}`, rule: "native.approval", reason }) }],
  }
}

/**
 * What the declared approval of `name` does to this call: nothing (`none`), a line in the log (`observe`), or a person asked (`enforce`).
 * The tools that ask for, wait on and answer approvals (`call-gate/exempt.ts`) are never held, on any entry: declaring one `approve`
 * would make answering an approval wait for another one.
 */
function nativeStep(name: string, askedHere: boolean | undefined): "none" | "observe" | "enforce" {
  if (askedHere === false || isAnswerTool(name) || !needsNativeApproval(name)) return "none"
  return nativeApprovalMode()
}

/**
 * The declared approval alone, for a caller the written rules are not read for here: a call with no session (`/mcp` or
 * `POST /tools` without a claim, the CLI, a cron job or a run nobody started), or a step whose rules were already read
 * for each launcher. Undefined when the call may run. Waits for the answer in enforcement.
 */
export async function nativeApprovalAnswer(input: {
  name: string
  input?: Record<string, unknown> | undefined
  sessionId?: string | undefined
  /** A session behind the call that is gone: asked in its name, never the operator's. */
  unidentified?: string | undefined
  entry?: NativeApprovalEntry | undefined
}): Promise<GateAnswer> {
  const { name, sessionId, unidentified, entry } = input
  const step = nativeStep(name, undefined)
  if (step === "none") return undefined
  const args = input.input
  const note = (outcome: "would_ask" | "approved" | "refused"): void => recordNativeApproval({ tool: name, outcome, sessionId, unidentified, entry })
  if (step === "observe") {
    note("would_ask")
    return undefined
  }
  const gate = installedCallGate()
  if (gate === undefined) {
    note("refused")
    return nativeApprovalRefused(name, `agentproto/${name} needs an approval on every call but this daemon has no approval gate; nothing was run.`)
  }
  const payload = nativePayloadOf(name, args)
  const call: GateCall = {
    site: "daemon", target: nativeTarget(name), payload, declaredDefault: "auto", alwaysAsk: true,
    ...(sessionId !== undefined ? { sessionId } : unidentified !== undefined ? { unidentified } : {}),
    ...(args !== undefined ? { input: args } : {}),
  }
  const g = await gate.check(call)
  if (g.kind === "refuse") {
    note("refused")
    return refusalResult(g.refusal)
  }
  if (g.kind === "approved") {
    try {
      gate.consume(g.id, sessionId ?? unidentified, payload)
    } catch (err) {
      note("refused")
      return nativeApprovalRefused(name, `the approval could not be used (${err instanceof Error ? err.message : String(err)}); nothing was run.`)
    }
    note("approved")
    return undefined
  }
  if (g.kind !== "ask") {
    note("refused")
    return nativeApprovalRefused(name, `agentproto/${name} needs an approval on every call and none could be asked; nothing was run.`)
  }
  const held = await gate.hold(call, g)
  note(held.allow ? "approved" : "refused")
  return held.allow ? undefined : nativeApprovalRefused(name, held.reason)
}

/**
 * The one decision a call of a built-in tool meets for a session: its explicit refusals, what no session of an app may ask, the action gate when one is given, then the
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
  /** What a run kept of the app session that started it (`RunLauncher.appBoundary`), for when no gateway knows that session any more. */
  appBoundary?: string | undefined
  actionGate?: ActionGate | undefined
  readOnlyHint?: boolean | undefined
  /** Which entry the call came through, for the log of declared approvals. */
  entry?: NativeApprovalEntry | undefined
  /** False: a tool declared `approve` is not asked here, the caller asks it once itself (`nativeApprovalAnswer`). */
  nativeApproval?: boolean | undefined
  /** Told when a person's yes is used to let this call through. */
  onYes?: (() => void) | undefined
}): GateAnswer | Promise<GateAnswer> {
  const { name, grants, sessionId, actionGate, readOnlyHint } = input
  const refusal = toolDenyRefusal(grants, name, input.grantsSessionId ?? sessionId) ?? refusedToAppSession(name, input.input, sessionId ?? input.grantsSessionId, input.appBoundary)
  const native = nativeStep(name, input.nativeApproval)
  const unidentified = sessionId === undefined ? input.grantsSessionId : undefined
  const noteNative = (outcome: "would_ask" | "approved" | "refused"): void => recordNativeApproval({ tool: name, outcome, sessionId, unidentified, entry: input.entry })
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
  if (refusal || action?.verdict === "deny") return own()
  // Observation: the call runs as before; it is counted once the rules have settled, as what enforcement would have asked.
  if (native === "observe" && gate === undefined) noteNative("would_ask")
  if (native === "enforce" && gate === undefined) {
    noteNative("refused")
    return nativeApprovalRefused(name, `agentproto/${name} needs an approval on every call but this daemon has no approval gate; nothing was run.`)
  }
  if (gate === undefined || isAnswerTool(name)) return own()
  const args = input.input
  const call: GateCall = {
    site: "daemon", target: nativeTarget(name), payload: { tool: name, args: args ?? null },
    // The host writes `auto` for its own tools: only a rule that names one changes it, and `"*": ask` does not.
    declaredDefault: "auto",
    // A created tool is always asked: the agent wrote it, the name does not tell what it does. A rule may only refuse it.
    ...(name === "created_tool_call" ? { hardenOnly: true as const } : {}),
    // Declared `approve` and enforced: one question for the rules and the declaration, never two.
    ...(native === "enforce" ? { alwaysAsk: true as const } : {}),
    ...(sessionId !== undefined ? { sessionId } : input.grantsSessionId !== undefined ? { unidentified: input.grantsSessionId } : {}),
    ...(args !== undefined ? { input: args } : {}),
  }
  return gate.check(call).then(async (g): Promise<GateAnswer> => {
    // A call a rule refuses would be refused under enforcement too, without asking: it is not counted as a question.
    if (native === "observe" && g.kind !== "refuse") noteNative("would_ask")
    if (g.kind === "refuse") {
      if (native === "enforce") noteNative("refused")
      return refusalResult(g.refusal)
    }
    if (g.kind === "approved") {
      try {
        gate.consume(g.id, sessionId ?? call.unidentified, call.payload)
      } catch (err) {
        if (native === "enforce") {
          noteNative("refused")
          return nativeApprovalRefused(name, `the approval could not be used (${err instanceof Error ? err.message : String(err)}); nothing was run.`)
        }
        return toolDeniedResult({ tool: `agentproto/${name}`, rule: "approvals.rules", reason: `the approval could not be used (${err instanceof Error ? err.message : String(err)})` })
      }
      if (native === "enforce") noteNative("approved")
      input.onYes?.()
      return own()
    }
    if (g.kind === "pass") {
      logPass(undefined, call.target, g)
      if (action?.verdict !== "ask") return own()
    }
    if (g.kind === "ask") {
      const held = await gate.hold(call, g)
      if (native === "enforce") noteNative(held.allow ? "approved" : "refused")
      if (!held.allow) {
        if (native === "enforce") return nativeApprovalRefused(name, held.reason)
        return toolDeniedResult({ tool: `agentproto/${name}`, rule: g.open.facts.policyRuleId ?? "approvals.rules", reason: held.reason })
      }
      input.onYes?.()
    } else if (native === "enforce") {
      // With `alwaysAsk` the gate answers `ask`, `approved` or `refuse`; anything else is not a person's yes.
      noteNative("refused")
      return nativeApprovalRefused(name, `agentproto/${name} needs an approval on every call and none could be asked; nothing was run.`)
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
  /** The entry this server answers (`/mcp` or `/tools`), for the log of declared approvals. */
  entry?: NativeApprovalEntry,
): McpServer {
  return wrapHandlers(server, (name, before, handler) => {
    const readOnlyHint = readOnlyHintOf(before)
    return (...args: unknown[]): unknown => {
      const input = inputOf(args)
      const run = (): unknown => handler(...args)
      // A session that inherits nothing (the usual case) is judged exactly as before, with no await.
      // What it inherits and the setting are read once for the call.
      const held = inherited?.grants() ?? []
      if (held.length > 0) {
        return readInheritedNow(inherited, held).then(now => {
          const a = gateDaemonCall({ name, input, grants: grantsForCall({ own: grants, inherited: now, tool: name, sessionId: callerSessionId }), sessionId: callerSessionId, actionGate, readOnlyHint, entry })
          return Promise.resolve(a).then(r => (r === undefined ? run() : r))
        })
      }
      const answer = gateDaemonCall({ name, input, grants, sessionId: callerSessionId, actionGate, readOnlyHint, entry })
      if (answer instanceof Promise) return answer.then(a => (a === undefined ? run() : a))
      return answer === undefined ? run() : answer
    }
  })
}

/**
 * The server of a caller with no session (`/mcp` or `POST /tools` without a claim, so the CLI too): the written rules are
 * not read for it, as before, but a tool declared `approve` still asks a person on each call (`nativeApprovalAnswer`):
 * no session is never a silent pass. Every other tool runs exactly as on the raw server.
 */
export function withNativeApprovalGate(
  server: McpServer,
  entry: NativeApprovalEntry,
  /** The session a valid token proved when the request named none: the approval is asked in its name, not the operator's. */
  sessionId?: string,
): McpServer {
  return wrapHandlers(server, (name, _before, handler) => (...args: unknown[]): unknown => {
    if (!needsNativeApproval(name)) return handler(...args)
    return nativeApprovalAnswer({ name, input: inputOf(args), entry, sessionId }).then(a => (a === undefined ? handler(...args) : a))
  })
}

/**
 * The gate the `/mcp` factory puts on the server it builds for one caller (index.ts): a named caller session gets the whole
 * gate (`withToolDenyGate`); an external caller with no named session (`entry` set) gets the declared approvals, in the name
 * of the session its token proved when there is one; the daemon's own in-process server (no `entry`) stays raw, its callers
 * (cron, workflow steps) ask for themselves.
 */
export function gateServerFor(
  raw: McpServer,
  caller: {
    callerSessionId?: string | undefined
    credentialSessionId?: string | undefined
    entry?: "mcp" | "rest" | undefined
    grants?: readonly Grant[] | undefined
    actionGate?: ActionGate | undefined
    inherited?: InheritedRefusals | undefined
  },
): McpServer {
  if (caller.callerSessionId !== undefined) return withToolDenyGate(raw, caller.grants ?? [], caller.callerSessionId, caller.actionGate, caller.inherited, caller.entry)
  if (caller.entry === undefined) return raw
  return withNativeApprovalGate(raw, caller.entry, caller.credentialSessionId)
}

type Handler = (...a: unknown[]) => unknown

/** The arguments object an MCP handler receives first, when it is one. */
const inputOf = (args: readonly unknown[]): Record<string, unknown> | undefined =>
  typeof args[0] === "object" && args[0] !== null && !Array.isArray(args[0]) ? (args[0] as Record<string, unknown>) : undefined

/**
 * Wraps every handler registered through `server.tool()` / `registerTool()`: `wrap` gets the tool name, the registration
 * arguments before the handler, and the handler, and returns the handler to register. Tools are still registered and listed;
 * the registration's return value passes through untouched.
 */
function wrapHandlers(server: McpServer, wrap: (name: string, before: readonly unknown[], handler: Handler) => Handler): McpServer {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool" || prop === "registerTool") {
        return (name: string, ...rest: unknown[]): unknown => {
          const last = rest.length - 1
          const handler = rest[last]
          if (typeof handler === "function") rest[last] = wrap(name, rest.slice(0, last), handler as Handler)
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
