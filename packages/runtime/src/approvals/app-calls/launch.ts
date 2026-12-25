/** What the daemon decides when it launches an app tool: whether to mint a call token, and what it can say about the session. */

import { normalizeToolId } from "@agentproto/driver"
import { currentCallerProof } from "../../operator-proof/context.js"
import type { CallGate } from "../call-gate/gate.js"
import type { GateCall } from "../call-gate/types.js"

/** The same gate, telling `seen` the call it is asked about (the call a later proof must judge again). No `seen`: the gate itself. */
export function recordingGate(gate: CallGate | undefined, seen: ((call: GateCall) => void) | undefined): CallGate | undefined {
  if (gate === undefined || seen === undefined) return gate
  return { ...gate, check: ((call: GateCall) => { seen(call); return gate.check(call) }) as CallGate["check"] }
}

/** Whether a driver that implements `toolId` lists `name` in `sandbox.env.pass`: the only way the name reaches its process. */
export function driversPassEnv(
  drivers: readonly { implements: readonly { tool: string }[]; metadata?: Record<string, unknown> }[],
  toolId: string,
  name: string,
): boolean {
  return drivers.some(d => {
    if (!d.implements.some(i => normalizeToolId(i.tool) === toolId)) return false
    const pass = ((d.metadata?.cli as { sandbox?: { env?: { pass?: unknown } } } | undefined)?.sandbox?.env?.pass)
    return Array.isArray(pass) && pass.includes(name)
  })
}

/**
 * Did the daemon prove `sessionId` for the request that launched this call (a session credential), as opposed
 * to being told it? A call made from the daemon's own process, from a session whose credential was never
 * delivered, or by a shared desktop session carries a declaration only.
 */
export function sessionProvedForLaunch(sessionId: string | undefined): boolean {
  if (sessionId === undefined) return false
  const proof = currentCallerProof()
  return proof?.kind === "session" && proof.sessionId === sessionId
}
