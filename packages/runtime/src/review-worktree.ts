/**
 * Disposable review worktrees for the `maintain` workflow's reviewer agents
 * (`branch_gc_review_worktree`).
 *
 * A reviewer used to run in the user's LIVE checkout, and one ran
 * `git stash && git checkout <old branch>` there — stashing a human's WIP and
 * deleting the directory every later reviewer was spawned in. Each review now
 * gets its own detached worktree of the tip under review, outside the repo, so
 * a checkout/stash/reset there changes nothing anyone else uses.
 *
 * Every path this module touches must sit directly under
 * {@link reviewWorktreeRoot} — `remove` can never be pointed at the repo's
 * main worktree or at a human's linked worktree.
 */

import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

/** `<os tmpdir>/agentproto-maintain-review` — the only place review
 *  worktrees may live. The maintain workflow's `entry.mjs` names each one
 *  `<this>/<repoName>-<tip sha>` (same process, same tmpdir). */
export function reviewWorktreeRoot(): string {
  return join(tmpdir(), "agentproto-maintain-review")
}

/** `<reviewWorktreeRoot>/.probe` — the empty directory the maintain workflow's
 *  pre-flight probe turn runs in (it reads nothing). Dot-prefixed, so it is
 *  never a review worktree (`assertReviewWorktreePath` refuses it) and the
 *  worktree reaper never mistakes it for one. Its path must match
 *  `PROBE_CWD` in the repo-maintenance workflow entry. */
export function reviewProbeDir(): string {
  return join(reviewWorktreeRoot(), ".probe")
}

/**
 * The single read-only zone the probe turn needs: {@link reviewProbeDir}
 * itself (created on demand), and only when `path` IS that directory. The OS
 * tmp dir the probe used to run in is outside every app zone, so the spawn
 * was refused with `app_boundary_cwd_outside`; widening to the whole tmp dir
 * would expose every other tmp file, so the zone is the one empty leaf.
 */
export function reviewProbeReadZone(path: string): string | undefined {
  if (resolve(path) !== resolve(reviewProbeDir())) return undefined
  mkdirSync(reviewProbeDir(), { recursive: true })
  return canonical(reviewProbeDir())
}

