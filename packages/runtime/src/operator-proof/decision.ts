/**
 * One decision for the counter and the refusal: does this call, as this
 * caller, count as "would be refused" / get refused?
 *
 * A call is refused when its act is in `defaults.identity.anonymousOperator`
 * (by default approval answers, permission answers and pairing confirmation) and the caller is none of: a proven
 * operator, a proven session, a verified scope, a session of an app that came through its own access (kind `app`: that
 * access has its own closed list of tools), or a claim from a live session that
 * could not be given a token (rule 8: those are never refused whatever the
 * count says). A session that ended, was killed or lost its token is not one of
 * those.
 *
 * An owner-only tool or route requires a proven operator or a paired device
 * when its act is refused. A proven or claimed session cannot satisfy that check.
 */

import { AsyncLocalStorage } from "node:async_hooks"

import { wouldBeRefused, type CallerProof } from "./caller.js"
import { DEFAULT_REFUSED_ACTS } from "./acts.js"
import type { ReservedAct } from "./acts.js"
import { classifyClaim, type ClaimClass } from "./counts.js"
import { parseAnonymousOperator, peekRefusedActs, readIdentityStrictSync, refusedActs } from "./policy.js"

export interface CallVerdict {
  /** A host that closed this act would refuse this call. */
  refuse: boolean
  /** The claim class, when the call is a claim. */
  claimClass?: ClaimClass
}

/** Shared by the counter and the refusal. */
export function callVerdict(proof: CallerProof): CallVerdict {
  if (proof.kind === "claim") {
    const claimClass = classifyClaim(proof.claimedSessionId)
    return { refuse: claimClass !== "undelivered", claimClass }
  }
  return { refuse: wouldBeRefused(proof) }
}

/** Stable body of a refusal: a code, the act, a useful sentence. No secret, id or value. */
export interface OperatorProofRequired {
  error: "operator_proof_required"
  act: ReservedAct
  message: string
}

/** Why an act was refused, and where the owner can perform it. */
const WHERE_TO_ANSWER: Partial<Record<ReservedAct, string>> = {
  approval_card_decision:
    " Only the owner answers an approval. Answer it from its Telegram buttons, a paired device, " +
    "or the approval cards in Claude Desktop (`agentproto install-mcp --approvals`), " +
    "or `agentproto approvals confirm <id>` in a terminal on the machine that runs the daemon. " +
    "A policy waiting to commit: `agentproto policy ack <id> --approve` in a terminal on that machine.",
  permission_answer:
    " Only the owner answers a permission request or a parked workflow step. Answer a request from its Telegram buttons, a paired device, " +
    "or `agentproto permissions approve|deny <id>` in a terminal on the machine that runs the daemon " +
    "(a CLI pointed at a daemon on another machine is not proven). " +
    "From VS Code: update the agentproto extension, or use that command. " +
    "From an app opened by a Telegram link: your Telegram id must be in `approvals.humanTelegramIds`. " +
    "A workflow step: its approval card, or `agentproto workflow resolve <runId>` on that machine. " +
    "A supervising agent session answers its child with the `permissions_respond` tool, within its delegation.",
  device_pairing:
    " Confirm with `agentproto pair confirm <code>` in a terminal on the machine that runs the daemon, or from an already paired device.",
}

/** Fill the request's id into the command an approval refusal names. Only a well-formed id is echoed. */
export function namingRequest(refusal: OperatorProofRequired, id: unknown): OperatorProofRequired {
  if (refusal.act !== "approval_card_decision" || typeof id !== "string" || !/^apr_[A-Za-z0-9]{1,64}$/.test(id)) return refusal
  return { ...refusal, message: refusal.message.replace("confirm <id>", `confirm ${id}`) }
}

export function operatorProofRequired(act: ReservedAct): OperatorProofRequired {
  return {
    error: "operator_proof_required",
    act,
    message:
      `This daemon requires operator proof for "${act}". Use an up-to-date agentproto CLI or MCP bridge ` +
      "(they present it automatically); `agentproto operator-credential status` says whether this machine has one." +
      (WHERE_TO_ANSWER[act] ?? ""),
  }
}

const refusals = new Map<ReservedAct, { total: number; byProof: Record<string, number> }>()

/** Real refusals so far in this daemon run, per act. */
export function refusalCounts(): Record<string, { total: number; byProof: Record<string, number> }> {
  const out: Record<string, { total: number; byProof: Record<string, number> }> = {}
  for (const [act, c] of refusals) out[act] = { total: c.total, byProof: { ...c.byProof } }
  return out
}

export function resetRefusalCounts(): void {
  refusals.clear()
}

/** {@link refusalFor} for a caller that cannot wait, without counting: from the last read, else the file itself (unreadable: the default list). */
export function wouldRefuseNow(act: ReservedAct, proof: CallerProof | undefined): boolean {
  if (!proof || proof.kind === "operator" || proof.kind === "paired") return false
  let refused = peekRefusedActs()
  if (!refused) {
    const read = readIdentityStrictSync()
    const parsed = parseAnonymousOperator(read.state === "ok" ? read.identity?.anonymousOperator : undefined)
    // A setting that cannot be read in full never opens: the default acts stay closed, as at the answer itself.
    refused = read.state === "unreadable" || parsed.problems.length > 0 ? new Set([...parsed.refused, ...DEFAULT_REFUSED_ACTS]) : parsed.refused
  }
  return refused.has(act) && proof.kind !== "session" && proof.kind !== "scope" && proof.kind !== "app" && callVerdict(proof).refuse
}

// `true`: the call is the owner's answer. A string: why a link of the owner's account is not, added to the refusal.
const linkOwner = new AsyncLocalStorage<true | string>()

/** Run `fn` as the owner answering through an app link: only a permission request, and only what `fn` dispatches (`apps/link-owner-answer.ts`). */
export function runAsLinkOwner<T>(fn: () => T): T {
  return linkOwner.run(true, fn)
}

/** Run `fn` as is: a refused permission answer also says, and logs, `note`. */
export function runWithRefusalNote<T>(note: string, fn: () => T): T {
  return linkOwner.run(note, fn)
}

/**
 * The refusal this call gets, if any. `proof` is evaluated by the caller (for
 * an HTTP request, once the body was read). Counts the refusal.
 */
export async function refusalFor(act: ReservedAct, proof: CallerProof | undefined, ownerOnly = false): Promise<OperatorProofRequired | undefined> {
  if (!proof) return undefined
  const link = act === "permission_answer" ? linkOwner.getStore() : undefined
  if (link === true) return undefined
  if (!(await refusedActs()).has(act)) return undefined
  const refusal = refuseIf(act, proof, ownerOnly)
  if (!refusal || link === undefined) return refusal
  console.warn(`[app-link] permission answer refused. ${link}`)
  return { ...refusal, message: `${refusal.message} ${link}` }
}

/** Same, when the set of refused acts is already known. `ownerOnly`: see the module header. */
export function refuseIf(act: ReservedAct, proof: CallerProof, ownerOnly = false): OperatorProofRequired | undefined {
  if (proof.kind === "operator" || proof.kind === "paired") return undefined
  if (!ownerOnly) {
    if (proof.kind === "session" || proof.kind === "scope" || proof.kind === "app") return undefined
    if (!callVerdict(proof).refuse) return undefined
  }
  const c = refusals.get(act) ?? { total: 0, byProof: {} }
  c.total++
  c.byProof[proof.kind] = (c.byProof[proof.kind] ?? 0) + 1
  refusals.set(act, c)
  return operatorProofRequired(act)
}
