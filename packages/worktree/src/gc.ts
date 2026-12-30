/**
 * `gc` (PLAN.md §5, PR-D): plan → apply → salvage over the status engine's
 * classification (`status.ts`, PR-A). This module owns no new git knowledge
 * — it reuses `listGitWorktrees` / `computeWorktreeStatus` / `classify` for
 * every fact and `salvageWorktree` / `worktree.cleanup` (PR-C) for every
 * mutation. Its only original logic is sequencing the four safety layers
 * (PLAN.md §5.2):
 *
 *   1. `planGc` is pure read: it classifies every worktree and returns a
 *      plan. Nothing is mutated by calling it — the CLI's dry-run default
 *      *is* just "call planGc, print it, stop."
 *   2. `applyGc` re-derives each worktree's class from scratch immediately
 *      before touching it (a fresh `listGitWorktrees` + `computeWorktreeStatus`,
 *      not a reuse of the plan's stale snapshot) and refuses to act if the
 *      class changed since the plan was made.
 *   3. The actual removal is `worktree.cleanup` with NO discard flags for a
 *      reclaim-class entry — git's own non-`--force` refusal is the backstop
 *      this module leans on, never a force flag "just in case."
 *   4. A salvage-class entry is only ever touched via `salvageWorktree`
 *      followed by `worktree.cleanup` with both discard flags — snapshot
 *      first, removal only after the snapshot is durable (mirrors `worktree
 *      archive`'s CLI verb, PR-C).
 *
 * On top of the four layers, one classification fix: "clean" to git is not
 * "empty" — a worktree can hold gitignored files a removal deletes all the
 * same. `ignoredArtifacts` (default `DEFAULT_GC_IGNORED_ARTIFACTS`,
 * ignored-artifacts.ts) names the reconstructible ones; every OTHER ignored
 * entry makes the tree dirty (`preciousIgnored`, status.ts), so the worktree
 * salvages (archived, then removed only under `salvageDirty`) or holds — it
 * is never reclaimed as "clean" again.
 *
 * The main worktree (`repoRoot` itself) is never part of the plan: `git
 * worktree list`'s first entry is always the main checkout, and a repo
 * sitting on an up-to-date default branch is trivially `fresh ∧ clean` —
 * exactly what `reclaim` looks for. Git itself refuses to remove
 * the main working tree ("is a main working tree", verified empirically),
 * but this module doesn't lean on that as the only guard: the main worktree
 * is filtered out before classification even runs, so it can never appear
 * in a plan, let alone be attempted.
 *
 * One reclassification on top of `classify`'s three classes:
 * `resolveGcClass` promotes a clean, `unpushed` worktree from `hold` to
 * `reclaim` when every commit ahead of the default branch is a mechanical
 * dependency bump (subject AND cumulative diff both checked — see that
 * function's doc). It's applied identically at plan time and re-verified at
 * apply time (layer 2), so a worktree that grew a real commit in between is
 * still caught.
 *
 * Two holds this module layers ON TOP of `classify`, both read before the
 * classification rather than folded into it (a hold reason must survive to
 * the plan entry / apply outcome, which `classify`'s return type can't
 * carry): `protectedPaths` (a live session's cwd — see its section below)
 * and the recent-activity guard (`activeMinutes`, git index mtime — see
 * that section). Either one wins unconditionally: the worktree is `hold`,
 * never `reclaim`/`salvage`, at plan time and again in apply's layer-2
 * re-check.
 */

import { realpathSync } from "node:fs"
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path"
import { readFile, readdir, realpath, rm, stat } from "node:fs/promises"
import { runTool } from "@agentproto/driver"
import { isCanaryBranch } from "./canary.js"
import { classifyTipAgainstBase, type BranchVerdictStore } from "./branch-gc.js"
import { execArgv, execGit, withExecDeadline } from "./exec.js"
import { cleanupWorktreeTool } from "./tools/index.js"
import { worktreeProvider } from "./provider/index.js"
import { backupLocalFiles } from "./local-files.js"
import { salvageWorktree } from "./salvage.js"
import { discardProvenDirt, proveDirtCarriesNoWork, type DirtyNoWorkCase, type DirtyNoWorkProof } from "./dirty-no-work.js"
import { listPreciousIgnoredEntries, resolveGcIgnoredArtifacts } from "./ignored-artifacts.js"
import { sweepWorktreeTrash } from "./fast-remove.js"
import type { ForgeClient } from "./forge.js"
import { mapWithConcurrency } from "./concurrency.js"
import { newestMtimeOf } from "./content-scan.js"
import { readSessionsRegistry, type SessionRef } from "./provenance.js"
import {
  classify,
  DEFAULT_STATUS_CONCURRENCY,
  listGitWorktrees,
  computeWorktreeStatus,
  livenessSessionCount,
  RECENT_WRITE_HOLD_WINDOW_MS,
  type GitWorktreeRef,
  type IntegrationState,
  type LivenessState,
  type TreeState,
  type VerdictMemoStore,
  type WorktreeStatusEntry,
} from "./status.js"

const candidates = [worktreeProvider]

// ── classification (PLAN.md §5.1) ───────────────────────────────────────

export type GcClass = "reclaim" | "salvage" | "hold"

export interface ClassifyForGcOptions {
  /**
   * Kept so `--include-detached` keeps working. It no longer grants any
   * reclaim power: a detached HEAD is an anonymous branch and is reclaimed
   * only when `detachedInBase` proves its sha is contained in base, with or
   * without this flag. Every other hold reason — partial, open,
   * unknown(offline), gone-unexplained, diverged — is untouched by any flag.
   */
  includeDetached?: boolean
  /**
   * Proof, computed by `resolveGcClass` (`provenDetachedInBase`), that a
   * detached HEAD's sha is contained in base (ancestor, squash, patch, or the
   * head of a merged PR). Absent/false ⇒ a detached worktree is never
   * `reclaim` and never `salvage`: its commits may be reachable from nowhere
   * else.
   */
  detachedInBase?: boolean
  /** Threaded straight through to `classify`'s `RECENT_WRITE_HOLD_WINDOW_MS` guard. Defaults to `Date.now()`. */
  nowMs?: number
}

/**
 * gc's own classifier, layered on top of `classify` (status.ts) rather than
 * reimplementing it — reuse first (AGENTS.md, PLAN.md §0.6). `classify`
 * itself never lets a `fresh` worktree salvage, clean or not — that
 * invariant is load-bearing for `ls --status` and every other caller (see
 * its 2026-07-15 note) and stays untouched here. What `classify` cannot know
 * is gc-specific archival policy; two overrides live here instead:
 *   - a clean, idle DETACHED worktree whose sha is proven in base
 *     (`detachedInBase`) moves `hold` → `reclaim`; unproven stays `hold`.
 *   - the "plans-only" rule below: a no-commit worktree (`fresh`, or
 *     `detached` with `detachedInBase` — same gate, since a detached HEAD
 *     only has no commits of its own once it is proven in base) whose ONLY
 *     dirt is untracked files under `.plans/` moves `hold` → `salvage`, so
 *     `--salvage-dirty` archives the plan files (never discards them) instead
 *     of holding the worktree forever. Narrow on purpose: any OTHER dirt
 *     (even one non-`.plans/` file, or a tracked/staged change) leaves this
 *     untouched and `classify`'s ordinary `hold` stands.
 */
export function classifyForGc(
  tree: TreeState,
  integration: IntegrationState,
  liveness: LivenessState,
  options: ClassifyForGcOptions = {},
): GcClass {
  const idleOrUnreachable = liveness.state === "idle" || liveness.state === "daemon-unreachable"
  const detachedProven = integration.state === "detached" && options.detachedInBase === true
  if (detachedProven && tree.state === "clean" && idleOrUnreachable) return "reclaim"
  const noCommitsOfItsOwn = integration.state === "fresh" || detachedProven
  if (
    noCommitsOfItsOwn &&
    idleOrUnreachable &&
    tree.state === "dirty" &&
    tree.modified === 0 &&
    tree.staged === 0 &&
    tree.untracked > 0 &&
    tree.onlyUnder === ".plans/"
  ) {
    return "salvage"
  }
  return classify(tree, integration, liveness, options.nowMs).class
}

// ── dep-bump reclaim exemption ──────────────────────────────────────────
//
// A worktree whose only unpushed commits are a mechanical dependency bump
// (`chore(deps): weekly minor/patch bump`, re-run every week by every
// session that happens to pick it up) is not "unpushed work to protect" —
// it reproduces by re-running the routine, and 25 of these piling up as
// permanent `hold`s is exactly what emptied a 102GB external SSD of gc
// coverage. This is deliberately narrow and additive: it only ever promotes
// a worktree that `classifyForGc` already put in `hold` for the single
// reason `integration.state === "unpushed"` with a clean tree — every other
// hold reason (partial, open, diverged, gone-unexplained, unknown(offline),
// a dirty tree, `unpushed` while forge-unreachable — which can't happen, see
// `reconcileIntegration`) is completely untouched by this and still holds.

/**
 * The reclaim reasons this module can attach. `dep-bump` promotes a `hold`
 * to `reclaim` (see above). `orphan` and `prunable` are both different in
 * kind — neither ever starts from a `hold` verdict, because neither was
 * classified via `classify`'s three axes in the first place:
 *   - `orphan`: a directory physically present under the repo's worktree
 *     pool that `git worktree list` no longer knows about at all (see the
 *     "orphan reclaim" section below).
 *   - `prunable`: the mirror image — `git worktree list` still has a
 *     registration, but git itself already reports it `prunable` because
 *     the working directory is gone. Distinct from `orphan` on purpose: an
 *     orphan's directory is still there to lose (it just failed removal),
 *     so `reclaimOrphan` does `rm -rf`; a prunable entry's directory is
 *     already gone, so there's nothing to inspect and nothing to `rm` — the
 *     only irreversible thing history nearly did to it (deleting the branch)
 *     must not happen either. See "prunable reclaim" below.
 */
export type GcReclaimReason = "dep-bump" | "orphan" | "prunable" | "dirty-no-work" | InBaseReclaimReason

/**
 * `branch gc`'s proof tiers (`classifyTip`, branch-gc.ts) that promote a
 * clean, idle worktree out of `hold` when the forge can't: its branch's
 * CONTENT is provably in base even though no merged PR contains its tip (a
 * squash that went through another PR, a cherry-pick, a later reorg). See
 * "in-base promotion" below.
 */
export type InBaseReclaimReason = "squash-merged" | "patch-merged" | "content-merged"

// ── noise allowlist ─────────────────────────────────────────────────────
//
// Some dirt is not work. A worktree whose ONLY dirt is on this list reads
// `clean` to gc (`computeTreeState`'s `noisePaths`), so a merged one reclaims
// instead of sitting in `salvage` forever. Removal stays non-force:
// `reclaimOne` restores/deletes exactly the noise paths first, then plain
// `git worktree remove` — if anything else turned dirty in between, git still
// refuses. Every path here is safe to lose in a worktree that is merged or
// has no commits of its own:
//   - `package-lock.json` / `.opencode/package-lock.json`:
//     install churn — regenerated byte-for-byte by re-running the package
//     manager; agents on a fresh worktree trip over them constantly and the
//     churn is what pinned 20 no-commit worktrees as permanent `hold`s.
//   - `.claude/launch.json`: local dev launcher config, never shipped work.
//   - `pnpm-lock.yaml`, CONDITIONALLY: it is install churn only while no
//     `package.json` changed in the worktree. A lockfile edited next to a
//     `package.json` edit is a real dependency change, so the lockfile (and
//     the manifest) then stays ordinary dirt. See `conditionalNoisePaths` in
//     `computeTreeState`.

/** gc's default unconditional noise allowlist — overridable per call via `noisePaths` (`[]` disables it). */
export const DEFAULT_GC_NOISE_PATHS: readonly string[] = [
  "package-lock.json",
  ".opencode/package-lock.json",
  ".claude/launch.json",
]

/** Default noise that only counts while every `package.json` is unchanged (an install rewrite). */
export const DEFAULT_GC_CONDITIONAL_NOISE_PATHS: readonly string[] = ["pnpm-lock.yaml"]

