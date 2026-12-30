/**
 * Who authored a turn or a message that reaches a session through a request?
 *
 * The rule: nothing is attributed to the human without proof. A request is the
 * human's only with an operator or paired-device proof, or through a session
 * link obtained with the owner key, AND with no session named by it. A live
 * session token attests the session. A session that is only claimed is kept as
 * that (unverified) session. Anything else is of unknown origin.
 *
 * This only says who to DISPLAY as the sender. It grants no right and is never
 * an approval.
 *
 * Kept in a subfolder so the frozen route and tool files do not grow.
 */

import { AsyncLocalStorage } from "node:async_hooks"

import type { CallerProof } from "../operator-proof/caller.js"
import { currentCallerProof } from "../operator-proof/context.js"
import type { SessionDescriptor } from "../sessions/types.js"
import { buildPromptSenderEnvelope } from "./prompt-sender.js"
import { createSessionMessage, type SessionMessage, type SessionMessageFrom } from "./session-message.js"

/** `source` of a turn whose author could not be proven. */
export const UNKNOWN_ORIGIN_SOURCE = "unknown"

/** How the human was established: a `paired` or `telegram` one is the owner's device or account, not their presence. */
export type HumanVia = "operator" | "paired" | "telegram"

export type TurnOrigin =
  | { kind: "human"; via: HumanVia }
  | { kind: "session"; sessionId: string; verified: boolean }
  | { kind: "unknown" }

const ownerLink = new AsyncLocalStorage<true>()

/**
 * Run a link token's tool call as the owner's when the daemon itself marked the
 * token as obtained with the owner key (`ownerKeyBound`, `apps/link-gate.ts`).
 * `telegramUserId` alone proves nothing: an ordinary shared link carries it.
 * Reads the verified claims only, never an argument of the call.
 */
export function runWithLinkSender<T>(claims: Readonly<Record<string, string>> | undefined, run: () => T): T {
  return claims?.ownerKeyBound === "1" && claims.telegramUserId !== undefined ? ownerLink.run(true, run) : run()
}

export function turnOrigin(proof: CallerProof, claimedId?: string): TurnOrigin {
  if (proof.kind === "session") return { kind: "session", sessionId: proof.sessionId, verified: true }
  // A token or proof that was presented and failed supports no identity at all.
  if (proof.kind === "invalid") return { kind: "unknown" }
  const claim = claimedId ?? (proof.kind === "claim" ? proof.claimedSessionId : undefined)
  // Naming a session wins over a human proof: it only ever lowers the trust.
  if (claim !== undefined) return { kind: "session", sessionId: claim, verified: false }
  if (proof.kind === "operator" || proof.kind === "paired") return { kind: "human", via: proof.kind }
  if (proof.kind === "anonymous" && ownerLink.getStore()) return { kind: "human", via: "telegram" }
  return { kind: "unknown" }
}

/**
 * The origin of the request being served; `undefined` outside a request (a
 * turn the daemon itself starts keeps its own attribution).
 */
export function requestTurnOrigin(claimedId?: string): TurnOrigin | undefined {
  const proof = currentCallerProof()
  return proof ? turnOrigin(proof, claimedId) : undefined
}

/** `source` of a turn of that origin: none for the human. */
export function turnSourceOf(origin: TurnOrigin | undefined): string | undefined {
  if (!origin || origin.kind === "human") return undefined
  if (origin.kind === "session") return `agent:${origin.sessionId}`
  return UNKNOWN_ORIGIN_SOURCE
}

/** `session:prompt`'s caller for a request that named none: a raw session id, `unknown`, or nothing for the human. */
export function unnamedPromptCaller(): string | undefined {
  const origin = requestTurnOrigin()
  if (!origin || origin.kind === "human") return undefined
  return origin.kind === "session" ? origin.sessionId : UNKNOWN_ORIGIN_SOURCE
}

export interface TurnAttribution {
  source?: string
  /** Queue badge; overrides the surface's own `origin`. */
  origin?: string
  promptEnvelope?: SessionMessage
}

/**
 * The fields to add to a `sendPrompt` / `enqueuePrompt` call for the request
 * being served: empty for the human, else the provenance and, for a plain
 * text prompt, the sender envelope.
 */
export function promptAttribution(input: {
  registry: { get(id: string): SessionDescriptor | undefined }
  targetId: string
  prompt: unknown
  claimedId?: string | undefined
}): TurnAttribution {
  const origin = requestTurnOrigin(input.claimedId)
  const source = turnSourceOf(origin)
  if (!origin || !source) return {}
  const target = input.registry.get(input.targetId)
  const { prompt } = input
  let envelope: SessionMessage | undefined
  if (origin.kind === "session") {
    envelope = buildPromptSenderEnvelope({
      callerId: origin.sessionId,
      target,
      sender: input.registry.get(origin.sessionId),
      prompt,
    })
    if (envelope && !origin.verified) envelope = { ...envelope, from: { ...envelope.from, unverified: true } }
  } else if (target && typeof prompt === "string" && !prompt.trimStart().startsWith("/")) {
    envelope = createSessionMessage({ to: target.id, from: { relation: "unknown" }, text: prompt, kind: "notice" })
  }
  return {
    source,
    origin: origin.kind === "session" ? "agent" : UNKNOWN_ORIGIN_SOURCE,
    ...(envelope ? { promptEnvelope: envelope } : {}),
  }
}

/**
 * Sender of `POST /sessions/:id/messages`. `callerId` is the session the
 * message is sent as (ACL and `from`); without one, `human` says whether the
 * request proved it, and `anonymousFrom` is the `from` block when it did not.
 */
export function messageRequestSender(claimedId: string | undefined): {
  callerId: string | undefined
  human: boolean
  /** The `from` block of a message sent as no session. */
  anonymousFrom: SessionMessageFrom | undefined
} {
  const origin = requestTurnOrigin(claimedId)
  const callerId = origin?.kind === "session" ? origin.sessionId : origin ? undefined : claimedId
  const human = origin?.kind === "human"
  return { callerId, human, anonymousFrom: callerId !== undefined ? undefined : humanOrUnknownFrom(origin) }
}

/** `from` of a message that no session sent: the human (with how, unless at the operator's terminal) or unknown. */
export function humanOrUnknownFrom(origin: TurnOrigin | undefined = requestTurnOrigin()): SessionMessageFrom {
  if (origin?.kind !== "human") return { relation: "unknown" }
  return { relation: "human", ...(origin.via === "operator" ? {} : { via: origin.via }) }
}

/** `promptSource` of a spawn's opening prompt: the parent, else the request's own origin. */
export function initialPromptSource(parentSessionId: string | undefined): { promptSource?: string } {
  const source = parentSessionId ? `agent:${parentSessionId}` : turnSourceOf(requestTurnOrigin())
  return source ? { promptSource: source } : {}
}
