/**
 * The mark of a rules proposal the daemon opened itself. `approval_rules_propose`, the panel's send and the operator's request route mint it; it is a value in memory,
 * not a field a caller can send: JSON carries no instance of this class, so `approval_request` and `POST /approvals`
 * can never open the kind `rules_change` (the engine refuses it without the mark, like the sudo kind).
 * Deliberately NOT re-exported by `index.ts`.
 */

const minted = new WeakSet<object>()

class RulesChangeMarkImpl {
  constructor() {
    minted.add(this)
    Object.freeze(this)
  }
}

export type RulesChangeMark = RulesChangeMarkImpl

/** The daemon's own openers only. */
export const mintRulesChangeMark = (): RulesChangeMark => new RulesChangeMarkImpl()

export const isRulesChangeMark = (value: unknown): value is RulesChangeMark => typeof value === "object" && value !== null && minted.has(value)
