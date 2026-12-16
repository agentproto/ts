import { execGit } from "./exec.js"

/**
 * Detect a shallow source checkout. Worktrees cloned from a shallow checkout
 * do not share the source's object store and carry no history, which silently
 * degrades provisioning (a full repack per worktree) without any failure.
 *
 * Returns a human-readable warning when the checkout is shallow, otherwise
 * `null`. Never throws: a git error or a non-repository path yields `null`.
 */
export async function shallowSourceWarning(repoRoot: string): Promise<string | null> {
  try {
    const res = await execGit(repoRoot, ["rev-parse", "--is-shallow-repository"])
    if (res.stdout.trim() === "true") {
      return (
        `source checkout is shallow: worktrees cloned from it get no shared objects and no history ` +
        `(fix: git -C ${repoRoot} fetch --unshallow origin)`
      )
    }
    return null
  } catch {
    return null
  }
}