function git(cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile("git", ["-C", cwd, ...args], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0
      done({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

/** Canonical form for comparing paths (macOS tmpdir is behind a symlink). */
function canonical(p: string): string {
  const abs = resolve(p)
  if (existsSync(abs)) return realpathSync(abs)
  const parent = dirname(abs)
  return existsSync(parent) ? join(realpathSync(parent), basename(abs)) : abs
}

/** Throws unless `path` is a direct child of {@link reviewWorktreeRoot}. */
export function assertReviewWorktreePath(path: string): string {
  // Exists from here on, so both sides canonicalize through the same symlinks.
  mkdirSync(reviewWorktreeRoot(), { recursive: true })
  const root = canonical(reviewWorktreeRoot())
  const p = canonical(path)
  if (dirname(p) !== root || basename(p).startsWith(".")) {
    throw new Error(`review worktree path must be a direct child of ${root} (got ${path})`)
  }
  return p
}

/** True when `path` is a (would-be) review worktree path. */
export function isReviewWorktreePath(path: string): boolean {
  try {
    assertReviewWorktreePath(path)
    return true
  } catch {
    return false
  }
}

/** Absolute paths of every worktree `git worktree list` reports for `repoRoot`. */
async function listWorktreePaths(repoRoot: string): Promise<string[]> {
  const res = await git(repoRoot, ["worktree", "list", "--porcelain"])
  if (res.code !== 0) throw new Error(`git worktree list failed: ${res.stderr.trim()}`)
  return res.stdout
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => canonical(l.slice("worktree ".length)))
}

/**
 * Create a detached worktree of `sha` at `path` (a stale one left by a
 * crashed run is replaced). Hooks are off — a repo's post-checkout hook has no
 * business running for a throwaway review tree.
 */
export async function addReviewWorktree(input: { repoRoot: string; path: string; sha: string }): Promise<{ path: string; sha: string }> {
  const path = assertReviewWorktreePath(input.path)
  if (!/^[0-9a-f]{7,64}$/i.test(input.sha)) throw new Error(`not a commit sha: ${input.sha}`)
  const repoRoot = canonical(input.repoRoot)
  if ((await listWorktreePaths(repoRoot)).includes(path) || existsSync(path)) {
    await removeReviewWorktrees({ repoRoot, paths: [path] })
  }
  const res = await git(repoRoot, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--quiet", path, input.sha])
  if (res.code !== 0) throw new Error(`git worktree add failed: ${res.stderr.trim() || res.stdout.trim()}`)
  return { path, sha: input.sha }
}

/**
 * Remove review worktrees (`git worktree remove --force`, then delete any
 * leftover directory) and `git worktree prune`. A path that is already gone
 * is fine — this runs from a workflow's `finally`, over every candidate.
 */
export async function removeReviewWorktrees(input: { repoRoot: string; paths: readonly string[] }): Promise<{ removed: string[] }> {
  const paths = input.paths.map(assertReviewWorktreePath)
  const repoRoot = canonical(input.repoRoot)
  const registered = new Set(await listWorktreePaths(repoRoot))
  const removed: string[] = []
  for (const path of paths) {
    if (path === repoRoot) throw new Error(`refusing to remove the repo's own worktree: ${path}`)
    const wasThere = registered.has(path) || existsSync(path)
    if (registered.has(path)) await git(repoRoot, ["worktree", "remove", "--force", "--force", path])
    await rm(path, { recursive: true, force: true })
    if (wasThere) removed.push(path)
  }
  await git(repoRoot, ["worktree", "prune"])
  return { removed }
}

/** `gitdir: <path>` file contents → the path (relative ones resolve against `base`). */
function readGitdirPointer(file: string, base: string): string | undefined {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(file, "utf8"))
    return m ? resolve(base, m[1]!) : undefined
  } catch {
    return undefined
  }
}

/**
 * Claude Code settings files of a repo's MAIN checkout, relative to it. Claude
 * Code started in a linked worktree loads `.claude/settings.local.json` from
 * the main checkout (and from its cwd); that file is untracked, so the
 * worktree has no copy of its own. When the read fails (EPERM: the main
 * checkout is a hidden zone, e.g. the daemon workspace), the ACP bridge
 * refuses to start the session ("Claude Code skipped the invalid settings
 * file …"). The main checkout's `settings.json` is NOT loaded there (only the
 * cwd's is, and the worktree has its own tracked copy), so it stays hidden.
 * Checked on Claude Code via the Agent SDK's `getSettings()` with invalid
 * JSON in both main-checkout files: only `settings.local.json` was reported.
 *
 * Exposure: the file becomes readable by the whole session (its native tools
 * and daemon file tools), not only by the settings loader; an OS sandbox
 * cannot tell the two apart. It is the operator's own file, and whatever it
 * carries that matters at run time (`env`, `apiKeyHelper` output) the loader
 * hands to the session anyway (`env` lands in the environment its tools
 * inherit). Same exposure as the host repo's `.claude/` re-opened by
 * `buildAppBoundary` (`HOST_REPO_CONFIG_ENTRIES`).
 */
export const MAIN_CHECKOUT_CLAUDE_SETTINGS: readonly string[] = [join(".claude", "settings.local.json")]

/** The {@link MAIN_CHECKOUT_CLAUDE_SETTINGS} files that exist in `mainCheckout`
 *  as regular files reached without a symlink (a symlink could point the
 *  session at any file the daemon can read). */
function mainCheckoutSettingsFiles(mainCheckout: string): string[] {
  const out: string[] = []
  for (const rel of MAIN_CHECKOUT_CLAUDE_SETTINGS) {
    const p = join(mainCheckout, rel)
    try {
      if (realpathSync(p) === p && statSync(p).isFile()) out.push(p)
    } catch {
      // Absent: nothing to re-open.
    }
  }
  return out
}

/**
 * The read-only fs zones a session working in review worktree `path` needs:
 * the worktree itself, its repo's git common dir (object store, refs:
 * every `git log/show/diff` reads them), and the Claude local settings file
 * of the repo's main checkout ({@link MAIN_CHECKOUT_CLAUDE_SETTINGS}; a file,
 * not `.claude/` itself, which can hold whole checkouts under
 * `.claude/worktrees/`). Undefined unless `path` is a real
 * review worktree, proven both ways: its `.git` file points at
 * `<common>/worktrees/<name>`, AND that admin dir's `gitdir` file points
 * back at `<path>/.git`. A `.git` file planted in the review root (OS tmp is
 * writable from most sandboxes) cannot forge the back-pointer inside a
 * repo it cannot write, so it cannot widen a boundary to an arbitrary tree.
 */
export function reviewWorktreeReadZones(
  path: string,
): { worktree: string; gitCommonDir: string; mainCheckoutSettings: string[] } | undefined {
  if (!isReviewWorktreePath(path)) return undefined
  const worktree = canonical(path)
  const adminDir = readGitdirPointer(join(worktree, ".git"), worktree)
  if (!adminDir || !existsSync(adminDir)) return undefined
  let backPointer: string
  try {
    // A bare path, unlike the worktree's own `gitdir: <path>` file.
    backPointer = resolve(adminDir, readFileSync(join(adminDir, "gitdir"), "utf8").trim())
  } catch {
    return undefined
  }
  if (canonical(backPointer) !== join(worktree, ".git")) return undefined
  const adminCanon = canonical(adminDir)
  if (basename(dirname(adminCanon)) !== "worktrees") return undefined
  const gitCommonDir = dirname(dirname(adminCanon))
  if (basename(gitCommonDir) !== ".git" || !existsSync(join(gitCommonDir, "objects"))) return undefined
  return { worktree, gitCommonDir, mainCheckoutSettings: mainCheckoutSettingsFiles(dirname(gitCommonDir)) }
}

/**
 * A review worktree path handed to a verdict tool → the repo it belongs to
 * (its main worktree), so a reviewer never needs the live repo's path: the
 * verdict store keys on the repo, and `repoLabel` is the path's basename.
 * Any other path is returned unchanged.
 */
export async function ownerRepoOfReviewWorktree(path: string): Promise<string> {
  if (!isReviewWorktreePath(path) || !existsSync(path)) return path
  const res = await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  const common = res.stdout.trim()
  if (res.code !== 0 || basename(common) !== ".git") return path
  return dirname(common)
}
