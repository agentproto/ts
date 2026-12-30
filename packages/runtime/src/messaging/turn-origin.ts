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
import { currentCallerProof, currentProofHandle } from "../operator-proof/context.js"
import type { SessionDescriptor } from "../sessions/types.js"
import { isCompactPrompt } from "../sessions/prompt-queue.js"
import { isInProcessDispatch } from "../tools/guarded-call/in-process-tools.js"
import { buildPromptEnvelope, buildPromptSenderEnvelope } from "./prompt-sender.js"
import { createSessionMessage, messageFrom, resolveRelation, type SessionMessage, type SessionMessageFrom } from "./session-message.js"

/** `source` of a turn whose author could not be proven. */
export const UNKNOWN_ORIGIN_SOURCE = "unknown"

/** How the human was established: a `paired` or `telegram` one is the owner's device or account, not their presence. */
export type HumanVia = "operator" | "paired" | "telegram"

export type TurnOrigin =
  | { kind: "human"; via: HumanVia }
  | { kind: "session"; sessionId: string; verified: boolean; job?: true }
  | { kind: "unknown"; job?: true }

/** The request that presented an owner-key link: its proof handle, and whether its call is still running. */
const ownerLink = new AsyncLocalStorage<{ proof: object | undefined; live: boolean }>()

/** True only for the code serving that very request: a run step, a job fired by hand or anything left behind is not it. */
function underOwnerLink(): boolean {
  const mark = ownerLink.getStore()
  return mark !== undefined && mark.live && mark.proof === currentProofHandle()
}

/**
 * Run a link token's tool call as the owner's when the daemon itself marked the
 * token as obtained with the owner key (`ownerKeyBound`, `apps/link-gate.ts`).
 * `telegramUserId` alone proves nothing: an ordinary shared link carries it.
 * Reads the verified claims only, never an argument of the call.
 */
export function runWithLinkSender<T>(claims: Readonly<Record<string, string>> | undefined, run: () => Promise<T>): Promise<T> {
  if (claims?.ownerKeyBound !== "1" || claims.telegramUserId === undefined) return run()
  const mark = { proof: currentProofHandle(), live: true }
  return ownerLink.run(mark, async () => {
    try {
      return await run()
    } finally {
      mark.live = false
    }
  })
}

/** A call the daemon makes for a job: the session that created the job, or nobody. */
const task = new AsyncLocalStorage<{ sessionId: string | undefined }>()

/** Run a job's tool call under its creator, over whatever request proof the job's timer may still hold. */
export function runAsTask<T>(sessionId: string | undefined, run: () => T): T {
  return task.run({ sessionId }, run)
}

export function turnOrigin(proof: CallerProof, claimedId?: string): TurnOrigin {
  if (proof.kind === "session") return { kind: "session", sessionId: proof.sessionId, verified: true }
  // A token or proof that was presented and failed supports no identity at all.
  if (proof.kind === "invalid") return { kind: "unknown" }
  const claim = claimedId ?? (proof.kind === "claim" ? proof.claimedSessionId : undefined)
  // Naming a session wins over a human proof: it only ever lowers the trust.
  if (claim !== undefined) return { kind: "session", sessionId: claim, verified: false }
  if (proof.kind === "operator" || proof.kind === "paired") return { kind: "human", via: proof.kind }
  if (proof.kind === "anonymous" && underOwnerLink()) return { kind: "human", via: "telegram" }
  return { kind: "unknown" }
}

/**
 * The origin of the request or job being served; `undefined` for a turn the
 * daemon itself starts, which keeps its own attribution. A tool the daemon
 * calls in-process with no request behind it has no proven author.
 */
export function requestTurnOrigin(claimedId?: string): TurnOrigin | undefined {
  const job = task.getStore()
  if (job) return job.sessionId === undefined ? { kind: "unknown", job: true } : { kind: "session", sessionId: job.sessionId, verified: true, job: true }
  const proof = currentCallerProof()
  if (proof) return turnOrigin(proof, claimedId)
  return isInProcessDispatch() ? { kind: "unknown", job: true } : undefined
}

