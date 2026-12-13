import type { SessionDescriptor } from "../session-descriptor.js"

/** The provisioning and background-preparation fields of a session, copied for a read view. */
export const provisioningView = (s: Pick<SessionDescriptor, "provisioning" | "worktreePreparation">) => ({
  ...(s.provisioning ? { provisioning: { ...s.provisioning } } : {}),
  ...(s.worktreePreparation ? { worktreePreparation: { ...s.worktreePreparation } } : {}),
})

type WorktreePreparationState = NonNullable<SessionDescriptor["worktreePreparation"]>

/**
 * Follows the background preparation (dependencies, type-checking setup) of
 * sessions whose worktree started from its sources alone: the latest state is
 * written onto the session descriptor, and the cancel hook registered for a
 * row fires once when the row ends.
 */
export function createWorktreePreparationTracker(
  rows: ReadonlyMap<string, { desc: SessionDescriptor }>,
  onChange: () => void,
) {
  const cancels = new Map<string, () => void>()
  return {
    /** Registers `cancel` for the row; runs it at once when the row is gone or already ended. */
    bind(id: string, cancel: () => void): void {
      const status = rows.get(id)?.desc.status
      if (status === "starting" || status === "running") cancels.set(id, cancel)
      else cancel()
    },
    report(id: string, state: WorktreePreparationState): void {
      const row = rows.get(id)
      if (!row) return
      row.desc.worktreePreparation = { ...state }
      onChange()
    },
    /** Runs and forgets the cancel hook of an ended row. */
    cancel(id: string): void {
      const cancel = cancels.get(id)
      cancels.delete(id)
      try {
        cancel?.()
      } catch {
        // A cancel hook must never break the exit funnel.
      }
    },
  }
}
