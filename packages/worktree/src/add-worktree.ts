import { existsSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { execArgv, execGit } from "./exec.js"
import { ProvisionCancelledError } from "./provision-scheduler.js"

/** Waits between attempts, about 4s in total (before jitter). Git holds
 *  `config.lock` for milliseconds, so a longer wait means a stale lock. */
const RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 600, 800, 800, 1000]

/**
 * True when `git worktree add -b` lost the race for `.git/config.lock` while
 * recording the new branch's upstream. Git takes that lock without waiting.
 * Only "File exists" counts: a permission error will not fix itself.
 */
function isUpstreamConfigLockError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : ""
  return (
    /could not lock config file .*: File exists/i.test(message) &&
    /unable to write upstream branch configuration/i.test(message)
  )
}

/**
 * `git worktree add -b <branch> <path> <base>`, retried a bounded number of
 * times when another process holds the repo's config lock. A retry, unlike an
 * in-process queue, also covers other daemons, CLIs and plain git commands.
 * The lock itself is never touched: it belongs to whoever created it.
 *
 * Git creates the branch BEFORE it writes the upstream config, so the failed
 * attempt leaves the branch behind and no worktree. That branch is dropped
 * every time, both so the next attempt does not hit "already exists" and so
 * giving up leaves nothing half-created.
 */
export async function addWorktree(
  repoRoot: string,
  target: { branch: string; path: string; base: string },
  signal?: AbortSignal,
): Promise<void> {
  const { branch, path, base } = target
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new ProvisionCancelledError()
    try {
      // LANGUAGE=C keeps git's messages in English for the match below. Unlike
      // LC_ALL=C it leaves the character encoding of git's hooks alone.
      await execGit(repoRoot, ["worktree", "add", "-b", branch, path, base], { env: { LANGUAGE: "C" } })
      return
    } catch (err) {
      // An existing checkout means the message came from later on (e.g. a
      // post-checkout hook): the branch is in use, leave everything alone.
      if (!isUpstreamConfigLockError(err) || existsSync(join(path, ".git"))) throw err
      await dropUnusedBranch(repoRoot, branch).catch(() => {
        throw err // the lock error is the useful one, not the failed cleanup
      })
      const delay = RETRY_DELAYS_MS[attempt]
      if (delay === undefined) throw err
      // Jitter, so racing provisionings do not retry in step.
      await sleep(delay * (0.5 + Math.random()), undefined, { signal }).catch(() => {
        throw new ProvisionCancelledError()
      })
    }
  }
}

/** Delete the branch a failed attempt just created. `update-ref` rather than
 *  `branch -D`, which wants the very config lock that is held; the expected
 *  old value keeps a branch that has moved since. Already gone is fine. */
async function dropUnusedBranch(repoRoot: string, branch: string): Promise<void> {
  const ref = `refs/heads/${branch}`
  const found = await execArgv("git", ["rev-parse", "--verify", "--quiet", ref], repoRoot)
  if (found.exitCode !== 0) return
  await execGit(repoRoot, ["update-ref", "-d", ref, found.stdout.trim()])
}