/**
 * The noise inputs `computeWorktreeStatus` takes, from the caller's
 * `noisePaths`. Omitted ⇒ both defaults. An explicit list (the `--noise`
 * override, `[]` included) is taken literally and unconditionally: the
 * operator named those paths, so the conditional default steps aside.
 */
export function resolveGcNoise(noisePaths: readonly string[] | undefined): {
  noisePaths: readonly string[]
  conditionalNoisePaths: readonly string[]
} {
  if (noisePaths !== undefined) return { noisePaths, conditionalNoisePaths: [] }
  return { noisePaths: DEFAULT_GC_NOISE_PATHS, conditionalNoisePaths: DEFAULT_GC_CONDITIONAL_NOISE_PATHS }
}

// ── live-session-cwd protection ─────────────────────────────────────────
//
// `classify`'s liveness axis (`computeLiveness`, status.ts) already holds a
// worktree that has a live session's cwd inside it — but only when that
// session shows up in the sessions snapshot `computeWorktreeStatus` was
// given. A caller with a stronger, more direct source of truth (the
// daemon's own in-memory session registry, read at the exact instant gc
// runs, rather than a possibly-stale/incomplete on-disk snapshot) can name
// those cwds explicitly via `protectedPaths` — a belt-and-suspenders check
// that wins unconditionally, independent of `classify`'s snapshot-based
// verdict and computed BEFORE it (so a protected worktree never pays the
// dep-bump exemption's extra git spawns either).

/**
 * The hold reasons this module can attach, distinct from `classify`'s
 * snapshot-based holds. `classify-failed`: the plan could not finish reading
 * this worktree (a git/forge call failed or hung past
 * `PlanGcInput.worktreeTimeoutMs`); `GcPlanEntry.holdDetail` says why. A
 * worktree nobody could classify is never removed. `locked`: someone ran
 * `git worktree lock` on it, so it is kept on purpose.
 */
export type GcHoldReason = "live-session-cwd" | "canary-branch" | "locked" | "recent-activity" | "classify-failed"

/**
 * Why a worktree is kept, set on EVERY hold. `GcHoldReason` only covers the
 * guards of this module, and callers read its absence as "a reviewer may still
 * settle this one", so the ordinary holds are explained here instead.
 */
export type GcHeldBecause =
  | GcHoldReason
  /** A session is bound to it. */
  | "live-session"
  /** Modified, staged or untracked files. */
  | "uncommitted-changes"
  /** Only gitignored files that are not known build artifacts. */
  | "ignored-files"
  | "open-pr"
  /** Its PR merged, but the branch carries commits that PR does not have. */
  | "commits-beyond-merged-pr"
  | "pr-closed-unmerged"
  /** Commits on no merged PR (pushed or not). */
  | "unmerged-commits"
  | "detached-head"
  /** The forge could not be asked, or git no longer sees the entry as the plan did. */
  | "unknown"

/** The hold of a locked worktree; `reason` is what was given to git, `""` when nothing was. */
function lockedHold(reason: string): { holdReason: "locked"; heldBecause: "locked"; holdDetail?: string } {
  return { holdReason: "locked", heldBecause: "locked", ...(reason ? { holdDetail: reason } : {}) }
}

/** The one reason to report for a held worktree: what someone would have to settle first. */
export function heldBecause(entry: Pick<GcPlanEntry, "holdReason" | "tree" | "integration" | "liveness">): GcHeldBecause {
  if (entry.holdReason) return entry.holdReason
  const { tree, integration, liveness } = entry
  if (liveness?.state === "sessions") return "live-session"
  if (tree?.state === "dirty") {
    // `untracked` counts every `preciousIgnored` entry too (computeTreeState).
    const ignored = tree.preciousIgnored?.length ?? 0
    const ignoredOnly = ignored > 0 && tree.modified + tree.staged === 0 && tree.untracked === ignored
    return ignoredOnly ? "ignored-files" : "uncommitted-changes"
  }
  switch (integration?.state) {
    case "open":
      return "open-pr"
    case "partial":
      return "commits-beyond-merged-pr"
    case "closed-unmerged":
      return "pr-closed-unmerged"
    case "pushed-no-pr":
    case "unpushed":
    case "local-only":
    case "gone-unexplained":
    case "diverged":
      return "unmerged-commits"
    case "detached":
      return "detached-head"
    default:
      return "unknown"
  }
}

/**
 * `true` iff `worktreePath` itself, or a subdirectory of it, is named by
 * `protectedPaths` — the same exact-or-subdirectory containment convention
 * as `sessionInWorktree` (provenance.ts), bounded by `sep` so a sibling like
 * `/a/bc` is never confused with `/a/b`. Compared as written and as the disk
 * names them: git lists a worktree as it was registered, which may go through a
 * link or use another case than the folder's own.
 */
export function isProtectedPath(worktreePath: string, protectedPaths: readonly string[] | undefined): boolean {
  if (!protectedPaths || protectedPaths.length === 0) return false
  const onDisk = (path: string): string => {
    try {
      return realpathSync.native(path)
    } catch {
      return path
    }
  }
  const holds = (worktree: string, path: string): boolean => path === worktree || path.startsWith(worktree + sep)
  const real = onDisk(worktreePath)
  return protectedPaths.some((p) => holds(worktreePath, p) || holds(real, onDisk(p)))
}

// ── recent-activity guard (git index mtime) ─────────────────────────────
//
// Every hold above needs a source of truth `classify` can read: a bound
// session (`computeLiveness`), dirt on disk (`computeTreeState`), a forge
// verdict. A worktree being edited by a human with an editor or a
// non-agentproto CLI has NONE of them — no bound session, its branch's PR
// already merged, tree whatever it is — yet it is being used right now, and
// `reclaim` would delete it out from under them. This is exactly the case
// the older `scripts/maintenance/branch-hygiene.mjs` guarded with one cheap
// filesystem signal: the worktree's own git index file.
//
// Why the index: every real interaction with a worktree rewrites
// `<gitdir>/index` — checkout, add, commit, and even a plain `git status`
// (which opportunistically refreshes it). So a young index mtime means
// "someone was in here within the window" regardless of what any session
// registry knows. It is deliberately a one-signal guard: it can only ever
// HOLD (never promote anything toward reclaim), and `activeMinutes <= 0`
// turns it off entirely.
//
// Ordering is load-bearing: `git status` WITH optional locks rewrites the
// index, so every call site below reads the mtime BEFORE it spawns
// `computeWorktreeStatus` — otherwise a sweep's own status read would make
// every worktree look freshly active forever. (`computeTreeState` already
// passes `--no-optional-locks` so a read must not write; the early read is
// the belt to that suspenders.)

/** Default recency window for the index-mtime guard, in minutes — `activeMinutes`, `0` disables it. */
export const DEFAULT_GC_ACTIVE_MINUTES = 60

/**
 * mtime (epoch ms) of `worktreePath`'s own git index — the path resolved by
 * git itself (`rev-parse --path-format=absolute --git-path index` run with
 * `-C worktreePath`, so GIT_DIR is that worktree's private gitdir — a linked
 * worktree keeps its index under `<common>/worktrees/<name>/index`, and a
 * relocated/alternate layout still resolves correctly rather than assuming
 * `.git/index` by hand). `null` when git or the filesystem can't answer: no
 * signal, no hold.
 */
async function worktreeIndexMtimeMs(repoRoot: string, worktreePath: string): Promise<number | null> {
  let indexPath: string | null
  try {
    const res = await execArgv(
      "git",
      ["-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-path", "index"],
      repoRoot,
    )
    if (res.exitCode !== 0) return null
    indexPath = res.stdout.trim() || null
  } catch {
    // Spawn-level failure (worktree vanished under us) proves nothing — no hold.
    return null
  }
  if (!indexPath) return null
  try {
    return (await stat(indexPath)).mtimeMs
  } catch {
    return null
  }
}

/**
 * `true` iff `worktreePath`'s own git index was written within the last
 * `activeMinutes` (default {@link DEFAULT_GC_ACTIVE_MINUTES}; `<= 0`
 * disables the guard entirely). Best-effort by design: an unreadable index
 * or a worktree that vanished mid-sweep yields `false`, never a throw — a
 * missing signal must not take a whole plan down, and must not hold either.
 * An mtime in the future (clock skew) reads as "just now", i.e. holds — the
 * conservative direction for a guard whose failure mode is a delayed gc.
 */
function activeWindowMs(activeMinutes: number | undefined): number {
  return (activeMinutes ?? DEFAULT_GC_ACTIVE_MINUTES) * 60_000
}

/** The index mtime read plus the guard's verdict on it — the mtime is kept so a plan can record it for the apply-time staleness check. */
interface IndexActivity {
  mtimeMs: number | null
  active: boolean
  /** Idle-window mode only: the newest commit or file time read, `null` when it could not be read. */
  contentMs?: number | null
}

/** Upper bound on files stat'ed per worktree by {@link worktreeContentActivityMs}. */
const CONTENT_ACTIVITY_MAX_FILES = 200_000

/**
 * Real content activity of a worktree (epoch ms): the newer of its last commit
 * and the newest mtime among its tracked and untracked-not-ignored files.
 * Deliberately blind to everything git itself touches — the index, `.git`,
 * `FETCH_HEAD`, packed refs, a fetch's object writes — and to ignored build
 * output: only what a person or agent actually committed or edited counts.
 * `null` when the files could not all be read (the caller holds) or when
 * neither signal exists. The stat loop runs on a worker thread
 * ({@link newestMtimeOf}), never on the caller's event loop.
 */
