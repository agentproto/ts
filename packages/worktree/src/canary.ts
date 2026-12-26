/**
 * Canary branches (`canary/*`) are read-only, temporary evidence for full-main
 * CI runs. Maintenance (`branch gc`, `worktree gc`, leftover resolution) must
 * never delete, park, publish or reclaim them, nor close their PRs.
 */
export const CANARY_BRANCH_PREFIX = "canary/"

/**
 * True for `canary/<x>`, and for the same name seen through a remote-tracking
 * ref (`origin/canary/<x>`, `refs/heads/canary/<x>`, `refs/remotes/origin/canary/<x>`).
 */
export function isCanaryBranch(name: string | null | undefined): boolean {
  if (!name) return false
  const bare = name.replace(/^refs\/(?:heads|remotes)\//, "")
  return bare.startsWith(CANARY_BRANCH_PREFIX) || bare.replace(/^[^/]+\//, "").startsWith(CANARY_BRANCH_PREFIX)
}
