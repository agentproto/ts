/**
 * Placement-ladder rung rows.
 *
 * Every rung of `agent_start.placement.ladder` is an ordinary single-box spawn,
 * so a rung that cannot place the box settles its pending placeholder as a
 * VISIBLE `error` row (see `sandbox-boot.ts` / `session-spawn.ts`). Only the
 * LAST attempted rung's row is worth keeping: an intermediate rung's reason
 * already rides the ladder's final result (`details.attempts`), and one
 * `agent_start` must not leave N phantom error sessions in `session_list` and
 * in persisted state.
 *
 * The cleanup is deliberately LAZY and ID-SCOPED. A rung's row is forgotten
 * only when the walk actually reaches the NEXT rung (a walk that stops on a
 * non-advance failure keeps its row visible -- that row is the caller's whole
 * answer), and only the id that rung itself reported. Never a diff of the
 * shared registry: that would swallow an unrelated concurrent spawn's row.
 */

/** Structural subset of the sessions registry the cleanup needs. */
export interface RungRowRegistry {
  forget(id: string): boolean
}

export interface RungRowCleanup {
  /** Remember the `error` row a failed rung settled (its `errorRowId`). */
  track(result: { ok: boolean; details?: unknown }): void
  /** Forget the previous rung's row: called as the walk enters a NEXT rung. */
  dropSpent(): void
}

export function rungRowCleanup(registry: RungRowRegistry): RungRowCleanup {
  let spent: string | undefined
  return {
    track(result) {
      const id = result.ok ? undefined : (result.details as { errorRowId?: unknown } | undefined)?.errorRowId
      spent = typeof id === "string" && id.length > 0 ? id : undefined
    },
    dropSpent() {
      if (spent === undefined) return
      registry.forget(spent)
      spent = undefined
    },
  }
}
