/**
 * The sequence of responders on one request (AIP-7, "Responders" and "Joint approvals on one step"),
 * as pure functions over a record. Nothing here reads a clock, a registry or the disk: the caller
 * passes what the daemon attested.
 *
 * Who counts. An identity is `owner` or a canonical operator ref the daemon attested
 * (`attestedOperatorOf`, handed in through {@link StepContext}). A label, a declared operator, a name
 * sent over HTTP never makes a responder or a group member: an entry that cannot be resolved to an
 * attested identity is not usable, and a step with such an entry is skipped.
 */

import { canonicalOperatorRef } from "../../sessions/operator.js"
import { isRequesterOperator } from "../record-identity.js"
import type { ApprovalRecord, ResponderStepRecord } from "../types.js"

export type GroupStep = { all: string[]; timeoutMs?: number }
export type SingleStep = { who: string; timeoutMs?: number }

export const isGroupStep = (step: ResponderStepRecord): step is GroupStep => "all" in step

/** What the daemon knows about a request that the sequence needs. */
export interface StepContext {
  /** The attested operator of the requester's parent session, when there is one. */
  supervisorOperator?: string | undefined
}

const OPERATOR_SCHEME = "operator://"

/** `operator://<ref>` and the compact `operator:<ref>` both read as the canonical compact ref. */
export function operatorOfEntry(entry: string): string | undefined {
  return canonicalOperatorRef(entry.startsWith(OPERATOR_SCHEME) ? `operator:${entry.slice(OPERATOR_SCHEME.length)}` : entry)
}

/** The identity an entry names: `owner`, a canonical operator ref, or `undefined` (`delegate` names no one, a `supervisor` with no attested operator names no one). */
export function entryIdentity(entry: string, ctx: StepContext): string | undefined {
  if (entry === "owner") return "owner"
  if (entry === "supervisor") return ctx.supervisorOperator === undefined ? undefined : canonicalOperatorRef(ctx.supervisorOperator)
  if (entry === "delegate") return undefined
  return operatorOfEntry(entry)
}

/** The label stored for an identity: `owner` or `operator://<ref>`. */
export const labelOfIdentity = (identity: string): string =>
  identity === "owner" ? "owner" : `${OPERATOR_SCHEME}${identity.slice("operator:".length)}`

/** Check what the opening is given: refuses anything the amendment makes unreadable. */
export function validateResponders(raw: readonly ResponderStepRecord[], personal: boolean): ResponderStepRecord[] {
  if (personal) return [{ who: "owner" }]
  const out: ResponderStepRecord[] = []
  for (const step of raw) {
    const timeout = step.timeoutMs
    if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) throw new Error("a responder timeoutMs must be a positive number")
    if (isGroupStep(step)) {
      if (step.all.length === 0) throw new Error("a responder group needs members")
      for (const member of step.all) {
        if (member !== "owner" && member !== "supervisor" && operatorOfEntry(member) === undefined) {
          throw new Error(`a responder group member is owner, operator://<ref> or supervisor, not "${member}"`)
        }
      }
      out.push({ all: [...step.all], ...(timeout !== undefined ? { timeoutMs: timeout } : {}) })
      continue
    }
    const who = step.who
    if (who !== "owner" && who !== "supervisor" && who !== "delegate" && operatorOfEntry(who) === undefined) {
      throw new Error(`a responder is owner, operator://<ref>, supervisor or delegate, not "${who}"`)
    }
    out.push({ who, ...(timeout !== undefined ? { timeoutMs: timeout } : {}) })
  }
  return out
}

const isRequesterIdentity = (record: ApprovalRecord, identity: string): boolean =>
  identity !== "owner" && isRequesterOperator(record, identity)

/** The distinct identities a step asks, in order: the requester never counts, one identity counts once. */
export function stepIdentities(step: ResponderStepRecord, ctx: StepContext): Array<string | undefined> {
  const entries = isGroupStep(step) ? step.all : [step.who]
  const seen = new Set<string>()
  const out: Array<string | undefined> = []
  for (const entry of entries) {
    const identity = entryIdentity(entry, ctx)
    if (identity !== undefined) {
      if (seen.has(identity)) continue
      seen.add(identity)
    }
    out.push(identity)
  }
  return out
}

/** Can this step be asked at all? A group that cannot be complete is skipped, never granted with fewer members. */
export function usableStep(record: ApprovalRecord, step: ResponderStepRecord, ctx: StepContext): boolean {
  const identities = stepIdentities(step, ctx)
  if (isGroupStep(step)) {
    return identities.length > 0 && identities.every(i => i !== undefined && !isRequesterIdentity(record, i))
  }
  if (step.who === "delegate") return true
  const [identity] = identities
  return identity !== undefined && !isRequesterIdentity(record, identity)
}

/** Index of the first usable step at or after `from`, or `responders.length` when none is left. */
export function firstUsableStep(record: ApprovalRecord, responders: readonly ResponderStepRecord[], from: number, ctx: StepContext): number {
  for (let index = Math.max(0, from); index < responders.length; index++) {
    if (usableStep(record, responders[index]!, ctx)) return index
  }
  return responders.length
}