/** `source` of a turn of that origin: none for the human. */
export function turnSourceOf(origin: TurnOrigin | undefined): string | undefined {
  if (!origin || origin.kind === "human") return undefined
  if (origin.kind === "session") return `agent:${origin.sessionId}`
  return UNKNOWN_ORIGIN_SOURCE
}

/** `session:prompt`'s caller for a request that named none: a raw session id, `unknown`, or nothing for the human. */
export function unnamedPromptCaller(): string | undefined {
  const origin = requestTurnOrigin() ?? { kind: "unknown" }
  if (origin.kind === "human") return undefined
  return origin.kind === "session" ? origin.sessionId : UNKNOWN_ORIGIN_SOURCE
}

export interface TurnAttribution {
  source?: string
  /** Queue badge; overrides the surface's own `origin`. */
  origin?: string
  promptEnvelope?: SessionMessage
}

/**
 * The fields to add to a `sendPrompt` / `enqueuePrompt` call for a prompt:
 * the provenance and the sender envelope. Empty for the operator. A human on a
 * device or account gets no `source`, only an envelope that says which.
 */
export function promptAttribution(input: {
  registry: { get(id: string): SessionDescriptor | undefined }
  targetId: string
  prompt: unknown
  claimedId?: string | undefined
}): TurnAttribution {
  const origin: TurnOrigin = requestTurnOrigin(input.claimedId) ?? { kind: "unknown" }
  if (origin.kind === "human" && origin.via === "operator") return {}
  const target = input.registry.get(input.targetId)
  const { prompt } = input
  const source = turnSourceOf(origin)
  let envelope: SessionMessage | undefined
  if (origin.kind === "session") {
    envelope = buildPromptSenderEnvelope({
      callerId: origin.sessionId,
      target,
      sender: input.registry.get(origin.sessionId),
      prompt,
    })
    if (envelope && !origin.verified) envelope = { ...envelope, from: { ...envelope.from, unverified: true } }
  } else if (target) {
    envelope = buildPromptEnvelope(target, humanOrUnknownFrom(origin), prompt)
  }
  return {
    ...(source ? { source, origin: origin.kind === "session" ? "agent" : UNKNOWN_ORIGIN_SOURCE } : {}),
    ...(envelope ? { promptEnvelope: origin.kind !== "human" && origin.job ? { ...envelope, fromJob: true } : envelope } : {}),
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

/**
 * `from` of a typed message whose caller is no session on this connection. A
 * job's creator is named; the access decision is the caller's, unchanged.
 */
export function noSessionFrom(registry: { get(id: string): SessionDescriptor | undefined }, recipient: SessionDescriptor): SessionMessageFrom {
  const origin = requestTurnOrigin()
  if (origin?.kind === "session" && origin.job) {
    const creator = registry.get(origin.sessionId) ?? { id: origin.sessionId }
    return messageFrom(creator, resolveRelation(creator, recipient) ?? "granted")
  }
  return { ...humanOrUnknownFrom(origin), label: "claude-code", anonymous: true }
}

/**
 * The admission rule of the registry: a prompt that names no sender is left
 * without one only on a proven human request. A typed message or a sender
 * envelope already says who it is from.
 */
export function sourcedPrompt<T extends { source?: string; envelope?: unknown; promptEnvelope?: unknown }>(opts: T | undefined, message?: unknown): T | undefined {
  if (opts?.source || opts?.envelope || opts?.promptEnvelope) return opts
  const origin = requestTurnOrigin()
  if (origin?.kind === "human") return opts
  const named = { ...(opts as T), source: turnSourceOf(origin) ?? UNKNOWN_ORIGIN_SOURCE }
  // Naming the sender of a compaction changes no decision on it (`gateSource`).
  if (!isCompactPrompt(message)) return named
  const shown = createSessionMessage({ to: "-", from: { relation: "unknown" }, text: "", kind: "notice" })
  return { ...named, promptEnvelope: { ...shown, verbatim: true, fromJob: true } }
}

/** `promptSource` of a spawn's opening prompt: the parent, else the request's own origin, unknown without one. */
export function initialPromptSource(parentSessionId: string | undefined): { promptSource?: string } {
  if (parentSessionId) return { promptSource: `agent:${parentSessionId}` }
  const source = sourcedPrompt<{ source?: string }>(undefined)?.source
  return source ? { promptSource: source } : {}
}
