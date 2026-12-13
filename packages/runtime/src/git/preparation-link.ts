import type { SessionsRegistry } from "../sessions/contract.js"
import type { WorktreePreparation, WorktreePreparationState } from "./isolation.js"

/**
 * Ties the background preparation of a worktree that started from its sources
 * to the session row it belongs to: the preparation's state is reported onto
 * the row, and the row ending (or the spawn failing) aborts it.
 *
 * A synchronous spawn has no row yet when the preparation starts, so the
 * latest state is held and handed over by {@link bind} once the row exists.
 */
export function createPreparationLink(
  registry: Pick<SessionsRegistry, "bindWorktreePreparation" | "reportWorktreePreparation">,
) {
  let controller: AbortController | undefined
  let latest: WorktreePreparationState | undefined
  let rowId: string | undefined
  const bindRow = (id: string): void => {
    const owner = controller
    if (!owner) return
    rowId = id
    registry.bindWorktreePreparation(id, () => owner.abort())
  }
  return {
    /** Starts the preparation; `id` is the session row it reports to, when that row already exists. */
    start(preparation: WorktreePreparation, target: { id?: string; controller?: AbortController } = {}): void {
      const owner = target.controller ?? new AbortController()
      controller = owner
      if (target.id !== undefined) bindRow(target.id)
      preparation.start(owner.signal, state => {
        latest = state
        if (rowId !== undefined) registry.reportWorktreePreparation(rowId, state)
      })
    },
    /** Attaches a preparation started before its row existed, replaying the state it reached. */
    bind(id: string): void {
      if (!controller) return
      bindRow(id)
      if (latest) registry.reportWorktreePreparation(id, latest)
    },
    abort(): void {
      controller?.abort()
    },
    /** Aborts a preparation that never got attached to a row. */
    discardUnbound(): void {
      if (rowId === undefined) controller?.abort()
    },
  }
}
