/**
 * Canary branches (`canary/*`) are read-only, temporary evidence for full-main
 * CI runs. Maintenance (`branch gc`, `worktree gc`, leftover resolution) must
 * never delete, park, publish or reclaim them, nor close their PRs.
 */
export const CANARY_BRANCH_PREFIX = "canary/"

/**
 * True for a root-level `canary/<x>` branch name, and for the explicit ref
 * forms `refs/heads/canary/<x>` and `refs/remotes/<remote>/canary/<x>`.
 * Nested names (`feat/canary/x`), tags and bare `<remote>/canary/x` are not
 * canary: callers holding a remote-tracking ref pass its full refname.
 */
export function isCanaryBranch(name: string | null | undefined): boolean {
  if (!name) return false
  if (name.startsWith(CANARY_BRANCH_PREFIX)) return true
  if (name.startsWith(`refs/heads/${CANARY_BRANCH_PREFIX}`)) return true
  return /^refs\/remotes\/[^/]+\/canary\//.test(name)
}
