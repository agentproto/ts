/**
 * The request a proposed `approvals.rules` block opens, built once for every way of opening one (an agent's proposal, a draft of the panel).
 * The preview keeps the keys the approval page reads, and no other: `full`, `summary`, `changes`, `text`, `block`, `replaces`, `agentText`, and `notes`
 * (a list of texts shown first: what the page must know before the difference, never what an agent wrote).
 */

import type { ApprovalRequestInput } from "../engine.js"
import type { RulesDiff } from "./diff.js"
import { describeDiff, diffRules } from "./diff.js"
import { NO_SEAL, type ConfigCopy, type RulesChangePayload } from "./apply.js"
import { RULES_CHANGE_KIND } from "./kind.js"
import { hashRulesBlock } from "../rules/seal.js"

/** What the first seal does, said when nothing is sealed yet. */
export const FIRST_SEAL_NOTE =
  "Nothing is sealed yet. Sealing a first set of rules changes the answer for every call that no rule names: each of them is asked of the owner instead of following its present path. This change decides that for all of them, not only for the tools it names."

export interface RulesChangeSource {
  block: unknown
  /** The sealed block it starts from, when one is sealed. */
  sealedBlock: unknown
  baseHash: string
  copy: ConfigCopy
  copyHash: string
  proposedBy: string
  /** Texts shown first on the approval page. */
  notes?: readonly string[]
  /** The proposer's own words, shown as such. */
  reason?: string
  /** Who wrote them, when it is not an agent. */
  reasonBy?: string
}

export interface RulesChangeRequest {
  title: string
  preview: Record<string, unknown>
  payload: RulesChangePayload
  changes: RulesDiff & { lostFromUnsealedCopy: string[] }
}

export function rulesChangeRequest(s: RulesChangeSource): RulesChangeRequest {
  const diff = diffRules(s.sealedBlock, s.block)
  // The yes replaces the unsealed copy in the configuration too: what it holds and the change drops or loosens is shown.
  const lostDiff = s.copy.state === "block" && hashRulesBlock(s.copy.block) !== (s.baseHash === NO_SEAL ? "" : s.baseHash) ? diffRules(s.copy.block, s.block) : undefined
  const lostFromCopy = lostDiff === undefined ? [] : [...lostDiff.loosens, ...lostDiff.other]
  const summary = describeDiff(diff) + (lostFromCopy.length === 0 ? "" : `\nDisappears from the unsealed rules in the configuration (a yes replaces them):\n${lostFromCopy.map(l => `  ${l}`).join("\n")}`)
  const changes = { ...diff, lostFromUnsealedCopy: lostFromCopy }
  const notes = [...(s.baseHash === NO_SEAL ? [FIRST_SEAL_NOTE] : []), ...(s.notes ?? [])]
  return {
    title: `Change the approval rules (${diff.loosens.length} loosen, ${diff.tightens.length} tighten, ${diff.other.length} other)`,
    changes,
    payload: { block: s.block, hash: hashRulesBlock(s.block), baseHash: s.baseHash, copyHash: s.copyHash, proposedBy: s.proposedBy },
    preview: {
      // `full`: only a surface that shows all of it can take a yes. The short card sends the owner to the page.
      full: true,
      summary: "Open the approval page to read the whole change before you answer: this card shows only a part.",
      ...(notes.length > 0 ? { notes } : {}),
      changes,
      text: summary,
      block: s.block,
      replaces: s.baseHash === NO_SEAL ? "no sealed rules" : `sealed rules ${s.baseHash.slice(0, 12)}`,
      // The agent's own words, said to be so: nothing in them is checked.
      ...(s.reason !== undefined ? { agentText: { writtenBy: s.reasonBy ?? "the proposing agent, not checked", text: s.reason } } : {}),
    },
  }
}

export type RulesChangeOpening = Pick<ApprovalRequestInput, "kind" | "title" | "preview" | "payload">
export const openingOf = (r: RulesChangeRequest): RulesChangeOpening => ({ kind: RULES_CHANGE_KIND, title: r.title, preview: r.preview, payload: r.payload })
