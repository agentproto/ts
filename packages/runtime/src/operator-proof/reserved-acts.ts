/**
 * Reserved acts: calls that only the operator should make, and that today
 * work for any caller who names no session (AIP-46 rule 5).
 *
 * This module only OBSERVES. For each reserved act reached through an MCP
 * tool it counts the call by caller proof, and counts separately the calls a
 * host that stopped treating anonymous callers as the operator would have
 * refused ("would have been refused"). Nothing is refused or changed here:
 * the original handler always runs.
 *
 * Only calls that act as the operator today are counted (proven operator,
 * anonymous, invalid credential). A session or a claim is not the operator,
 * so it is not an anonymous-operator call. Counts are per boot, in memory.
 *
 * For the next step: a refusal must use `wouldBeRefused` from `caller.ts`
 * with the same {@link currentCallerProof}, so the counters and a later
 * refusal cannot disagree.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { actsAsOperatorToday, wouldBeRefused, type CallerProofKind } from "./caller.js"
import { currentCallerProof } from "./context.js"
import { callerProofs, resetCallerProofs, startedAt } from "./counts.js"

export type ReservedAct =
  | "approval_card_decision" // 1: decide an approval from a card
  | "permission_answer" // 3: answer a permission request
  | "operator_launch" // 5: start a session as/for an operator
  | "config_write" // 6: change configuration
  | "session_drive" // 7: kill or steer another session
  | "host_exec_and_auth" // 10: run commands, change auth profiles, open the host

export const RESERVED_ACT_IDS: readonly ReservedAct[] = [
  "approval_card_decision",
  "permission_answer",
  "operator_launch",
  "config_write",
  "session_drive",
  "host_exec_and_auth",
]

/** MCP tool name -> the reserved act it performs. */
const ACT_OF_TOOL: Readonly<Record<string, ReservedAct>> = {
  approval_card_decide: "approval_card_decision",
  permissions_respond: "permission_answer",
  config_set: "config_write",
  tool_modes_set: "config_write",
  agent_kill: "session_drive",
  agent_interrupt: "session_drive",
  agent_prompt: "session_drive",
  session_restart: "session_drive",
  session_continue_fresh: "session_drive",
  session_handoff: "session_drive",
  command_execute: "host_exec_and_auth",
  terminal_start: "host_exec_and_auth",
  cron_create: "host_exec_and_auth",
  remote_enable: "host_exec_and_auth",
  tunnel_create: "host_exec_and_auth",
  auth_profile_create: "host_exec_and_auth",
  auth_profile_delete: "host_exec_and_auth",
  auth_profile_import: "host_exec_and_auth",
}

/** Arguments of `agent_start` that start a session as or for the operator. */
function startsAsOperator(args: unknown): boolean {
  const first = Array.isArray(args) ? args[0] : undefined
  if (typeof first !== "object" || first === null) return false
  const a = first as Record<string, unknown>
  return a.operator !== undefined || a.operatorLabel !== undefined || a.access !== undefined
}

export function reservedActOf(tool: string, args?: unknown): ReservedAct | undefined {
  if (tool === "agent_start") return startsAsOperator(args) ? "operator_launch" : undefined
  return ACT_OF_TOOL[tool]
}

interface ActCounts {
  calls: number
  wouldBeRefused: number
  byProof: Partial<Record<CallerProofKind, number>>
}

const counts = new Map<ReservedAct, ActCounts>()

/** Count a reserved act reached by the current request. No-op outside a request. */
export function observeReservedAct(act: ReservedAct): void {
  const proof = currentCallerProof()
  if (!proof || !actsAsOperatorToday(proof)) return
  const c = counts.get(act) ?? { calls: 0, wouldBeRefused: 0, byProof: {} }
  c.calls++
  if (wouldBeRefused(proof)) c.wouldBeRefused++
  c.byProof[proof.kind] = (c.byProof[proof.kind] ?? 0) + 1
  counts.set(act, c)
}

/**
 * Count reserved-act calls on a server's tool registrations. The handler is
 * the last argument of `tool()` / `registerTool()`; it is always called.
 */
export function withReservedActCounting(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool" || prop === "registerTool") {
        return (name: string, ...rest: unknown[]): unknown => {
          const last = rest.length - 1
          const handler = rest[last]
          if (typeof handler === "function") {
            rest[last] = (...args: unknown[]): unknown => {
              const act = reservedActOf(name, args)
              if (act) observeReservedAct(act)
              return (handler as (...a: unknown[]) => unknown)(...args)
            }
          }
          return (Reflect.get(target, prop, receiver) as (n: string, ...r: unknown[]) => unknown).call(target, name, ...rest)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/** The `GET /identity` fields: counts only, never a secret, token or id. */
export function reservedActsReport(): {
  reservedActs: Record<string, ActCounts>
  callerProofs: Partial<Record<CallerProofKind, number>>
  reservedActsSince: string
} {
  const reservedActs: Record<string, ActCounts> = {}
  for (const act of RESERVED_ACT_IDS) {
    const c = counts.get(act)
    reservedActs[act] = c ? { ...c, byProof: { ...c.byProof } } : { calls: 0, wouldBeRefused: 0, byProof: {} }
  }
  return { reservedActs, callerProofs: { ...callerProofs }, reservedActsSince: startedAt }
}

/** Test helper: forget every count. */
export function resetReservedActCounts(): void {
  counts.clear()
  resetCallerProofs()
}
