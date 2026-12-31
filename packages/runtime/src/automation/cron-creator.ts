import type { SessionsRegistry } from "../sessions/types.js"
import { requestTurnOrigin } from "../messaging/turn-origin.js"
import { decideSpawnProof } from "../permissions/proof-gate.js"

export type CronCreator =
  /** `proven: true` only when the creating request carried a proven operator identity. */
  | { kind: "operator"; proven?: boolean }
  | { kind: "system" }
  | { kind: "external"; id: string }
  /** A routine an agent card declares and a person switched on: the cron acts as that agent (AIP-42). Not a session, so it never expires with one. */
  | { kind: "agent"; cardKey: string; agentId: string }
  | { kind: "session"; sessionId: string; proof: "proven" | "claimed" }

export function isCronCreator(value: unknown): value is CronCreator {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  if (v.kind === "operator") return v.proven === undefined || typeof v.proven === "boolean"
  if (v.kind === "system") return true
  if (v.kind === "external") {
    return typeof v.id === "string"
  }
  if (v.kind === "agent") {
    return typeof v.cardKey === "string" && typeof v.agentId === "string"
  }
  if (v.kind === "session") {
    return typeof v.sessionId === "string" && (v.proof === "proven" || v.proof === "claimed")
  }
  return false
}

/** The operator creator of a request: proven only when the request carries a proven operator identity. */
export function operatorCronCreator(): Extract<CronCreator, { kind: "operator" }> {
  return requestTurnOrigin()?.kind === "human" ? { kind: "operator", proven: true } : { kind: "operator" }
}

/** The editor of a job update from the request being served: proven human, verified/claimed session, else an unproven operator. */
export function cronEditorFromRequest(): CronCreator {
  const origin = requestTurnOrigin()
  if (origin?.kind === "human") return { kind: "operator", proven: true }
  if (origin?.kind === "session") {
    return { kind: "session", sessionId: origin.sessionId, proof: origin.verified === false ? "claimed" : "proven" }
  }
  return { kind: "operator" }
}

/** Proof kept after an action edit: a proven operator keeps it, the same verified session stays, anyone else loses it (never goes up). */
export function creatorAfterEdit(creator: CronCreator | undefined, editor: CronCreator | undefined): CronCreator | undefined {
  if (editor?.kind === "operator" && editor.proven === true) return creator
  if (
    editor?.kind === "session" &&
    editor.proof === "proven" &&
    creator?.kind === "session" &&
    creator.proof === "proven" &&
    creator.sessionId === editor.sessionId
  ) return creator
  if (creator?.kind === "operator") return creator.proven === undefined ? creator : { kind: "operator" }
  if (creator?.kind === "session") return creator.proof === "claimed" ? creator : { ...creator, proof: "claimed" }
  return creator
}

export function cronCreatorOf(input: {
  callerSessionId: string | undefined
  callerScopeOwnerId: string | undefined
  credentialSessionId: string | undefined
  registry: Pick<SessionsRegistry, "get">
}): CronCreator {
  const { callerSessionId, callerScopeOwnerId, credentialSessionId, registry } = input
  const callerId = callerScopeOwnerId ?? callerSessionId
  if (callerId === undefined) {
    return operatorCronCreator()
  }
  const descriptor = registry.get(callerId)
  const callerKnown = !!descriptor
  const callerExternal = descriptor?.kind === "external"
  const scoped = callerScopeOwnerId !== undefined
  const verdict = decideSpawnProof({
    callerSessionId: callerId,
    callerKnown,
    callerExternal,
    scoped,
    credentialSessionId,
  })
  if (verdict === "none") {
    return operatorCronCreator()
  }
  if (verdict === "external") {
    return { kind: "external", id: callerId }
  }
  if (verdict === "proven") {
    return { kind: "session", sessionId: callerId, proof: "proven" }
  }
  // claimed, mismatch, caller_unknown. A credential minted for a different
  // session collapses into `claimed` here on purpose: the field is record-only
  // today. A future enforcement step must distinguish `mismatch` (a spoofed
  // claim) from a plain claim before clamping by the creator.
  return { kind: "session", sessionId: callerId, proof: "claimed" }
}
