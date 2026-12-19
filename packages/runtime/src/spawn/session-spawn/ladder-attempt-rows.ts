/**
 * Placement-ladder attempt rows.
 *
 * Every rung of `agent_start.placement.ladder` is an ordinary single-box spawn,
 * so a rung that cannot place the box settles its pending placeholder as a
 * VISIBLE `error` row (see `sandbox-boot.ts`/`session-spawn.ts`). Only the LAST
 * rung's failure is worth keeping: an intermediate rung's reason is already
 * recorded on the ladder's final result (`details.attempts`), and leaving one
 * phantom error session per attempt for a single `agent_start` puts N stray
 * rows in `session_list` and in persisted state.
 */

/** Structural subset of the sessions registry this helper needs. */
export interface LadderAttemptRowsRegistry {
  list(): ReadonlyArray<{ id: string; status: string }>
  forget(id: string): boolean
}

/** Forget every row a spent rung left behind: the ones that appeared since
 *  `beforeIds` was snapshotted, and only the settled `error` rows among them
 *  (a rung never leaves a live session). */
export function forgetSpentRungRows(
  registry: LadderAttemptRowsRegistry,
  beforeIds: ReadonlySet<string>,
): void {
  for (const row of registry.list()) {
    if (beforeIds.has(row.id) || row.status !== "error") continue
    registry.forget(row.id)
  }
}
