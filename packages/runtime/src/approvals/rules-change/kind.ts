/** The request a proposed `approvals.rules` block opens. */
export const RULES_CHANGE_KIND = "rules_change"

/** What came of the owner's yes: written next to the decision, so the answer says whether anything was written. */
export interface RulesChangeOutcome {
  applied: boolean
  /** Why nothing was written: `seal_changed` (the sealed block moved since the proposal), `payload_mismatch`, `history_failed` (the block it replaces could not be kept), `apply_failed`. */
  reason?: string
  message?: string
}
