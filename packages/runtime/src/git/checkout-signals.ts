import { resolveWorktreeIdentity } from "./identity.js"

/**
 * Impure signal for the primary-checkout guard: is `cwd` inside the PRIMARY
 * checkout of a git repo, i.e. the clone itself rather than a linked worktree?
 * True when git's per-tree dir equals the repo's common dir (a linked worktree
 * has its own dir under `<common>/worktrees/`). Anything else — not a repo,
 * git missing, an error — is `false`: the guard is advisory, never a blocker.
 */
export async function isPrimaryCheckout(cwd: string): Promise<boolean> {
  const { execFile } = await import("node:child_process")
  const { resolve } = await import("node:path")
  return await new Promise<boolean>(done => {
    execFile(
      "git",
      ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      { timeout: 5000 },
      (err, stdout) => {
        if (err) return done(false)
        const [gitDir, commonDir] = stdout.trim().split("\n")
        done(
          gitDir !== undefined && commonDir !== undefined && resolve(gitDir) === resolve(commonDir),
        )
      },
    )
  })
}

/**
 * Impure signal for `decideWorktreeIsolation`: is `cwd` a SHARED, DIRTY
 * working tree the spawn would edit in place? True only when the tree has
 * uncommitted changes AND is not a daemon-provisioned worktree (which is
 * isolated by construction — its whole point is that the child edits it).
 *
 * Robust by design: a `cwd` outside any git repo, or a `git` that isn't on
 * PATH / errors, yields `false` (nothing to warn about) rather than throwing —
 * the warning is advisory, never a spawn blocker. Untracked files count as
 * dirty (bare `status --porcelain` reports them), matching the intuition that
 * a checkout with new untracked work is "in use".
 */
export async function isSharedDirtyCwd(cwd: string): Promise<boolean> {
  // A daemon-provisioned worktree (carries a provision marker ⇒ `worktreeId`)
  // is isolated ground the child is meant to own — never "shared". A bare
  // `git worktree add` tree has no marker, so it (like the primary checkout)
  // is treated as shared. Sync, filesystem-only — no subprocess.
  const identity = resolveWorktreeIdentity(cwd)
  if (identity?.worktreeId !== undefined) return false
  const { spawn } = await import("node:child_process")
  return await new Promise<boolean>(resolve => {
    let stdout = ""
    let settled = false
    const done = (v: boolean) => {
      if (!settled) {
        settled = true
        resolve(v)
      }
    }
    const child = spawn("git", ["-C", cwd, "status", "--porcelain"], {
      shell: false,
    })
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8")
    })
    // git missing / cwd not a repo (spawn error or non-zero exit) ⇒ not a
    // shared dirty tree we can warn about; stay quiet.
    child.on("error", () => done(false))
    child.on("close", code => done(code === 0 && stdout.trim().length > 0))
  })
}
