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
import { isInProcessDispatch } from "../tools/guarded-call/in-process-tools.js"
import { buildPromptEnvelope, buildPromptSenderEnvelope } from "./prompt-sender.js"
import { messageFrom, resolveRelation, type SessionMessage, type SessionMessageFrom } from "./session-message.js"

/** `source` of a turn whose author could not be proven. */
export const UNKNOWN_ORIGIN_SOURCE = "unknown"

/** How the human was established: a `paired` or `telegram` one is the owner's device or account, not their presence. */
export type HumanVia = "operator" | "paired" | "telegram"

export type TurnOrigin =
  | { kind: "human"; via: HumanVia }
  | { kind: "session"; sessionId: string; verified: boolean; job?: true }
  /** The daemon's own internal compaction/rescue send, marked explicitly and nowhere else. */
  | { kind: "daemon" }
  | { kind: "unknown"; job?: true; operatorProven?: true }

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
export function runWithLinkSender<T>(
  claims: Readonly<Record<string, string>> | undefined,
  run: () => Promise<T>,
  opts?: { owner?: boolean },
): Promise<T> {
  if ((claims?.ownerKeyBound !== "1" && opts?.owner !== true) || claims?.telegramUserId === undefined) return run()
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
const task = new AsyncLocalStorage<{ sessionId: string | undefined; verified?: boolean; operatorProven?: boolean; daemon?: true }>()

/** Run a job's tool call under its creator, over whatever request proof the job's timer may still hold. Verified only when stated. */
export function runAsTask<T>(
  sessionId: string | undefined,
  run: () => T,
  opts?: { verified?: boolean; operatorProven?: boolean },
): T {
  return task.run(
    {
      sessionId,
      ...(opts?.verified === true ? { verified: true } : {}),
      ...(opts?.operatorProven === true ? { operatorProven: true } : {}),
    },
    run,
  )
}

/** The explicit mark of the daemon's own compaction and context-rescue sends (not for any other prompt). */
export function runAsDaemon<T>(run: () => T): T {
  return task.run({ sessionId: undefined, daemon: true }, run)
}

export function turnOrigin(proof: CallerProof, claimedId?: string): TurnOrigin {
  if (proof.kind === "session" || proof.kind === "app") return { kind: "session", sessionId: proof.sessionId, verified: true }
  // A token or proof that was presented and failed supports no identity at all.
  if (proof.kind === "invalid") return { kind: "unknown" }
  const claim = claimedId ?? (proof.kind === "claim" ? proof.claimedSessionId : undefined)
  // A verified orchestrator scope names its owner session, so it is that verified session.
  if (proof.kind === "scope") return claim !== undefined ? { kind: "session", sessionId: claim, verified: true } : { kind: "unknown" }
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
  if (job) {
    if (job.daemon) return { kind: "daemon" }
    if (job.sessionId === undefined) {
      return { kind: "unknown", job: true, ...(job.operatorProven === true ? { operatorProven: true } : {}) }
    }
    return { kind: "session", sessionId: job.sessionId, verified: job.verified === true, job: true }
  }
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
 * the provenance and the sender envelope. A human gets no `source`,
 * only an envelope recording the proof.
 */
export function promptAttribution(input: {
  registry: { get(id: string): SessionDescriptor | undefined }
  targetId: string
  prompt: unknown
  claimedId?: string | undefined
}): TurnAttribution {
  const origin: TurnOrigin = requestTurnOrigin(input.claimedId) ?? { kind: "unknown" }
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
    ...(envelope ? { promptEnvelope: envelope } : {}),
  }
}

/** Envelope and verification of a session-caller prompt: a bare claim stays unverified and its envelope says so. */
export function promptSenderFor(
  origin: TurnOrigin | undefined,
  buildEnvelope: () => SessionMessage | undefined,
): { promptEnvelope?: SessionMessage; verified: boolean } {
  const verified = origin?.kind === "session" && origin.verified !== false
  const envelope = buildEnvelope()
  const promptEnvelope = envelope && !verified ? { ...envelope, from: { ...envelope.from, unverified: true } } : envelope
  return { ...(promptEnvelope ? { promptEnvelope } : {}), verified }
}

/**
 * Sender of `POST /sessions/:id/messages`. `callerId` is the session the
 * message is sent as (ACL and `from`); without one, `human` says whether the
 * request proved it, and `anonymousFrom` is the `from` block when it did not.
 */
export function messageRequestSender(claimedId: string | undefined): {
  callerId: string | undefined
  human: boolean
  /** False when the caller is a session named only by a bare claim (no token):
   *  the identity follows the message as `unverified`. */
  verified: boolean
  /** The `from` block of a message sent as no session. */
  anonymousFrom: SessionMessageFrom | undefined
} {
  const origin = requestTurnOrigin(claimedId)
  const callerId = origin?.kind === "session" ? origin.sessionId : origin ? undefined : claimedId
  const human = origin?.kind === "human"
  const verified = origin?.kind !== "session" || origin.verified !== false
  return { callerId, human, verified, anonymousFrom: callerId !== undefined ? undefined : humanOrUnknownFrom(origin) }
}

/** `from` of a message that no session sent: the human with the proof used, or unknown. */
export function humanOrUnknownFrom(origin: TurnOrigin | undefined = requestTurnOrigin()): SessionMessageFrom {
  if (origin?.kind !== "human") return { relation: "unknown" }
  return { relation: "human", via: origin.via }
}

/**
 * `from` of a typed message whose caller is no session on this connection. A
 * job's creator is named; the access decision is the caller's, unchanged.
 */
export function noSessionFrom(registry: { get(id: string): SessionDescriptor | undefined }, recipient: SessionDescriptor): SessionMessageFrom {
  const origin = requestTurnOrigin()
  if (origin?.kind === "session" && origin.job) {
    const creator = registry.get(origin.sessionId)
    const relation = creator ? resolveRelation(creator, recipient) : undefined
    if (creator && relation !== undefined) return messageFrom(creator, relation)
  }
  if (origin?.kind === "human") return humanOrUnknownFrom(origin)
  return { relation: "unknown", label: "claude-code", anonymous: true }
}

/**
 * The admission rule of the registry: a prompt that names no sender is left
 * without one only on a proven human request. A typed message or a sender
 * envelope already says who it is from.
 */
export function sourcedPrompt<T extends { source?: string; envelope?: unknown; promptEnvelope?: unknown }>(opts: T | undefined): T | undefined {
  if (opts?.source || opts?.envelope || opts?.promptEnvelope) return opts
  const origin = requestTurnOrigin()
  if (origin?.kind === "human") return opts
  return { ...(opts as T), source: turnSourceOf(origin) ?? UNKNOWN_ORIGIN_SOURCE }
}

/** Attribution of a spawn's opening prompt: the parent, else the request's own origin (with the human's envelope and `via`), unknown without one. */
export function initialPromptSource(
  parentSessionId: string | undefined,
  target?: SessionDescriptor,
  prompt?: unknown,
): { promptSource?: string; promptEnvelope?: SessionMessage } {
  if (parentSessionId) return { promptSource: `agent:${parentSessionId}` }
  const origin = requestTurnOrigin()
  if (origin?.kind === "human") {
    const envelope = target ? buildPromptEnvelope(target, humanOrUnknownFrom(origin), prompt) : undefined
    return envelope ? { promptEnvelope: envelope } : {}
  }
  const source = sourcedPrompt<{ source?: string }>(undefined)?.source
  return source ? { promptSource: source } : {}
}

/** The wait mode's `sendPrompt` attribution: same opening-prompt rules plus a session sender envelope built from the registry. */
export function waitPromptSendOpts(
  registry: { get(id: string): SessionDescriptor | undefined },
  parentSessionId: string | undefined,
  target: SessionDescriptor,
  prompt: unknown,
): { source?: string; promptEnvelope?: SessionMessage } {
  const base = initialPromptSource(parentSessionId, target, prompt)
  if (base.promptEnvelope) return { ...(base.promptSource ? { source: base.promptSource } : {}), promptEnvelope: base.promptEnvelope }
  if (!base.promptSource?.startsWith("agent:")) return base.promptSource ? { source: base.promptSource } : {}
  const callerId = parentSessionId ?? base.promptSource.slice("agent:".length)
  const envelope = buildPromptSenderEnvelope({ callerId, target, sender: registry.get(callerId), prompt })
  const origin = requestTurnOrigin()
  const verified = origin?.kind !== "session" || origin.verified !== false
  const promptEnvelope = envelope && !verified ? { ...envelope, from: { ...envelope.from, unverified: true } } : envelope
  return { source: base.promptSource, ...(promptEnvelope ? { promptEnvelope } : {}) }
}
