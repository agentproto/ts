/**
 * What the approvals engine does for the kind `rules_change`, kept out of `engine.ts`:
 *  - the kind is reserved: it opens only with the daemon's mark (`mark.ts`), and the engine remembers, in memory, which
 *    requests it opened that way; a proposal it did not open (or one that survived a restart) writes nothing;
 *  - after the owner's yes, it builds the proof of the human and runs the application once;
 *  - at start, a proposal approved but never applied is settled, never applied late (`settleAtStart`).
 */

import { createHumanProof, type HumanProof } from "../rules/human-proof.js"
import { ApprovalError, type ApprovalRecord } from "../types.js"
import { RULES_CHANGE_KIND, type RulesChangeOutcome } from "./kind.js"
import { isRulesChangeMark, type RulesChangeMark } from "./mark.js"
import { isTerminalMark } from "./terminal-mark.js"

/** The channel of a decision given at the terminal. Never enabled, never announced, never chosen by default, never named by a configuration or a rule: a request carries it only when the daemon opened it as a rules change. */
export const OPERATOR_TERMINAL_CHANNEL = "operator_terminal"
/** Who decided there. Only {@link createRulesChangeGlue}'s `actorFor` ever gives it, for a decision that carries the terminal mark. */
export const OPERATOR_TERMINAL_ACTOR = "operator:terminal"

export interface RulesChangeHooks {
  /** Write the approved proposal. */
  apply: (record: ApprovalRecord, payload: unknown, proof: HumanProof) => Promise<RulesChangeOutcome>
  /** Say what became of a proposal approved before a stop: written, or interrupted. Never writes. */
  settle: (record: ApprovalRecord, payload: unknown) => RulesChangeOutcome
}

export function createRulesChangeGlue(hooks: RulesChangeHooks | undefined) {
  const opened = new Set<string>()
  return {
    /** Refuse the reserved kind without the daemon's mark. */
    assertMayOpen(input: { kind: string; ruleChangeMark?: RulesChangeMark }): void {
      if (input.kind === RULES_CHANGE_KIND && !isRulesChangeMark(input.ruleChangeMark)) {
        throw new ApprovalError("field_not_allowed", `the kind "${RULES_CHANGE_KIND}" is reserved to the daemon's own tool, approval_rules_propose`)
      }
    },
    noteOpened(input: { kind: string; ruleChangeMark?: RulesChangeMark }, record: ApprovalRecord): void {
      if (input.kind === RULES_CHANGE_KIND && isRulesChangeMark(input.ruleChangeMark)) opened.add(record.id)
    },
    /**
     * What a request opened as a rules change may use besides the channels the host enabled: the terminal is added, to the channels and to the ones the owner is recognised on.
     * Any other request gets exactly what it had.
     */
    admitChannels(input: { kind: string; ruleChangeMark?: RulesChangeMark }, enabled: readonly string[], owner: readonly string[]): { enabledChannels: readonly string[]; ownerChannels: readonly string[] } {
      if (input.kind !== RULES_CHANGE_KIND || !isRulesChangeMark(input.ruleChangeMark)) return { enabledChannels: enabled, ownerChannels: owner }
      return { enabledChannels: [...enabled, OPERATOR_TERMINAL_CHANNEL], ownerChannels: [...owner, OPERATOR_TERMINAL_CHANNEL] }
    },
    /** The actor of a decision: the one the surface verified, except on the terminal, where it is the operator's and only for a decision that carries the mark (any other actor given there is dropped). */
    actorFor(channel: string, evidence: { actorId?: string; terminal?: unknown }): string | undefined {
      return channel === OPERATOR_TERMINAL_CHANNEL ? (isTerminalMark(evidence.terminal) ? OPERATOR_TERMINAL_ACTOR : undefined) : evidence.actorId
    },
    isTerminalOwner: (channel: string, actorId: string | undefined): boolean => channel === OPERATOR_TERMINAL_CHANNEL && actorId === OPERATOR_TERMINAL_ACTOR,
    /** The outcome to write on the record after the owner's yes, or `undefined` when this is not such a proposal. */
    async afterApproval(record: ApprovalRecord, payload: unknown, ownerDecided: boolean): Promise<RulesChangeOutcome | undefined> {
      if (record.kind !== RULES_CHANGE_KIND || !ownerDecided || record.decision === undefined) return undefined
      if (hooks === undefined || !opened.has(record.id)) {
        return { applied: false, reason: "not_opened_by_daemon", message: "this proposal was not opened by this daemon process (a restart in between?): nothing was written. Propose again." }
      }
      const proof = createHumanProof({ channel: record.decision.channel, actor: record.decision.actorId ?? record.decision.channel, decidedAt: record.decision.decidedAt })
      return hooks.apply(record, payload, proof).catch((err: unknown): RulesChangeOutcome => ({ applied: false, reason: "apply_failed", message: err instanceof Error ? err.message : String(err) }))
    },
    /** The proposals a stop left approved with no outcome, settled. */
    settleAtStart(records: Iterable<ApprovalRecord>, payloadOf: (id: string) => unknown): ApprovalRecord[] {
      const out: ApprovalRecord[] = []
      for (const r of records) {
        if (r.kind !== RULES_CHANGE_KIND || r.status !== "approved" || r.rulesOutcome !== undefined) continue
        out.push({ ...r, rulesOutcome: hooks === undefined ? { applied: false, reason: "interrupted", message: "the daemon stopped before this was applied" } : hooks.settle(r, payloadOf(r.id)) })
      }
      return out
    },
  }
}
