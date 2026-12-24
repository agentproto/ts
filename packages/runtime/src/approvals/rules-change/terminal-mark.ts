/**
 * The mark of a decision the operator gave at the terminal. The channel `operator_terminal` is not enough to decide by it: the decision must carry a mark, a value in
 * memory that only the confirmation route builds, and only after it has checked that the request carries the operator's own proof (`CallerProof.kind === "operator"`),
 * no `Origin`, no app call token. JSON carries no instance of this class, so no body, header or configuration can bring one.
 * Deliberately NOT re-exported by `index.ts`: the one importer of `mintTerminalMark` is `confirm-route.ts`, and a test holds that.
 */

const minted = new WeakSet<object>()

class TerminalMarkImpl {
  constructor() {
    minted.add(this)
    Object.freeze(this)
  }
}

export type TerminalMark = TerminalMarkImpl

/** The confirmation route only. */
export const mintTerminalMark = (): TerminalMark => new TerminalMarkImpl()

export const isTerminalMark = (value: unknown): value is TerminalMark => typeof value === "object" && value !== null && minted.has(value)