export const currentIndexOf = (record: ApprovalRecord): number => record.responderStep?.index ?? 0

export const currentStepOf = (record: ApprovalRecord): ResponderStepRecord | undefined => record.responders?.[currentIndexOf(record)]

/**
 * The identity a member label names, read from what was written when the step began. A group's members and
 * a single step's identity are frozen at arrival (`pendingResponders`, `consents`, `approverOperator`): a
 * `supervisor` is never resolved again, so a parent that vanishes or changes operator mid-step changes nothing.
 */
export const identityOfLabel = (label: string): string | undefined => (label === "owner" ? "owner" : operatorOfEntry(label))

/** The members of the current group step, frozen: those who consented, then those still to consent. */
export function frozenMembers(record: ApprovalRecord): { done: string[]; pending: string[] } {
  const index = currentIndexOf(record)
  const done = (record.consents ?? []).filter(c => c.step === index).map(c => c.who)
  const pending = (record.pendingResponders ?? []).map(identityOfLabel).filter((i): i is string => i !== undefined)
  return { done, pending }
}

/** The identity of the current single step (`owner`, or the operator written at arrival), `undefined` for `delegate`. */
export function currentSingleIdentity(record: ApprovalRecord, step: SingleStep): string | undefined {
  if (step.who === "owner") return "owner"
  if (step.who === "delegate") return undefined
  return step.who === "supervisor" ? record.approverOperator : operatorOfEntry(step.who)
}

/** The identities that already consented to the current step. */
export function consentedIdentities(record: ApprovalRecord): Set<string> {
  const index = currentIndexOf(record)
  return new Set((record.consents ?? []).filter(c => c.step === index).map(c => c.who))
}

/** The record placed on step `index`: `pendingResponder` or `pendingResponders`, `approver`, the designated operator, the due date. */
export function placeOnStep(record: ApprovalRecord, index: number, nowMs: number, ctx: StepContext, defaultChannels: readonly string[]): ApprovalRecord {
  const { pendingResponder: _a, pendingResponders: _b, approverOperator: _c, responderStep: _d, ...rest } = record
  const responders = record.responders ?? []
  const step = responders[index]
  const startedAt = new Date(nowMs).toISOString()
  // The owner answers at any stage: a request that has only agents to ask still carries the human channels.
  const channels = rest.channels.length === 0 && !rest.personal ? [...defaultChannels] : rest.channels
  if (step === undefined) {
    return { ...rest, channels, approver: "human", responderStep: { index, startedAt } }
  }
  const dueAt = step.timeoutMs !== undefined ? new Date(nowMs + step.timeoutMs).toISOString() : undefined
  const place = { index, startedAt, ...(dueAt ? { dueAt } : {}) }
  if (isGroupStep(step)) {
    const done = new Set((record.consents ?? []).filter(c => c.step === index).map(c => c.who))
    const pending = stepIdentities(step, ctx).filter((i): i is string => i !== undefined && !done.has(i)).map(labelOfIdentity)
    return { ...rest, channels, approver: "human", pendingResponders: pending, responderStep: place }
  }
  const identity = entryIdentity(step.who, ctx)
  const agent = step.who !== "owner"
  return {
    ...rest,
    channels,
    approver: agent ? "agent" : "human",
    pendingResponder: step.who,
    ...(agent && identity !== undefined && identity !== "owner" ? { approverOperator: identity } : {}),
    responderStep: place,
  }
}

/** The step after the current one that can still be asked. */
export function advancedRecord(record: ApprovalRecord, nowMs: number, ctx: StepContext, defaultChannels: readonly string[]): ApprovalRecord {
  const responders = record.responders ?? []
  return placeOnStep(record, firstUsableStep(record, responders, currentIndexOf(record) + 1, ctx), nowMs, ctx, defaultChannels)
}

/** What an old setting reads as: `any` is `[delegate, owner]`, `agent` is `[delegate]`, a pinned operator is that operator then the owner. */
export function legacyResponders(record: ApprovalRecord): ResponderStepRecord[] | undefined {
  if (record.approverOperator !== undefined) return [{ who: record.approverOperator }, { who: "owner" }]
  if (record.approver === "any") return [{ who: "delegate" }, { who: "owner" }]
  if (record.approver === "agent") return [{ who: "delegate" }]
  return undefined
}

/** Operators the announcement of the current step must reach: the pending members, the designated operator, or `any` delegate. */
export function announceTargets(record: ApprovalRecord): { owner: boolean; operators: string[]; anyDelegate: boolean } {
  const approver = record.approver ?? "human"
  if (record.pendingResponders !== undefined) {
    return {
      owner: record.pendingResponders.includes("owner"),
      operators: record.pendingResponders.filter(m => m !== "owner").map(operatorOfEntry).filter((o): o is string => o !== undefined),
      anyDelegate: false,
    }
  }
  if (record.pendingResponder === "owner" || approver === "human") return { owner: true, operators: [], anyDelegate: false }
  if (record.approverOperator !== undefined) return { owner: false, operators: [record.approverOperator], anyDelegate: false }
  return { owner: approver === "any", operators: [], anyDelegate: approver === "agent" || approver === "any" }
}
