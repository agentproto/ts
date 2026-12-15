/**
 * Child lifecycle events a parent session can be notified of.
 *
 * `notifyParent` on a spawn generalizes the legacy crash-only
 * `notifyParentOnCrash` flag: `exited` is the unexpected-death set (a crash)
 * and stays implied whenever the list is non-empty; `turn-end` and
 * `awaiting-input` push the child's own progress into the parent.
 */
export type NotifyParentEvent = "turn-end" | "awaiting-input" | "exited"
