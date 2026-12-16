import { execGit } from "./exec.js"

/**
 * Detect whether a source checkout is shallow. Never throws: a git error or a
 * non-repository path yields `false`.
 */
export async function isShallowSourceCheckout(repoRoot: string): Promise<boolean> {
  try {
    const res = await execGit(repoRoot, ["rev-parse", "--is-shallow-repository"])
    return res.stdout.trim() === "true"
  } catch {
    return false
  }
}

/**
 * Detect a shallow source checkout. Worktrees cloned from a shallow checkout
 * do not share the source's object store and carry no history, which silently
 * degrades provisioning (a full repack per worktree) without any failure.
 *
 * Returns a human-readable warning when the checkout is shallow, otherwise
 * `null`. Never throws: a git error or a non-repository path yields `null`.
 */
export async function shallowSourceWarning(repoRoot: string): Promise<string | null> {
  if (!(await isShallowSourceCheckout(repoRoot))) return null
  return (
    `source checkout is shallow: worktrees cloned from it get no shared objects and no history ` +
    `(fix: git -C "${repoRoot}" fetch --unshallow)`
  )
}