export async function worktreeContentActivityMs(repoRoot: string, worktreePath: string): Promise<number | null> {
  let newest: number | null = null
  const bump = (ms: number): void => {
    if (Number.isFinite(ms) && (newest === null || ms > newest)) newest = ms
  }
  try {
    const log = await execArgv("git", ["--no-optional-locks", "-C", worktreePath, "log", "-1", "--format=%ct", "HEAD"], repoRoot)
    if (log.exitCode === 0) bump(Number(log.stdout.trim()) * 1000)
  } catch {
    // vanished mid-sweep: no signal
  }
  try {
    const ls = await execArgv(
      "git",
      ["--no-optional-locks", "-C", worktreePath, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      repoRoot,
    )
    if (ls.exitCode !== 0) return null
    const scan = await newestMtimeOf(worktreePath, ls.stdout, CONTENT_ACTIVITY_MAX_FILES)
    if (scan.unreadable) return null
    if (scan.newestMs !== null) bump(scan.newestMs)
    // A truncated scan could miss the very write the guard exists to see: read as "just now" (hold).
    if (scan.truncated) bump(Date.now())
  } catch {
    // The files were not all read: an old commit alone does not prove the worktree idle.
    return null
  }
  return newest
}

async function readIndexActivity(
  repoRoot: string,
  worktreePath: string,
  activeMinutes: number | undefined,
  nowMs: number,
  minIdleHours?: number,
): Promise<IndexActivity> {
  const mtimeMs = await worktreeIndexMtimeMs(repoRoot, worktreePath)
  if (minIdleHours !== undefined && minIdleHours > 0) {
    // Idle-window mode: judged on commits and tracked/untracked file mtimes, never the index.
    const contentMs = await worktreeContentActivityMs(repoRoot, worktreePath)
    // No readable signal ⇒ hold: the destructive path never treats "unknown" as idle.
    return { mtimeMs, contentMs, active: contentMs === null || nowMs - contentMs < minIdleHours * 3_600_000 }
  }
  const windowMs = activeWindowMs(activeMinutes)
  return { mtimeMs, active: windowMs > 0 && mtimeMs !== null && nowMs - mtimeMs < windowMs }
}

/**
 * `true` iff the newest mtime among the worktree's modified/staged/untracked
 * files (`TreeState.newestMtimeMs`) is inside the window. The index only moves
 * on git operations; an editor saving a file moves none of them, so a
 * worktree being edited right now can have an index that is hours old.
 */
function isDirtyTreeRecentlyWritten(
  tree: TreeState,
  activeMinutes: number | undefined,
  nowMs: number,
  minIdleHours?: number,
): boolean {
  const windowMs = minIdleHours !== undefined && minIdleHours > 0 ? minIdleHours * 3_600_000 : activeWindowMs(activeMinutes)
  if (!(windowMs > 0) || tree.state !== "dirty" || typeof tree.newestMtimeMs !== "number") return false
  return nowMs - tree.newestMtimeMs < windowMs
}

/** The idle guards of one run, as the gc rules (or the caller) set them. */
interface IdleGuards {
  activeMinutes?: number
  minIdleHours?: number
  mergedIdleHours?: number
}

/**
 * The recent-activity verdict, once the worktree's status is known. A finished
 * worktree waits for `mergedIdleHours` instead of `minIdleHours`: its PR is
 * merged at a head that contains its tip, its tree is clean, and the daemon
 * says no session is in it, so removing it loses nothing. Anything less
 * certain (unpushed commits, dirt, an open PR, a daemon nobody asked) keeps
 * the full window. The short window only ever shortens the wait.
 */
function isRecentlyActive(
  activity: IndexActivity,
  status: { tree: TreeState; integration: IntegrationState; liveness: LivenessState },
  guards: IdleGuards,
  nowMs: number,
): boolean {
  const finished =
    status.integration.state === "merged" &&
    status.tree.state === "clean" &&
    status.liveness.state === "idle" &&
    status.liveness.daemonSessions === 0
  if (activity.active && finished && guards.mergedIdleHours !== undefined && typeof activity.contentMs === "number") {
    return nowMs - activity.contentMs < guards.mergedIdleHours * 3_600_000
  }
  return activity.active || isDirtyTreeRecentlyWritten(status.tree, guards.activeMinutes, nowMs, guards.minIdleHours)
}


/**
 * Mechanical dep-bump commit subjects: `chore(deps)` / `fix(deps)`, with or
 * without a scope (`chore(deps-dev)`, `fix(deps-optional)`, …). A commit
 * message is cheap to type and easy to lie in — this regex alone NEVER
 * licenses anything; `isMechanicalDepBumpRange` below only trusts it in
 * conjunction with the actual cumulative diff.
 */
const DEP_BUMP_SUBJECT_RE = /^(?:chore|fix)\(deps[\w-]*\):\s/

function isDepBumpSubject(subject: string): boolean {
  return DEP_BUMP_SUBJECT_RE.test(subject)
}

/** The only paths a mechanical dep bump is allowed to touch, matched by basename so a nested package's `package.json` counts too. */
const DEP_BUMP_ALLOWED_BASENAMES = new Set(["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "package.json"])

function isDepBumpAllowedPath(path: string): boolean {
  return DEP_BUMP_ALLOWED_BASENAMES.has(basename(path))
}

/**
 * Layer 3+4 of the exemption: EVERY commit ahead of `baseRef` must have a
 * dep-bump subject (`git log --format=%s`, two-dot range — exactly the
 * commits `aheadBy` counts, PLAN-comment on `readUpstreamTrack`), AND the
 * cumulative diff of that whole range (`git diff`, three-dot/merge-base
 * range, so it isolates the branch's own changes from anything `baseRef`
 * did independently in the meantime) must touch nothing but lockfiles and
 * `package.json`. Both checks run unconditionally together — a subject that
 * lies is cheap, a diff cannot lie, so the diff is the one that actually
 * gates. Two extra git spawns, only ever paid for a worktree that would
 * otherwise be `hold` for exactly `clean ∧ unpushed` — every other class
 * pays nothing.
 */
export async function isMechanicalDepBumpRange(repoRoot: string, baseRef: string, tipSha: string): Promise<boolean> {
  const [subjectsRes, diffRes] = await Promise.all([
    execArgv("git", ["-C", repoRoot, "log", "--format=%s", `${baseRef}..${tipSha}`], repoRoot),
    execArgv("git", ["-C", repoRoot, "diff", "--name-only", `${baseRef}...${tipSha}`], repoRoot),
  ])
  if (subjectsRes.exitCode !== 0 || diffRes.exitCode !== 0) return false

  const subjects = subjectsRes.stdout.split("\n").filter((line) => line.length > 0)
  if (subjects.length === 0) return false
  if (!subjects.every(isDepBumpSubject)) return false

  const files = diffRes.stdout.split("\n").filter((line) => line.length > 0)
  if (files.length === 0) return false
  return files.every(isDepBumpAllowedPath)
}

export interface ResolveGcClassOptions extends ClassifyForGcOptions {
  repoRoot: string
  /**
   * Run `branch gc`'s content ladder for a clean, idle worktree still in
   * `hold` (see "in-base promotion"). Default true.
   */
  inBaseCheck?: boolean
  /** The tip commit of the worktree being classified — `worktree.head`. */
  tipSha: string
  /**
   * The worktree's own path. Needed only for the dirty-no-work proof (see
   * "dirty, but no work" below); omitted ⇒ a dirty tree is never promoted.
   */
  worktreePath?: string
  /** Forge handle for the merged-PR-head tier of the detached proof. Omitted ⇒ that tier is skipped (never read as "no merged PR"). */
  forge?: ForgeClient
  /** Default `"origin/main"` — matches `reconcileIntegration`'s own default. */
  defaultBranchRef?: string
}

export interface ResolvedGcClass {
  class: GcClass
  /** Set only when `class === "reclaim"` via the dep-bump exemption rather than the ordinary merged/fresh path. */
  reclaimReason?: GcReclaimReason
  /** Set only with `reclaimReason: "dirty-no-work"`: the fresh proof, including the exact paths a removal must put back. */
  dirtyNoWork?: DirtyNoWorkProof
}

/**
 * `classifyForGc` plus the one async, git-touching layer on top: a clean,
 * `unpushed` worktree whose entire ahead range is a mechanical dep bump is
 * promoted from `hold` to `reclaim`. Every other class classifyForGc
 * returns is passed through untouched — this never widens any other hold
 * reason, and never touches git for a worktree it wouldn't otherwise hold
 * on `unpushed` alone.
 */
export async function resolveGcClass(
  tree: TreeState,
  integration: IntegrationState,
  liveness: LivenessState,
  options: ResolveGcClassOptions,
): Promise<ResolvedGcClass> {
  const baseRef = options.defaultBranchRef ?? "origin/main"
  let detachedProof: DetachedProof | null = null
  if (integration.state === "detached" && detachedProofApplies(tree, liveness)) {
    detachedProof = await provenDetachedInBase(options.repoRoot, baseRef, options.tipSha, options.forge)
  }
  const baseClass = classifyForGc(tree, integration, liveness, { ...options, detachedInBase: detachedProof !== null })
  if (tree.state === "dirty" && baseClass !== "reclaim") {
    const dirtyNoWork = await provenDirtyNoWork(tree, integration, liveness, options, baseRef, detachedProof !== null)
    if (dirtyNoWork) return { class: "reclaim", reclaimReason: "dirty-no-work", dirtyNoWork }
  }
  if (baseClass !== "hold") {
    const reason = detachedProof === "squash-merged" || detachedProof === "patch-merged" ? detachedProof : undefined
    return reason ? { class: baseClass, reclaimReason: reason } : { class: baseClass }
  }
  if (tree.state !== "clean") return { class: "hold" }

  if (integration.state === "unpushed" && (await isMechanicalDepBumpRange(options.repoRoot, baseRef, options.tipSha))) {
    return { class: "reclaim", reclaimReason: "dep-bump" }
  }
  if (options.inBaseCheck !== false) {
    const inBase = await provenInBase(integration, liveness, options.repoRoot, baseRef, options.tipSha)
    if (inBase) return { class: "reclaim", reclaimReason: inBase }
  }
  return { class: "hold" }
}

// ── dirty, but no work ──────────────────────────────────────────────────
//
// A dirty tree used to end the road to `reclaim` outright: `classify` only
// reclaims `tree = clean`, a `merged` dirty tree goes to `salvage` (skipped
// without `--salvage-dirty`), and every promotion in `resolveGcClass` above
// bails on `tree.state !== "clean"`. Some dirt carries no work, though, and
// the operator was left force-removing it by hand: an emptied checkout,
// turbo's self-written `AGENTS.md` block, changes that already landed on
// base through another PR. `proveDirtCarriesNoWork` (dirty-no-work.ts)
// proves those from content; this gate decides when it is worth asking:
//   - the branch's own commits are integrated: `merged`, `fresh`, a detached
//     HEAD proven in base, or `branch gc`'s in-base ladder;
//   - idle/daemon-unreachable liveness, and no dirty path written inside
//     `RECENT_WRITE_HOLD_WINDOW_MS` (same backstop as `classify`'s).
// Anything unproven keeps the class it already had.

async function provenDirtyNoWork(
  tree: TreeState,
  integration: IntegrationState,
  liveness: LivenessState,
  options: ResolveGcClassOptions,
  baseRef: string,
  detachedInBase: boolean,
): Promise<DirtyNoWorkProof | null> {
  if (!options.worktreePath || tree.state !== "dirty") return null
  // The proof reads `git status` WITHOUT `--ignored` — it can explain
  // unignored dirt only, never a precious ignored entry (status.ts's
  // `preciousIgnored`). Anything ignored-but-not-artifact keeps the class
  // `classify` already gave it: a "no work" proof must not license removing
  // bytes it never looked at.
  if (tree.preciousIgnored?.length) return null
  if (liveness.state !== "idle" && liveness.state !== "daemon-unreachable") return null
  const nowMs = options.nowMs ?? Date.now()
  if (typeof tree.newestMtimeMs === "number" && nowMs - tree.newestMtimeMs < RECENT_WRITE_HOLD_WINDOW_MS) return null
  const proof = await proveDirtCarriesNoWork(options.repoRoot, options.worktreePath, baseRef)
  if (!proof) return null
  if (integration.state === "merged" || integration.state === "fresh") return proof
  if (integration.state === "detached") {
    if (detachedInBase) return proof
    return (await provenDetachedInBase(options.repoRoot, baseRef, options.tipSha, options.forge)) ? proof : null
  }
  if (options.inBaseCheck === false) return null
  return (await provenInBase(integration, liveness, options.repoRoot, baseRef, options.tipSha)) ? proof : null
}

// ── in-base promotion ───────────────────────────────────────────────────
//
// `reconcileIntegration` only calls a branch `merged` when a merged PR's head
// contains its tip. Work that reached base any other way — squashed into a
// different PR, cherry-picked, moved by a later reorg — stays `diverged` /
// `local-only` / `pushed-no-pr` / … and holds forever. `branch gc`'s ladder
// proves those by content instead. Deliberately narrow:
//   - only a CLEAN tree (so nothing uncommitted can be lost; this never
//     licenses salvage — only a forge-confirmed `merged` does, see
//     `classify`'s 2026-07-15 note);
//   - only an idle/daemon-unreachable liveness (a live session still holds);
//   - never `open` (an open PR is always hold), never `unknown(offline)`
//     (can't rule out an open PR), never `detached` (no branch to reason
//     about).

const IN_BASE_PROMOTABLE: ReadonlySet<IntegrationState["state"]> = new Set([
  "partial",
  "closed-unmerged",
  "diverged",
  "pushed-no-pr",
  "unpushed",
  "local-only",
  "gone-unexplained",
])

async function provenInBase(
  integration: IntegrationState,
  liveness: LivenessState,
  repoRoot: string,
  baseRef: string,
  tipSha: string,
): Promise<InBaseReclaimReason | null> {
  if (!IN_BASE_PROMOTABLE.has(integration.state)) return null
  if (liveness.state !== "idle" && liveness.state !== "daemon-unreachable") return null
  try {
    const tip = await classifyTipAgainstBase(repoRoot, baseRef, tipSha)
    if (tip.status === "squash-merged" || tip.status === "patch-merged" || tip.status === "content-merged") return tip.status
    return null
  } catch {
    // An unresolvable base or a git error proves nothing — keep holding.
    return null
  }
}

// ── detached HEAD proof ─────────────────────────────────────────────────
//
// A detached HEAD is an anonymous branch: `git worktree remove` drops the
// only local ref to its commits, so reclaiming one whose sha is not in base
// can lose work (a worktree sitting on a remote branch's unmerged commits is
// the observed case). Same ladder as a branch tip, minus the content-coverage
// tier: ancestor, squash (`merge-tree --write-tree` == base tree), patch
// (`git cherry` all `-`), then a merged PR whose head IS the sha when the
// forge answers. Anything else, including a forge error, is "not proven".

type DetachedProof = "merged" | "squash-merged" | "patch-merged" | "merged-pr-head"

/** Cheap pre-gate so the ladder's git spawns are only paid for a detached worktree that could actually leave. */
function detachedProofApplies(tree: TreeState, liveness: LivenessState): boolean {
  if (liveness.state !== "idle" && liveness.state !== "daemon-unreachable") return false
  if (tree.state === "clean") return true
  return tree.state === "dirty" && tree.modified === 0 && tree.staged === 0 && tree.untracked > 0 && tree.onlyUnder === ".plans/"
}

async function provenDetachedInBase(
  repoRoot: string,
  baseRef: string,
  sha: string,
  forge: ForgeClient | undefined,
): Promise<DetachedProof | null> {
  try {
    const tip = await classifyTipAgainstBase(repoRoot, baseRef, sha)
    if (tip.status === "merged" || tip.status === "squash-merged" || tip.status === "patch-merged") return tip.status
  } catch {
    // A git error proves nothing; the forge tier below may still prove it.
  }
  if (!forge) return null
  try {
    const prs = await forge.pullRequestsForCommit(sha)
    if (prs.some((pr) => pr.merged && pr.headRefOid === sha)) return "merged-pr-head"
  } catch {
    // Forge unreachable proves nothing — keep holding.
  }
  return null
}

// ── plan ─────────────────────────────────────────────────────────────

export interface GcPlanEntry {
  path: string
  branch: string | null
  head: string
  /**
   * Absent for an orphan entry (`orphan: true`) or a prunable entry
   * (`prunable: true`) — git itself cannot answer the tree/integration/
   * liveness questions for a directory it no longer recognizes as a
   * worktree (orphan) or whose working directory is simply gone (prunable),
   * so this module never fabricates a value for them rather than reporting
   * a fact it can't actually check.
   */
  tree?: TreeState
  integration?: IntegrationState
  liveness?: LivenessState
  /** Classification per PLAN.md §5.1, after `--include-detached` (if set). */
  class: GcClass
  /** Set only when `class === "reclaim"` via the dep-bump exemption, the orphan reclaim path, or the prunable reclaim path — see `resolveGcClass` / `scanOrphanWorktreePaths` / `toPlanEntry`. */
  reclaimReason?: GcReclaimReason
  /** Set only when `class === "hold"` via `protectedPaths` (`isProtectedPath`) or the recent-activity guard (`activeMinutes`) — distinguishes this from an ordinary snapshot-based hold. */
  holdReason?: GcHoldReason
  /** With `holdReason: "classify-failed"`, the error or timeout that stopped classification; with `"locked"`, the reason given to `git worktree lock`, if any. */
  holdDetail?: string
  /** Set on every `hold` entry `planGc` returns: why it is kept, whichever rule decided. */
  heldBecause?: GcHeldBecause
  /**
   * Set only with `reclaimReason: "dirty-no-work"`: which sub-cases explained
   * the dirt and how many paths a removal will put back first, so a dry run
   * shows why a dirty worktree is leaving.
   */
  dirtyNoWork?: { cases: DirtyNoWorkCase[]; paths: number }
  /**
   * mtime (epoch ms) of the worktree's git index when the plan read it. `applyGc`
   * compares it with the index as it is at apply time and skips the entry as
   * stale when it moved: someone ran a git command in the worktree after the
   * plan was made, so the plan no longer describes it. Absent when the index
   * could not be read, and for orphan/prunable entries.
   */
  indexMtimeMs?: number
  /**
   * `true` only for a directory the orphan scan found: physically present
   * under the repo's worktree pool, but absent from `git worktree list`
   * (even after `git worktree prune`) — the interrupted-`worktree remove`
   * shape (module docblock's §5 note). Always paired with `class: "reclaim"`
   * and `reclaimReason: "orphan"`. Never set for a linked worktree, however
   * it classifies.
   */
  orphan?: boolean
  /**
   * `true` only for a linked worktree `git worktree list --porcelain` itself
   * already marked `prunable` — its working directory is gone, so none of
   * `classify`'s three axes were computed (no git command was ever run
   * against the dead path). Paired with `class: "reclaim"` and
   * `reclaimReason: "prunable"`, or with `class: "hold"` and a `holdReason`
   * when the worktree is on a protected `canary/*` branch — see "prunable reclaim" below `toPlanEntry`.
   */
  prunable?: boolean
}

export interface PlanGcInput {
  repoRoot: string
  repoName: string
  forge: ForgeClient
  memo: VerdictMemoStore
  defaultBranchRef?: string
  sessionsPath?: string
  includeDetached?: boolean
  now?: () => string
  /** See `ComputeWorktreeStatusInput.nowMs` (status.ts) — kept separate from `now`. Defaults to `Date.now()`. */
  nowMs?: number
  /**
   * The bucket directory this repo's worktrees are provisioned under — e.g.
   * `<worktrees.root>/<repoLabel>` (see `resolveWorktreesRoot` / `repoLabel`,
   * both resolved by the caller; this module does no root resolution of its
   * own, see the orphan-reclaim section below). When omitted, orphan
   * scanning is skipped entirely and `planGc`/`applyGc` behave exactly as
   * before — every existing caller that doesn't pass this sees zero change.
   */
  worktreesRoot?: string
  /**
   * Restrict the whole sweep to the linked worktrees checked out on one of
   * these branches. Every other worktree is left out of the plan: not read,
   * not classified, not touched. Orphan scanning is skipped too (an orphan
   * has no branch, and the scan prunes repo-wide). `[]` matches nothing;
   * omitted ⇒ every worktree, as before.
   */
  onlyBranches?: readonly string[]
  /**
   * Absolute paths (typically live session cwds) that must never be
   * classified `reclaim`/`salvage`, exact-or-subdirectory (`isProtectedPath`)
   * — see the "live-session-cwd protection" section above. Applies to both
   * linked worktrees and orphan-scan entries. Omitted ⇒ no additional
   * protection beyond `classify`'s own snapshot-based liveness axis.
   */
  protectedPaths?: string[]
  /** Noise allowlist (see "noise allowlist" above). Default `DEFAULT_GC_NOISE_PATHS`; `[]` disables it. */
  noisePaths?: readonly string[]
  /**
   * Basenames (and `*.ext` globs) of gitignored entries that are
   * reconstructible build artifacts (`node_modules`, `dist`, `.turbo`, caches
   * — see `DEFAULT_GC_IGNORED_ARTIFACTS`, `ignored-artifacts.ts`). A
   * worktree holding ignored entries that match NO pattern is `dirty`
   * (`preciousIgnored`): it salvages (or holds), never reclaims, so an
   * ignored data directory cannot be deleted with a "clean" worktree again.
   * Default: the baseline list; an explicit list (`[]` included) REPLACES it
   * (the baseline is not merged in — pass both lists to extend); `[]` counts
   * every ignored entry as dirt.
   */
  ignoredArtifacts?: readonly string[]
  /**
   * Minutes since the worktree's own git index was last written for the
   * recent-activity guard to hold it (see that section): younger than this
   * ⇒ `hold` with `holdReason: "recent-activity"`, never
   * `reclaim`/`salvage`. Default `DEFAULT_GC_ACTIVE_MINUTES` (60);
   * `0` disables the guard entirely.
   */
  activeMinutes?: number
  /**
   * Hours a worktree must have been idle (see `worktreeContentActivityMs`:
   * last commit and tracked/untracked file mtimes — never the git index or
   * anything a fetch touches) before gc may remove it. When set (> 0) it
   * replaces the index-mtime guard and `activeMinutes`.
   */
  minIdleHours?: number
  /**
   * Shorter idle window for a finished worktree: PR merged, tree clean, no
   * session according to the daemon. Only read with `minIdleHours`, and never
   * lengthens it. Omitted ⇒ `minIdleHours` applies to every worktree.
   */
  mergedIdleHours?: number
  /**
   * cwds of the sessions the daemon's registry reports alive right now. Fills
   * the liveness axis (`liveness.daemonSessions`, so `sessionCount` reflects
   * the registry rather than only the on-disk snapshot) and makes a worktree
   * with a live session `hold`. Omitted ⇒ the daemon was not consulted.
   */
  liveSessionCwds?: readonly string[]
  /** Worktrees classified at once. Default `DEFAULT_STATUS_CONCURRENCY` (status.ts); `1` is serial. */
  concurrency?: number
  /**
   * Ceiling on classifying ONE worktree, in ms. Past it, every git/gh child
   * that worktree spawned is killed and it is planned `hold` with
   * `holdReason: "classify-failed"`, so one slow or stuck worktree cannot
   * stall the plan. Default {@link DEFAULT_GC_WORKTREE_TIMEOUT_MS}; `0`
   * disables the ceiling.
   */
  worktreeTimeoutMs?: number
  /** Called as each worktree finishes, so a long sweep can report progress. */
  onProgress?: (done: number, total: number, path: string) => void
}

/** Default {@link PlanGcInput.worktreeTimeoutMs}: generous for a large tree plus a few forge round-trips. */
export const DEFAULT_GC_WORKTREE_TIMEOUT_MS = 180_000

/** `onlyBranches` (see `PlanGcInput`): undefined matches everything, a detached HEAD never matches a list. */
function onBranches(branch: string | null, onlyBranches: readonly string[] | undefined): boolean {
  return onlyBranches === undefined || (branch !== null && onlyBranches.includes(branch))
}

/** Every linked worktree of `repoRoot` except the main checkout itself — see the module docblock. */
async function linkedWorktreesOf(repoRoot: string): Promise<GitWorktreeRef[]> {
  const worktrees = await listGitWorktrees(repoRoot)
  return worktrees.filter((w) => w.path !== repoRoot)
}

// ── orphan reclaim ───────────────────────────────────────────────────────
//
// `linkedWorktreesOf` (and therefore every axis `classify` depends on) can
// only ever see what `git worktree list` reports — which is exactly the
// blind spot behind the 8GB/day leak this section exists for. A worktree
// removal interrupted mid-delete leaves the directory on disk but erases
// `<repoRoot>/.git/worktrees/<name>`, so git no longer has ANY record of it:
// `git worktree list` doesn't show it, `git status` inside it fails outright
// ("not a working tree"), and it is therefore invisible to gc forever,
// through no fault of the classify/reclaim/salvage engine above — that
// engine is working exactly as designed on the set of worktrees git still
// knows about.
//
// This section is deliberately narrow and conservative, matching the case
// its ownership check can actually prove:
//   1. A directory only ever counts as an orphan of THIS repo if its own
//      `.git` file's `gitdir:` pointer resolves inside `<repoRoot>`'s own
//      `.git/worktrees/` — `belongsToRepo` below. An unrelated directory
//      that happens to sit in the same pool (no `.git` pointer, or one that
//      points somewhere else entirely) is never touched, full stop.
//   2. `git worktree prune` runs first — cheap and safe — so a directory
//      that's merely mid-registration (not actually orphaned) resolves
//      itself before the scan concludes anything.
//   3. Once `git worktree list` still doesn't know about it after a prune,
//      there is nothing left that could "reclassify" it the way a linked
//      worktree can flip branches mid-session (`applyOne`'s layer 2): its
//      git identity is already gone, so nothing can merge it, push it, or
//      lose reachable history by removing it. The only thing at risk is
//      uncommitted working-tree state, and by definition git has already
//      lost the ability to act on that state through any of its own verbs —
//      the directory is no longer a working tree by git's own definition.
// Because of (3), an orphan is unconditionally `reclaim` — there is no
// `hold`/`salvage` axis to compute for it, and manufacturing one would be
// reporting a fact this module cannot actually check (see `GcPlanEntry`'s
// `tree`/`integration`/`liveness` doc).

/**
 * Absolute path to this repo's own `.git/worktrees` directory — every
 * linked worktree's `.git` file points at a child of this. Resolved via
 * `git rev-parse --git-common-dir` rather than assuming `<repoRoot>/.git`
 * literally, so a bare/alternate git layout is still handled correctly.
 */
async function gitWorktreesDir(repoRoot: string): Promise<string> {
  const res = await execArgv("git", ["-C", repoRoot, "rev-parse", "--git-common-dir"], repoRoot)
  if (res.exitCode !== 0) {
    throw new Error(
      `git rev-parse --git-common-dir failed in ${repoRoot} (exit ${res.exitCode}): ${res.stderr.trim()}`,
    )
  }
  return join(resolve(repoRoot, res.stdout.trim()), "worktrees")
}

/**
 * Reads a worktree directory's `.git` file (`gitdir: <path>`) and resolves
 * the target to an absolute path. `null` when the file is absent, unreadable,
 * or doesn't match the `gitdir:` pointer shape every linked worktree's `.git`
 * has (a plain directory with no `.git` at all is exactly the shape an
 * unrelated, not-ours directory has — see `belongsToRepo`).
 */
async function readGitdirPointer(worktreePath: string): Promise<string | null> {
  let raw: string
  try {
    raw = await readFile(join(worktreePath, ".git"), "utf8")
  } catch {
    return null
  }
  const match = raw.match(/^gitdir:\s*(.+?)\s*$/m)
  const target = match?.[1]
  if (!target) return null
  return resolve(worktreePath, target)
}

/**
 * `true` only when `worktreePath`'s `.git` pointer resolves inside
 * `repoRoot`'s own `.git/worktrees/` — the one signal the orphan scan trusts
 * before ever touching a directory. This is deliberately a string-prefix
 * check, not an existence check: for a genuine orphan, the specific
 * `.git/worktrees/<name>` subdirectory the pointer names is exactly what's
 * gone (that's the orphan condition), so requiring it to still exist would
 * make this check unable to ever confirm the one case it exists for.
 */
async function belongsToRepo(repoRoot: string, worktreePath: string): Promise<boolean> {
  const pointer = await readGitdirPointer(worktreePath)
  if (!pointer) return false
  let worktreesDir: string
  try {
    worktreesDir = await gitWorktreesDir(repoRoot)
  } catch {
    return false
  }
  const rel = relative(worktreesDir, pointer)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Resolves symlinks (`realpath`) so a path git reports and the same path
 * built by hand from a config-supplied root compare equal even when some
 * component along the way is a symlink (e.g. macOS's `/tmp` →
 * `/private/tmp`, or a temp-dir-backed test fixture) — falls back to plain
 * `resolve` for a path that doesn't exist (yet) rather than throwing.
 */
async function realOrResolved(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Discovery (plan time): every directory physically present under
 * `worktreesRoot` that both (a) `git worktree list` doesn't know about, even
 * after a `worktree prune`, and (b) genuinely belongs to `repoRoot` per
 * `belongsToRepo`. A `worktreesRoot` that doesn't exist yet (nothing has
 * ever been provisioned there) yields no orphans, not an error.
 */
async function scanOrphanWorktreePaths(repoRoot: string, worktreesRoot: string): Promise<string[]> {
  await execArgv("git", ["-C", repoRoot, "worktree", "prune"], repoRoot).catch(() => null)
  const linkedRefs = await linkedWorktreesOf(repoRoot)
  const linked = new Set(await Promise.all(linkedRefs.map((w) => realOrResolved(w.path))))
  const entries = await readdir(worktreesRoot, { withFileTypes: true }).catch(() => [])
  const orphans: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = resolve(worktreesRoot, entry.name)
    if (linked.has(await realOrResolved(candidate))) continue
    if (await belongsToRepo(repoRoot, candidate)) orphans.push(candidate)
  }
  return orphans
}

function makeOrphanPlanEntry(path: string, protectedPaths: readonly string[] | undefined): GcPlanEntry {
  if (isProtectedPath(path, protectedPaths)) {
    return { path, branch: null, head: "", class: "hold", holdReason: "live-session-cwd" }
  }
  return { path, branch: null, head: "", class: "reclaim", reclaimReason: "orphan", orphan: true }
}

/**
 * Apply-time re-check (layer 2, mirrored from `applyOne`'s TOCTOU guard for
 * linked worktrees): re-derive from scratch, immediately before touching
 * anything, rather than trusting the plan's stale snapshot.
 *   - `"gone"`: the directory no longer exists at all — a prior/concurrent
 *     gc pass (or the plan itself racing a manual `rm`) already finished the
 *     job. Reclaiming this is a no-op success, not a failure.
 *   - `"confirmed"`: still on disk, still un-linked after a fresh prune,
 *     `.git` pointer still resolves back to this repo — safe to remove.
 *   - `"not-orphan"`: something changed since the plan was made (most
 *     plausibly: it got re-registered, or the ownership check no longer
 *     passes) — refuse, exactly like `applyOne`'s `aborted-reclassified`.
 */
async function verifyOrphan(repoRoot: string, worktreePath: string): Promise<"gone" | "confirmed" | "not-orphan"> {
  if (!(await pathExists(worktreePath))) return "gone"
  await execArgv("git", ["-C", repoRoot, "worktree", "prune"], repoRoot).catch(() => null)
  const linked = await linkedWorktreesOf(repoRoot)
  const realWorktreePath = await realOrResolved(worktreePath)
  for (const w of linked) {
    if ((await realOrResolved(w.path)) === realWorktreePath) return "not-orphan"
  }
  return (await belongsToRepo(repoRoot, worktreePath)) ? "confirmed" : "not-orphan"
}

/**
 * Reclaim one orphan entry. No `worktree.cleanup` tool here — that tool
 * shells out to `git worktree remove`, which by definition refuses (or
 * simply doesn't know what to do with) a directory git has no record of;
 * plain recursive removal is the correct, and only, verb for something git
 * itself no longer considers a working tree. `{ recursive: true, force:
 * true }` is what makes this idempotent: a directory that's already gone,
 * or partially gone (the same half-deleted shape the orphan condition
 * itself comes from), is removed without error either way.
 */
async function reclaimOrphan(entry: GcPlanEntry, options: ApplyGcOptions): Promise<GcApplyOutcome> {
  const state = await verifyOrphan(options.repoRoot, entry.path)
  if (state === "not-orphan") {
    return { path: entry.path, branch: null, result: "aborted-reclassified", from: "reclaim", to: "hold", heldBecause: "unknown" }
  }
  let kept = {}
  if (state === "confirmed") {
    const local = await keepLocalFiles(options, { path: entry.path, branch: null }, true)
    if ("failed" in local) return local.failed
    kept = local.kept
    try {
      await rm(entry.path, { recursive: true, force: true })
    } catch (err) {
      return {
        path: entry.path,
        branch: null,
        result: "failed",
        message: err instanceof Error ? err.message : String(err),
      }
    }
  }
  // state === "gone": already removed — idempotent success, nothing to do.
  return { path: entry.path, branch: null, result: "reclaimed", reclaimReason: "orphan", ...kept }
}

// ── prunable reclaim: a registration git already knows is dead ─────────────
//
// `git worktree list --porcelain` itself emits a `prunable <reason>` line
// when a linked worktree's working directory is gone but its `.git/
// worktrees/<name>` registration is still intact (the mirror image of the
// orphan case above, where the registration is gone but the directory
// isn't). Before this section, `linkedWorktreesOf` still handed this entry
// to `computeWorktreeStatus`, which spawns `git status --porcelain=v2 -C
// <dead path>` and throws — a throw that escaped `planGc`'s loop entirely
// and took the whole plan down with it, for every worktree in the repo, not
// just the dead one.
//
// Classification here never runs a single git command against the dead
// path: git's own `prunable` line is trusted as-is (`GitWorktreeRef.prunable`,
// status.ts), never re-derived with `existsSync` or any filesystem check of
// our own. Reclaiming it is `git worktree prune` alone — no
// `cleanupWorktreeTool`/`git worktree remove` (which needs a working
// directory to operate on and would refuse or misbehave against one that's
// already gone), and critically no branch deletion: there is nothing left to
// inspect to decide a branch is safe to delete, so this path must never
// reach `reclaimOne`'s `deleteBranch: true`.

function makePrunablePlanEntry(worktree: GitWorktreeRef, protectedPaths: readonly string[] | undefined): GcPlanEntry {
  if (isProtectedPath(worktree.path, protectedPaths)) {
    return { path: worktree.path, branch: worktree.branch, head: worktree.head, class: "hold", holdReason: "live-session-cwd" }
  }
  if (isCanaryBranch(worktree.branch)) {
    return { path: worktree.path, branch: worktree.branch, head: worktree.head, class: "hold", holdReason: "canary-branch", prunable: true }
  }
  return {
    path: worktree.path,
    branch: worktree.branch,
    head: worktree.head,
    class: "reclaim",
    reclaimReason: "prunable",
    prunable: true,
  }
}

/**
 * Apply-time re-check (layer 2, mirrored from `verifyOrphan`): re-list from
 * scratch immediately before touching anything, rather than trusting the
 * plan's stale snapshot.
 *   - entry no longer listed at all: a prior/concurrent `gc` (or a plain
 *     `git worktree prune` run by something else) already finished the job —
 *     reclaiming this is a no-op success, not a failure.
 *   - still listed, still `prunable`: safe to prune.
 *   - still listed, no longer `prunable`: something changed since the plan
 *     was made (most plausibly: a new worktree got registered at the exact
 *     same path) — refuse, exactly like `applyOne`'s `aborted-reclassified`.
 */
async function reclaimPrunable(entry: GcPlanEntry, options: ApplyGcOptions): Promise<GcApplyOutcome> {
  const fresh = await listGitWorktrees(options.repoRoot)
  const stillThere = fresh.find((w) => w.path === entry.path)
  if (stillThere && isCanaryBranch(stillThere.branch)) return canaryRefusal({ ...entry, branch: stillThere.branch })
  if (stillThere && !stillThere.prunable) {
    // git stops calling a worktree prunable once it is locked.
    const now = stillThere.locked !== undefined ? lockedHold(stillThere.locked) : ({ heldBecause: "unknown" } as const)
    return { path: entry.path, branch: stillThere.branch, result: "aborted-reclassified", from: "reclaim", to: "hold", ...now }
  }
  if (stillThere) {
    try {
      await execGit(options.repoRoot, ["worktree", "prune"])
    } catch (err) {
      return {
        path: entry.path,
        branch: entry.branch,
        result: "failed",
        message: err instanceof Error ? err.message : String(err),
      }
    }
  }
  // Either just pruned above, or already gone by the time we re-listed —
  // either way, the registration is now clear and the branch is untouched.
  return { path: entry.path, branch: entry.branch, result: "reclaimed", reclaimReason: "prunable" }
}

async function toPlanEntry(
  repoRoot: string,
  forge: ForgeClient,
  defaultBranchRef: string | undefined,
  worktree: GitWorktreeRef,
  status: { tree: TreeState; integration: IntegrationState; liveness: LivenessState },
  includeDetached: boolean,
  nowMs: number,
  activity: { indexMtimeMs: number | null; recentlyActive: boolean },
  protectedPaths?: readonly string[],
): Promise<GcPlanEntry> {
  const entry = {
    path: worktree.path,
    branch: worktree.branch,
    head: worktree.head,
    tree: status.tree,
    integration: status.integration,
    liveness: status.liveness,
    ...(activity.indexMtimeMs !== null ? { indexMtimeMs: activity.indexMtimeMs } : {}),
  }
  if (isProtectedPath(worktree.path, protectedPaths)) {
    return { ...entry, class: "hold", holdReason: "live-session-cwd" }
  }
  // canary/* is read-only CI evidence: a worktree on it is never reclaimed.
  if (isCanaryBranch(worktree.branch)) return { ...entry, class: "hold", holdReason: "canary-branch" }
  if (worktree.locked !== undefined) {
    return { ...entry, class: "hold", ...lockedHold(worktree.locked) }
  }
  // Recent activity wins before classification even runs — it can only ever
  // hold, so there is no point paying the dep-bump/in-base git spawns for a
  // worktree that isn't leaving either way (same shape as the protectedPaths
  // check above it).
  if (activity.recentlyActive) {
    return { ...entry, class: "hold", holdReason: "recent-activity" }
  }
  const resolved = await resolveGcClass(status.tree, status.integration, status.liveness, {
    repoRoot,
    tipSha: worktree.head,
    worktreePath: worktree.path,
    forge,
    defaultBranchRef,
    includeDetached,
    nowMs,
  })
  return {
    ...entry,
    class: resolved.class,
    ...(resolved.reclaimReason ? { reclaimReason: resolved.reclaimReason } : {}),
    ...(resolved.dirtyNoWork
      ? { dirtyNoWork: { cases: resolved.dirtyNoWork.cases, paths: resolved.dirtyNoWork.paths.length } }
      : {}),
  }
}

/**
 * Run one worktree's classification under a deadline. Every git/gh child it
 * spawns inherits the deadline (`withExecDeadline`) and is killed when it
 * fires; the in-process ignored-entry walk stops on it too. A timeout or any
 * error yields a `hold` entry (`classify-failed`, with the reason) instead of
 * stalling or failing the whole plan: an unclassified worktree is kept.
 */
async function classifyWithin(
  worktree: GitWorktreeRef,
  timeoutMs: number,
  classifyOne: () => Promise<GcPlanEntry>,
): Promise<GcPlanEntry> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<never>((_, reject) => {
    if (timeoutMs <= 0) return
    timer = setTimeout(() => {
      const err = new Error(`classification timed out after ${timeoutMs}ms`)
      controller.abort(err)
      reject(err)
    }, timeoutMs)
    timer.unref()
  })
  try {
    return await Promise.race([withExecDeadline(controller.signal, classifyOne), expired])
  } catch (err) {
    controller.abort(err)
    return {
      path: worktree.path,
      branch: worktree.branch,
      head: worktree.head,
      class: "hold",
      holdReason: "classify-failed",
      holdDetail: err instanceof Error ? err.message : String(err),
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * The dry-run plan (PLAN.md §5.2 layer 1): classify every linked worktree,
 * mutate nothing. This is the human's decision surface — `gc` with no flags
 * is exactly "call this, print it, stop."
 */
export async function planGc(input: PlanGcInput): Promise<GcPlanEntry[]> {
  const includeDetached = Boolean(input.includeDetached)
  // One frozen instant for the whole plan's recent-write checks.
  const nowMs = input.nowMs ?? Date.now()
  const worktrees = (await linkedWorktreesOf(input.repoRoot)).filter((w) => onBranches(w.branch, input.onlyBranches))
  const noise = resolveGcNoise(input.noisePaths)
  const ignoredArtifacts = resolveGcIgnoredArtifacts(input.ignoredArtifacts)
  // One registry read for the whole sweep: liveness and provenance each used
  // to re-parse every sessions.json for every worktree.
  const sessionsRegistry = worktrees.length > 1 ? await readSessionsRegistry(input.sessionsPath) : undefined
  let done = 0
  const entries = await mapWithConcurrency(
    worktrees,
    input.concurrency ?? DEFAULT_STATUS_CONCURRENCY,
    async (worktree): Promise<GcPlanEntry> => {
      // git already told us this one is dead — classify it from that signal
      // alone, without spawning a single git command against its (nonexistent)
      // path. See the "prunable reclaim" section above `toPlanEntry`.
      if (worktree.prunable) {
        const entry = makePrunablePlanEntry(worktree, input.protectedPaths)
        input.onProgress?.(++done, worktrees.length, worktree.path)
        return entry
      }
      // git never calls a locked worktree prunable, even with its directory
      // gone (an unmounted disk): hold it before a git command fails in there.
      if (worktree.locked !== undefined && !(await pathExists(worktree.path))) {
        input.onProgress?.(++done, worktrees.length, worktree.path)
        return { path: worktree.path, branch: worktree.branch, head: worktree.head, class: "hold", ...lockedHold(worktree.locked) }
      }
      const entry = await classifyWithin(
        worktree,
        input.worktreeTimeoutMs ?? DEFAULT_GC_WORKTREE_TIMEOUT_MS,
        async (): Promise<GcPlanEntry> => {
          // Index mtime FIRST: `computeWorktreeStatus`'s `git status` rewrites the
          // index, so reading it after would report this sweep's own read as
          // recent activity. See the "recent-activity guard" section.
          const indexActivity = await readIndexActivity(input.repoRoot, worktree.path, input.activeMinutes, nowMs, input.minIdleHours)
          const status = await computeWorktreeStatus({
            repoRoot: input.repoRoot,
            repoName: input.repoName,
            worktree,
            forge: input.forge,
            memo: input.memo,
            defaultBranchRef: input.defaultBranchRef,
            sessionsPath: input.sessionsPath,
            now: input.now,
            nowMs,
            noisePaths: noise.noisePaths,
            conditionalNoisePaths: noise.conditionalNoisePaths,
            ignoredArtifacts,
            ...(input.liveSessionCwds ? { liveSessionCwds: input.liveSessionCwds } : {}),
            ...(sessionsRegistry !== undefined ? { sessionsRegistry } : {}),
          })
          return toPlanEntry(
            input.repoRoot,
            input.forge,
            input.defaultBranchRef,
            worktree,
            status,
            includeDetached,
            nowMs,
            {
              indexMtimeMs: indexActivity.mtimeMs,
              recentlyActive: isRecentlyActive(indexActivity, status, input, nowMs),
            },
            input.protectedPaths,
          )
        },
      )
      input.onProgress?.(++done, worktrees.length, worktree.path)
      return entry
    },
  )
  if (input.worktreesRoot && input.onlyBranches === undefined) {
    const orphanPaths = await scanOrphanWorktreePaths(input.repoRoot, input.worktreesRoot)
    for (const path of orphanPaths) entries.push(makeOrphanPlanEntry(path, input.protectedPaths))
  }
  return entries.map((e) => (e.class === "hold" ? { ...e, heldBecause: heldBecause(e) } : e))
}

// ── apply ────────────────────────────────────────────────────────────

export interface ApplyGcOptions {
  repoRoot: string
  repoName: string
  forge: ForgeClient
  memo: VerdictMemoStore
  defaultBranchRef?: string
  sessionsPath?: string
  includeDetached?: boolean
  /** Archive (salvage-then-remove) every salvage-class entry. Default false — salvage entries are left untouched. */
  salvageDirty?: boolean
  now?: () => string
  /** See `ComputeWorktreeStatusInput.nowMs` (status.ts) — kept separate from `now`. Defaults to `Date.now()`. */
  nowMs?: number
  /** Override for `~/.agentproto/worktree-salvage` — tests use a temp dir. */
  salvageRoot?: string
  /** See `PlanGcInput.protectedPaths` — re-checked here at apply time (layer 2), independent of what the plan entry says, so a stale plan can never remove a now-protected path. */
  protectedPaths?: string[]
  /** See `PlanGcInput.noisePaths`. */
  noisePaths?: readonly string[]
  /**
   * See `PlanGcInput.ignoredArtifacts` — re-read here at apply time (layer 2)
   * with the fresh status, so a worktree that grew a precious ignored entry
   * since the plan is refused (`aborted-reclassified`) rather than removed.
   */
  ignoredArtifacts?: readonly string[]
  /**
   * See `PlanGcInput.activeMinutes` — re-read here at apply time (layer 2),
   * immediately before the status re-classification, so a worktree whose
   * index was touched between plan and apply is held instead of removed.
   * Default `DEFAULT_GC_ACTIVE_MINUTES` (60); `0` disables the guard.
   */
  activeMinutes?: number
  /**
   * Hours a worktree must have been idle (see `worktreeContentActivityMs`:
   * last commit and tracked/untracked file mtimes — never the git index or
   * anything a fetch touches) before gc may remove it. When set (> 0) it
   * replaces the index-mtime guard and `activeMinutes`.
   */
  minIdleHours?: number
  /**
   * Shorter idle window for a finished worktree: PR merged, tree clean, no
   * session according to the daemon. Only read with `minIdleHours`, and never
   * lengthens it. Omitted ⇒ `minIdleHours` applies to every worktree.
   */
  mergedIdleHours?: number
  /** See `PlanGcInput.liveSessionCwds` — re-read at apply time (layer 2) so a session that started after the plan holds the worktree. */
  liveSessionCwds?: readonly string[]
  /**
   * The bucket directory this repo's worktrees are provisioned under — the
   * same value `planGc` takes. When passed, apply first fires
   * `sweepWorktreeTrash(worktreesRoot)` (fast-remove.ts): every leftover
   * `.trash/*` dir left behind by an interrupted background delete is
   * handed to a fresh detached `rm -rf` child, so a killed mid-delete
   * removal (crash, reboot) still converges — seconds of stale bytes at
   * apply time are harmless, and the sweep never blocks on the deletes.
   */
  worktreesRoot?: string
  /**
   * The reviewed tier: `hold`-class plan entries at `paths` are removed
   * WORKTREE ONLY (the branch is kept) when, re-checked at apply time, the
   * worktree is unchanged since the plan, clean, idle, has no open PR, and
   * the branch verdict store holds an agreeing verdict (`gate.agree`) for its
   * exact tip. Nothing about the branch is decided here: it is left for
   * `branch gc`'s reviewed rung and its line-coverage guard. Any check that
   * fails leaves the worktree untouched as `skipped-stale` with the reason.
   */
  reviewed?: { paths: readonly string[]; verdicts: BranchVerdictStore }
  /** See `PlanGcInput.onlyBranches` — plan entries on any other branch are dropped, so an earlier full plan cannot widen the run. */
  onlyBranches?: readonly string[]
  /**
   * The caller's last veto on a `reclaim` removal, asked after every check of
   * this module has passed and right before the worktree is removed: a reason
   * keeps it (`skipped-stale`), `null` lets it go. A throw keeps it too.
   */
  refuseRemoval?: (worktreePath: string) => Promise<string | null>
}

/**
 * `localFilesBackedUp`: machine-local files (`.env*`, `*.local.json`) that
 * differed from the main checkout and were copied to the salvage root before
 * the removal (local-files.ts).
 */
export type GcApplyOutcome =
  | { path: string; branch: string | null; result: "reclaimed"; reclaimReason?: GcReclaimReason; localFilesBackedUp?: string[] }
  | { path: string; branch: string | null; result: "salvaged"; salvageDir: string; localFilesBackedUp?: string[] }
  | { path: string; branch: string | null; result: "held"; holdReason?: GcHoldReason; holdDetail?: string; heldBecause: GcHeldBecause }
  /** Salvage-class, but `--salvage-dirty` was not passed: left untouched by design. */
  | { path: string; branch: string | null; result: "skipped-dirty" }
  /** Layer 2: re-classified at apply time to something other than the plan said — refuses rather than acting on a stale plan. */
  | { path: string; branch: string | null; result: "aborted-reclassified"; from: GcClass; to: GcClass; holdReason?: GcHoldReason; holdDetail?: string; heldBecause?: GcHeldBecause }
  /** The worktree named in the plan no longer exists (already removed by something else since the plan was made). */
  | { path: string; branch: string | null; result: "aborted-vanished" }
  /**
   * The worktree is still there and classifies the same, but its branch, HEAD
   * or git index changed since the plan was made, so the plan's verdict was
   * about a different state. Left untouched; `reason` says which check fired.
   */
  | { path: string; branch: string | null; result: "skipped-stale"; reason: string }
  /** Reviewed tier (`ApplyGcOptions.reviewed`): the worktree was removed, its branch kept for `branch gc` to judge. */
  | { path: string; branch: string | null; result: "removed-keep-branch"; localFilesBackedUp?: string[] }
  /** git itself (or the salvage snapshot) refused — the TOCTOU backstop actually firing, or a real I/O failure. */
  | { path: string; branch: string | null; result: "failed"; message: string }

/**
 * The last step before any removal: back up the machine-local files the main
 * checkout does not hold. `failed` means the caller must remove nothing.
 */
async function keepLocalFiles(
  options: ApplyGcOptions,
  worktree: { path: string; branch: string | null },
  orphan = false,
): Promise<{ kept: { localFilesBackedUp?: string[] } } | { failed: GcApplyOutcome }> {
  try {
    const paths = await backupLocalFiles({
      repoRoot: options.repoRoot,
      repoName: options.repoName,
      worktreePath: worktree.path,
      branch: worktree.branch,
      orphan,
      salvageRoot: options.salvageRoot,
      now: options.now,
    })
    return { kept: paths.length > 0 ? { localFilesBackedUp: paths } : {} }
  } catch (err) {
    return {
      failed: {
        path: worktree.path,
        branch: worktree.branch,
        result: "failed",
        message: `local files backup failed, nothing removed: ${err instanceof Error ? err.message : String(err)}`,
      },
    }
  }
}

async function findWorktree(repoRoot: string, path: string): Promise<GitWorktreeRef | null> {
  const worktrees = await linkedWorktreesOf(repoRoot)
  return worktrees.find((w) => w.path === path) ?? null
}

/**
 * Put every noise path back the way git's non-force removal needs it: a
 * tracked one restored to HEAD (index and working tree), an untracked one
 * deleted. Only ever the exact paths the fresh re-check reported as noise.
 */
async function discardNoise(repoRoot: string, worktreePath: string, noise: readonly string[]): Promise<void> {
  for (const path of noise) {
    const tracked = await execArgv("git", ["-C", worktreePath, "ls-files", "--error-unmatch", "--", path], repoRoot)
    if (tracked.exitCode === 0) {
      await execGit(repoRoot, ["-C", worktreePath, "checkout", "HEAD", "--", path])
    } else {
      await rm(join(worktreePath, path), { force: true })
    }
  }
}

async function reclaimOne(
  options: ApplyGcOptions,
  worktree: GitWorktreeRef,
  reclaimReason?: GcReclaimReason,
  tree?: TreeState,
  dirtyNoWork?: DirtyNoWorkProof,
): Promise<GcApplyOutcome> {
  // Final ignored re-check, inside the destructive primitive: a precious
  // ignored entry created since the layer-2 status read rewrites neither
  // HEAD nor the git index, so `staleSincePlan` cannot see it and git's own
  // non-force removal gate never looks at ignored files. Refuse instead of
  // renaming bytes this plan never accounted for to the trash.
  try {
    const preciousNow = await listPreciousIgnoredEntries(
      options.repoRoot,
      worktree.path,
      resolveGcIgnoredArtifacts(options.ignoredArtifacts),
    )
    if (preciousNow.length > 0) {
      return {
        path: worktree.path,
        branch: worktree.branch,
        result: "skipped-stale",
        reason: `gitignored entries not provably reconstructible appeared since the plan (${preciousNow.join(", ")})`,
      }
    }
  } catch (err) {
    return {
      path: worktree.path,
      branch: worktree.branch,
      result: "failed",
      message: `ignored-entries re-check failed, nothing removed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  const local = await keepLocalFiles(options, worktree)
  if ("failed" in local) return local.failed
  if (options.refuseRemoval) {
    let refused: string | null
    try {
      refused = await options.refuseRemoval(worktree.path)
    } catch (err) {
      refused = `removal check failed: ${err instanceof Error ? err.message : String(err)}`
    }
    if (refused !== null) return { path: worktree.path, branch: worktree.branch, result: "skipped-stale", reason: refused }
  }
  try {
    if (tree?.state === "clean" && tree.noise?.length) await discardNoise(options.repoRoot, worktree.path, tree.noise)
    // Same posture as the noise discard: only the exact paths the fresh
    // proof just listed, then the plain non-force removal below.
    if (dirtyNoWork) await discardProvenDirt(options.repoRoot, worktree.path, dirtyNoWork.paths)
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: {
        repoRoot: options.repoRoot,
        cwd: worktree.path,
        ...(worktree.branch ? { branch: worktree.branch } : {}),
        // Branch deletion only ever runs for a `reclaim`-class entry, which by
        // construction requires `integration ∈ {merged(*), fresh}` and
        // `tree = clean`, or dirt just proven to carry no work and put back
        // above (PLAN.md's invariant: branch -D only when there's nothing
        // uncommitted to lose, never a hold class).
        deleteBranch: true,
        // No discardUntracked/discardModified, ever, on this path (PLAN.md
        // §5.2 layer 3): `reclaim` means `tree = clean`, so plain `git
        // worktree remove` should succeed on its own; if the tree turned
        // dirty in the instant between the re-check above and this call, git
        // itself refuses and that refusal surfaces below as `failed` — never
        // a force flag "just in case."
      },
    })
  } catch (err) {
    return {
      path: worktree.path,
      branch: worktree.branch,
      result: "failed",
      message: err instanceof Error ? err.message : String(err),
    }
  }
  return {
    path: worktree.path,
    branch: worktree.branch,
    result: "reclaimed",
    ...(reclaimReason ? { reclaimReason } : {}),
    ...local.kept,
  }
}

async function salvageOne(
  options: ApplyGcOptions,
  worktree: GitWorktreeRef,
  preciousIgnored?: string[],
): Promise<GcApplyOutcome> {
  // The archive below holds undeclared ignored entries only, not the declared ones.
  const local = await keepLocalFiles(options, worktree)
  if ("failed" in local) return local.failed
  let salvageDir: string
  try {
    const result = await salvageWorktree({
      repoRoot: options.repoRoot,
      repoName: options.repoName,
      worktreePath: worktree.path,
      branch: worktree.branch,
      tipSha: worktree.head,
      slug: worktree.branch ?? basename(worktree.path),
      sessionsPath: options.sessionsPath,
      now: options.now,
      salvageRoot: options.salvageRoot,
      ...(preciousIgnored?.length ? { ignoredEntries: preciousIgnored } : {}),
      // Archive-time re-listing (salvage.ts): a precious ignored entry
      // created since the status read above rides into the archive instead
      // of being discarded with the removal.
      ignoredArtifacts: resolveGcIgnoredArtifacts(options.ignoredArtifacts),
    })
    salvageDir = result.dir
  } catch (err) {
    return {
      path: worktree.path,
      branch: worktree.branch,
      result: "failed",
      message: `salvage failed, nothing removed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  try {
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: {
        repoRoot: options.repoRoot,
        cwd: worktree.path,
        ...(worktree.branch ? { branch: worktree.branch } : {}),
        deleteBranch: true,
        // Both discard flags: the snapshot above is already durable (fsynced)
        // before this call, so nothing on disk is lost by discarding it here
        // (PLAN.md §5.2 layer 4 — salvage before discard).
        discardUntracked: true,
        discardModified: true,
      },
    })
  } catch (err) {
    return {
      path: worktree.path,
      branch: worktree.branch,
      result: "failed",
      message: `salvaged to ${salvageDir}, but removal failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  return { path: worktree.path, branch: worktree.branch, result: "salvaged", salvageDir, ...local.kept }
}

/** Why `entry` (a plan-time snapshot) no longer describes `fresh`, or `null` when nothing the plan recorded has moved. */
function staleSincePlan(entry: Pick<GcPlanEntry, "branch" | "head" | "indexMtimeMs">, fresh: GitWorktreeRef, indexMtimeMs: number | null): string | null {
  if (entry.branch !== fresh.branch) {
    return `branch changed since the plan (${entry.branch ?? "detached"} -> ${fresh.branch ?? "detached"})`
  }
  if (entry.head !== fresh.head) {
    return `HEAD moved since the plan (${entry.head.slice(0, 9)} -> ${fresh.head.slice(0, 9)})`
  }
  if (entry.indexMtimeMs !== undefined && indexMtimeMs !== null && entry.indexMtimeMs !== indexMtimeMs) {
    return "git index changed since the plan (a git command ran in the worktree)"
  }
  return null
}

function canaryRefusal(entry: GcPlanEntry): GcApplyOutcome {
  if (entry.class === "hold") return { path: entry.path, branch: entry.branch, result: "held", holdReason: "canary-branch", heldBecause: "canary-branch" }
  return { path: entry.path, branch: entry.branch, result: "aborted-reclassified", from: entry.class, to: "hold", holdReason: "canary-branch", heldBecause: "canary-branch" }
}

async function applyOne(entry: GcPlanEntry, options: ApplyGcOptions): Promise<GcApplyOutcome> {
  // Layer 2's own layer 2: re-checked first, ahead of every other branch
  // below (orphan or linked, whatever the plan's stale `class` says) — a
  // path named in `options.protectedPaths` is NEVER touched, even when the
  // plan itself was built before the path became protected (e.g. a session
  // started using this cwd after the plan was made but before apply ran).
  if (isProtectedPath(entry.path, options.protectedPaths)) {
    if (entry.class === "hold") {
      return { path: entry.path, branch: entry.branch, result: "held", holdReason: "live-session-cwd", heldBecause: "live-session-cwd" }
    }
    return {
      path: entry.path,
      branch: entry.branch,
      result: "aborted-reclassified",
      from: entry.class,
      to: "hold",
      holdReason: "live-session-cwd",
      heldBecause: "live-session-cwd",
    }
  }
  // canary/* is read-only CI evidence: whatever the (possibly stale or
  // transported) plan says, apply never reclaims, salvages or removes it.
  if (isCanaryBranch(entry.branch)) return canaryRefusal(entry)
  // Orphan entries never go through `findWorktree`/`computeWorktreeStatus`
  // below — those assume `git worktree list` still knows about the entry,
  // which is exactly what an orphan means it doesn't. See "orphan reclaim"
  // above `reclaimOrphan` for its own from-scratch TOCTOU re-check.
  if (entry.orphan) {
    return reclaimOrphan(entry, options)
  }
  // Prunable entries never go through `computeWorktreeStatus` below either —
  // that would spawn `git status` against a working directory that's gone,
  // the exact throw this whole path exists to avoid. See "prunable reclaim"
  // above `reclaimPrunable` for its own from-scratch TOCTOU re-check.
  if (entry.prunable) {
    return reclaimPrunable(entry, options)
  }
  if (entry.class === "hold" && options.reviewed?.paths.includes(entry.path)) {
    return removeReviewedHold(entry, options, options.reviewed.verdicts)
  }
  if (entry.class === "hold") {
    // Already held by the plan — nothing to re-check (a hold never removes
    // anything), but carry the plan's reason through to the outcome so a
    // reader of the apply run sees WHY.
    return {
      path: entry.path,
      branch: entry.branch,
      result: "held",
      ...(entry.holdReason ? { holdReason: entry.holdReason } : {}),
      ...(entry.holdDetail ? { holdDetail: entry.holdDetail } : {}),
      // A plan that crossed a transport has no axes left to explain it again.
      heldBecause: entry.heldBecause ?? heldBecause(entry),
    }
  }
  if (entry.class === "salvage" && !options.salvageDirty) {
    return { path: entry.path, branch: entry.branch, result: "skipped-dirty" }
  }

  // Recent-activity re-check (layer 2): the index mtime is read HERE, ahead
  // of the `git status` below it — a status read with optional locks would
  // rewrite the index and report this sweep's own read as fresh activity.
  // The verdict is applied after `resolveGcClass`, so an entry that
  // reclassified for its own reason still reports that reason first.
  const applyNowMs = options.nowMs ?? Date.now()
  const indexActivity = await readIndexActivity(options.repoRoot, entry.path, options.activeMinutes, applyNowMs, options.minIdleHours)
  // Layer 2 (PLAN.md §5.2): re-check immediately before touching anything.
  // Re-derive the worktree ref itself, not just its status — a branch can
  // flip between plan and apply (the rendezvous-deploy branch-flip mid-
  // session is the plan's own existence proof for this), so re-listing
  // `git worktree list` is required, not just recomputing against the
  // plan's stale (path, branch, head) tuple.
  const fresh = await findWorktree(options.repoRoot, entry.path)
  if (!fresh) {
    return { path: entry.path, branch: entry.branch, result: "aborted-vanished" }
  }
  // The worktree may have flipped onto a canary branch since the plan.
  if (isCanaryBranch(fresh.branch)) return canaryRefusal({ ...entry, branch: fresh.branch })
  // Locked since the plan: git would refuse the removal anyway, but only after
  // a salvage had archived it, and it would read as a failure.
  if (fresh.locked !== undefined) {
    return { path: entry.path, branch: fresh.branch, result: "aborted-reclassified", from: entry.class, to: "hold", ...lockedHold(fresh.locked) }
  }
  const status = await computeWorktreeStatus({
    repoRoot: options.repoRoot,
    repoName: options.repoName,
    worktree: fresh,
    forge: options.forge,
    memo: options.memo,
    defaultBranchRef: options.defaultBranchRef,
    sessionsPath: options.sessionsPath,
    now: options.now,
    ...resolveGcNoise(options.noisePaths),
    ignoredArtifacts: resolveGcIgnoredArtifacts(options.ignoredArtifacts),
    ...(options.liveSessionCwds ? { liveSessionCwds: options.liveSessionCwds } : {}),
  })
  // Re-resolved from scratch — including the dep-bump exemption, not just
  // `entry`'s stale plan-time verdict, so a worktree that picked up a real
  // (non-bump) commit between plan and apply is re-caught here, not just at
  // plan time.
  const resolved = await resolveGcClass(status.tree, status.integration, status.liveness, {
    repoRoot: options.repoRoot,
    tipSha: fresh.head,
    worktreePath: fresh.path,
    forge: options.forge,
    defaultBranchRef: options.defaultBranchRef,
    includeDetached: Boolean(options.includeDetached),
    nowMs: options.nowMs,
  })
  // Recent activity beats everything but an already-`hold` verdict: a
  // worktree someone is in right now is never reclaimed OR salvaged, however
  // fresh the plan was when it said otherwise.
  const recentlyActive = isRecentlyActive(indexActivity, status, options, applyNowMs)
  if (recentlyActive && resolved.class !== "hold") {
    return {
      path: entry.path,
      branch: fresh.branch,
      result: "aborted-reclassified",
      from: entry.class,
      to: "hold",
      holdReason: "recent-activity",
      heldBecause: "recent-activity",
    }
  }
  if (resolved.class !== entry.class) {
    return {
      path: entry.path,
      branch: fresh.branch,
      result: "aborted-reclassified",
      from: entry.class,
      to: resolved.class,
      ...(resolved.class === "hold" ? { heldBecause: heldBecause(status) } : {}),
    }
  }
  // Same class is not the same worktree: a branch flip between two merged
  // branches, a new commit on a still-merged branch, or any git write since
  // the plan all keep the class and would otherwise delete state the plan
  // never looked at.
  const stale = staleSincePlan(entry, fresh, indexActivity.mtimeMs)
  if (stale) return { path: entry.path, branch: fresh.branch, result: "skipped-stale", reason: stale }

  if (resolved.class === "reclaim") return reclaimOne(options, fresh, resolved.reclaimReason, status.tree, resolved.dirtyNoWork)
  // The only other class that reaches this point is "salvage" with
  // `options.salvageDirty` true (both earlier guards above already returned
  // for "hold" and for "salvage" without the flag). The fresh tree's
  // precious-ignored entries ride along: the salvage archives them before
  // anything is discarded (status.ts's `preciousIgnored`, salvage.ts's
  // `ignoredEntries`).
  return salvageOne(
    options,
    fresh,
    status.tree.state === "dirty" ? status.tree.preciousIgnored : undefined,
  )
}

/**
 * The reviewed tier (`ApplyGcOptions.reviewed`): remove a held worktree whose
 * branch a reviewer agreed carries nothing of value, keeping the branch. Every
 * fact the decision rests on is re-read here, immediately before the removal,
 * never taken from the plan: the worktree ref (branch, HEAD, index), its tree,
 * liveness and PR state, and the stored verdict for the tip as it is NOW.
 */
async function removeReviewedHold(entry: GcPlanEntry, options: ApplyGcOptions, verdicts: BranchVerdictStore): Promise<GcApplyOutcome> {
  const skip = (reason: string, branch: string | null = entry.branch): GcApplyOutcome => ({
    path: entry.path,
    branch,
    result: "skipped-stale",
    reason,
  })
  if (entry.holdReason) return skip(`held at plan time (${entry.holdReason})`)
  if (!entry.branch) return skip("detached HEAD: no branch for branch gc to judge")
  return removeWorktreeKeepBranch(entry, options, async (status, fresh) => {
    if (status.integration.state === "open") return `open PR #${status.integration.pr}`
    const verdict = await verdicts.get(options.repoName, fresh.head)
    if (!verdict) return `no stored verdict for tip ${fresh.head.slice(0, 9)}`
    if (verdict.gate?.agree !== true) return `stored verdict for tip ${fresh.head.slice(0, 9)} does not agree`
    return null
  })
}

/** A worktree and its status as they are right now, with gc's own noise and ignored-data rules; null when it is gone. */
export async function freshGcStatus(
  path: string,
  options: ApplyGcOptions,
  sessionsRegistry?: SessionRef[] | null,
): Promise<{ worktree: GitWorktreeRef; status: WorktreeStatusEntry } | null> {
  const worktree = await findWorktree(options.repoRoot, path)
  if (!worktree) return null
  const status = await computeWorktreeStatus({
    repoRoot: options.repoRoot,
    repoName: options.repoName,
    worktree,
    forge: options.forge,
    memo: options.memo,
    defaultBranchRef: options.defaultBranchRef,
    sessionsPath: options.sessionsPath,
    now: options.now,
    ...resolveGcNoise(options.noisePaths),
    ignoredArtifacts: resolveGcIgnoredArtifacts(options.ignoredArtifacts),
    ...(options.liveSessionCwds ? { liveSessionCwds: options.liveSessionCwds } : {}),
    ...(sessionsRegistry !== undefined ? { sessionsRegistry } : {}),
  })
  return { worktree, status }
}

/**
 * Remove a worktree and keep its branch, after re-reading everything the
 * decision rests on: the ref (branch, HEAD, index), a clean tree, no session,
 * no recent activity, no ignored data. `refuse` adds the caller's own
 * condition: the reason not to remove, or null.
 */
export async function removeWorktreeKeepBranch(
  entry: Pick<GcPlanEntry, "path" | "branch" | "head" | "indexMtimeMs">,
  options: ApplyGcOptions,
  refuse?: (status: WorktreeStatusEntry, fresh: GitWorktreeRef) => Promise<string | null>,
): Promise<GcApplyOutcome> {
  const skip = (reason: string, branch: string | null = entry.branch): GcApplyOutcome => ({
    path: entry.path,
    branch,
    result: "skipped-stale",
    reason,
  })
  if (isProtectedPath(entry.path, options.protectedPaths)) return skip("a live session is running in it")
  const nowMs = options.nowMs ?? Date.now()
  // Index mtime before the status read, as in `applyOne`.
  const indexActivity = await readIndexActivity(options.repoRoot, entry.path, options.activeMinutes, nowMs, options.minIdleHours)
  const read = await freshGcStatus(entry.path, options)
  if (!read) return { path: entry.path, branch: entry.branch, result: "aborted-vanished" }
  const { worktree: fresh, status } = read
  const stale = staleSincePlan(entry, fresh, indexActivity.mtimeMs)
  if (stale) return skip(stale, fresh.branch)
  if (fresh.locked !== undefined) return skip("locked on purpose (git worktree lock)", fresh.branch)
  if (status.tree.state !== "clean") return skip(`tree is ${status.tree.state}`, fresh.branch)
  if (status.liveness.state !== "idle" || livenessSessionCount(status.liveness) > 0) {
    return skip(`not idle (liveness ${status.liveness.state})`, fresh.branch)
  }
  if (indexActivity.active) return skip("recent activity in the worktree", fresh.branch)
  const refused = (await refuse?.(status, fresh)) ?? null
  if (refused !== null) return skip(refused, fresh.branch)
  // Final ignored re-check, same as `reclaimOne`'s: the reviewed removal is
  // the same destructive primitive, and a precious ignored entry created
  // since the status read is invisible to every guard above it.
  try {
    const preciousNow = await listPreciousIgnoredEntries(
      options.repoRoot,
      fresh.path,
      resolveGcIgnoredArtifacts(options.ignoredArtifacts),
    )
    if (preciousNow.length > 0) {
      return skip(
        `gitignored entries not provably reconstructible appeared since the plan (${preciousNow.join(", ")})`,
        fresh.branch,
      )
    }
  } catch (err) {
    return { path: fresh.path, branch: fresh.branch, result: "failed", message: `ignored-entries re-check failed, nothing removed: ${err instanceof Error ? err.message : String(err)}` }
  }
  const local = await keepLocalFiles(options, fresh)
  if ("failed" in local) return local.failed
  try {
    if (status.tree.noise?.length) await discardNoise(options.repoRoot, fresh.path, status.tree.noise)
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      // Worktree only, never `deleteBranch`: the branch is judged by `branch gc`
      // (reviewed rung + line-coverage guard + restore log), not by this path.
      // No discard flags: a tree that got dirty since the re-check makes git refuse.
      input: { repoRoot: options.repoRoot, cwd: fresh.path, deleteBranch: false },
    })
  } catch (err) {
    return { path: fresh.path, branch: fresh.branch, result: "failed", message: err instanceof Error ? err.message : String(err) }
  }
  return { path: fresh.path, branch: fresh.branch, result: "removed-keep-branch", ...local.kept }
}

/**
 * Execute a plan (PLAN.md §5.2 layers 2–4). Every entry is re-classified
 * from scratch immediately before it's touched; a `hold` entry is never
 * touched, a `salvage` entry is only touched when `salvageDirty` is true,
 * and every removal goes through `worktree.cleanup` — never a hand-rolled
 * `git worktree remove`.
 */
export async function applyGc(plan: readonly GcPlanEntry[], options: ApplyGcOptions): Promise<GcApplyOutcome[]> {
  // Leftover `.trash/*` from a rename-removal whose background delete died
  // (crash/reboot) — fire a fresh detached `rm -rf` per dir and move on; the
  // sweep never blocks the apply (see `sweepWorktreeTrash`, fast-remove.ts).
  if (options.worktreesRoot) sweepWorktreeTrash(options.worktreesRoot)
  const outcomes: GcApplyOutcome[] = []
  for (const entry of plan) {
    if (!onBranches(entry.branch, options.onlyBranches)) continue
    outcomes.push(await applyOne(entry, options))
  }
  return outcomes
}

// ── single-worktree reclaim (session exit-time auto-reclaim) ───────────────
//
// A policy-provisioned (implicit) worktree — one `decideWorktreeIsolation`'s
// `"always"` branch minted for a caller who never asked to keep it (see that
// module's `WorktreeDecision.provision.implicit`) — is a candidate for
// reclaim the moment its own session exits, rather than sitting until the
// next manual/scheduled `gc` sweep. This is deliberately scoped to ONE
// worktree — a session's own exit must never sweep or touch any OTHER
// worktree in the pool — and deliberately reuses `applyGc`'s existing
// classify → re-verify → remove pipeline (a plan of size one) rather than
// hand-rolling a second removal path with its own safety logic to keep in
// sync.

/**
 * Attempt to reclaim exactly one worktree by path — the exit-time auto-
 * reclaim primitive `sessions.ts` calls (via the injected
 * `WorktreeAutoReclaimer` port) when a policy-provisioned session reaches a
 * terminal state. Classifies it fresh (never trusts a caller-supplied
 * verdict) and only ever removes it when that classification is `reclaim`
 * (merged-or-fresh, clean, idle) — a dirty or held worktree is returned
 * as-is, exactly like any other `gc` outcome, still visible via
 * `worktree_status` and still manually reclaimable. Returns `null` when the
 * path no longer names a linked worktree at all (already removed by
 * something else — nothing to do, not an error).
 */
export async function reclaimOneWorktree(
  worktreePath: string,
  options: ApplyGcOptions & { includeDetached?: boolean },
): Promise<GcApplyOutcome | null> {
  const worktree = await findWorktree(options.repoRoot, worktreePath)
  if (!worktree) return null
  if (worktree.prunable) {
    return applyOne(makePrunablePlanEntry(worktree, options.protectedPaths), options)
  }
  // Index mtime before the status read below — see "recent-activity guard".
  const reclaimNowMs = options.nowMs ?? Date.now()
  const indexActivity = await readIndexActivity(options.repoRoot, worktree.path, options.activeMinutes, reclaimNowMs, options.minIdleHours)
  const status = await computeWorktreeStatus({
    repoRoot: options.repoRoot,
    repoName: options.repoName,
    worktree,
    forge: options.forge,
    memo: options.memo,
    defaultBranchRef: options.defaultBranchRef,
    sessionsPath: options.sessionsPath,
    now: options.now,
    ...resolveGcNoise(options.noisePaths),
    ignoredArtifacts: resolveGcIgnoredArtifacts(options.ignoredArtifacts),
    ...(options.liveSessionCwds ? { liveSessionCwds: options.liveSessionCwds } : {}),
  })
  const entry = await toPlanEntry(
    options.repoRoot,
    options.forge,
    options.defaultBranchRef,
    worktree,
    status,
    Boolean(options.includeDetached),
    reclaimNowMs,
    {
      indexMtimeMs: indexActivity.mtimeMs,
      recentlyActive: isRecentlyActive(indexActivity, status, options, reclaimNowMs),
    },
    options.protectedPaths,
  )
  return applyOne(entry, options)
}
