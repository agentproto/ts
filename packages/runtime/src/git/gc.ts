/**
 * Shared kernel for the daemon's worktree-`gc` surface — the transport twin of
 * `worktree-status.ts`. The `gc` engine itself (`planGc` / `applyGc`, with all
 * of its merge-gated-reclaim / open-PR-is-hold / dirty-is-salvage-only safety
 * layers) lives in `@agentproto/worktree`, a dependency the runtime
 * deliberately does NOT take (see `worktree-isolation.ts`). So — exactly as the
 * status surface does — the runtime only defines:
 *   - runtime-local structural result types (the dry-run plan AND the apply
 *     outcomes), so no gc type is imported into the runtime
 *   - the injected `WorktreeGcRunner` port
 *
 * The CLI host wires the real runner (it has access to `@agentproto/worktree`).
 * Repo-root resolution is shared with the status surface via
 * `resolveWorktreeQueryRoot` in `worktree-status.ts`.
 */

import type { SessionsRegistry } from "../sessions/types.js"

/**
 * cwds of every session `registry.list()` reports as alive right now
 * (`status` `"running"` or `"starting"` — same alive predicate the registry
 * itself uses, e.g. `isAlive` in `sessions.ts`'s crash-detect path) — the
 * daemon's live in-memory source of truth for `WorktreeGcRunInput.protectedPaths`,
 * read at the exact instant gc runs rather than a possibly-stale/incomplete
 * on-disk sessions snapshot. A session with no `cwd` (not yet spawned far
 * enough to have one) contributes nothing.
 */
export function livingSessionCwds(registry: SessionsRegistry): string[] {
  return registry
    .list({ includeArchived: true })
    .filter((desc) => desc.status === "running" || desc.status === "starting")
    .map((desc) => desc.cwd)
    .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0)
}

/** `gc`'s three classes, mirrored runtime-local (matches `GcClass`). */
export type WorktreeGcClass = "reclaim" | "salvage" | "hold"

/**
 * `gc`'s reclaim reasons, mirrored runtime-local (matches `GcReclaimReason`).
 * `dep-bump` is set on a `reclaim`-class entry/outcome that was promoted out
 * of `hold` by the dep-bump exemption (`resolveGcClass` in
 * `@agentproto/worktree`) — absent for an ordinary merged/fresh reclaim, so
 * its presence alone is the "why does this line have unpushed commits and
 * still leave" signal a human reading the plan/outcome table needs.
 * `orphan` is set on an entry/outcome the orphan scan found — a directory
 * physically present under the repo's worktree pool with no `git worktree
 * list` entry at all (see `WorktreeGcPlanEntryView.orphan`).
 * `prunable` is set on an entry/outcome `git worktree list --porcelain`
 * itself already reported dead — the mirror image of `orphan`: the
 * registration is still there, but the working directory is gone (see
 * `WorktreeGcPlanEntryView.prunable`).
 */
export type WorktreeGcReclaimReason =
  | "dep-bump"
  | "orphan"
  | "prunable"
  // A clean, idle worktree whose branch content is provably in base by
  // `branch gc`'s ladder even though no merged PR contains its tip.
  | "squash-merged"
  | "patch-merged"
  | "content-merged"
  // An integrated worktree whose dirt is proven to carry no work (an emptied
  // checkout, turbo's managed AGENTS.md block, changes already on base); the
  // entry's `dirtyNoWork` names which.
  | "dirty-no-work"

/**
 * One entry of the dry-run plan — a runtime-local projection of a
 * `GcPlanEntry`. `tree` / `integration` / `liveness` are flattened to their
 * discriminant `state` (plus the PR number when the integration carries one)
 * so the runtime never depends on the gc engine's richer state objects.
 */
export interface WorktreeGcPlanEntryView {
  path: string
  branch: string | null
  head: string
  class: WorktreeGcClass
  /** Set only when `class === "reclaim"` via the dep-bump exemption, the orphan scan, or the prunable signal. */
  reclaimReason?: WorktreeGcReclaimReason
  /**
   * Set only when `class === "hold"`: WHY it held — `live-session-cwd`
   * (its path is or contains a live session's cwd), `canary-branch`
   * (it is on a read-only `canary/*` CI branch, never touched), `recent-activity`
   * (its own git index was written within the active window, so someone is
   * working in it right now), `locked` (someone ran `git worktree lock` on
   * it) or `classify-failed` (the plan could not read
   * it: a git/forge call failed or ran past the per-worktree deadline; see
   * `holdDetail`, and `tree`/`integration`/`liveness` are the literal
   * `"unknown"`). The engine's other holds (open PR, dirty tree,
   * unresolved verdict) leave it absent; `heldBecause` names those too.
   */
  holdReason?: string
  /** The error behind `classify-failed`, or the reason given to `git worktree lock`. */
  holdDetail?: string
  /**
   * Set on every `hold` entry: a `holdReason`, or `live-session`,
   * `uncommitted-changes`, `ignored-files`, `open-pr`,
   * `commits-beyond-merged-pr`, `pr-closed-unmerged`, `unmerged-commits`,
   * `detached-head`, `unknown`.
   */
  heldBecause?: string
  /** Set only with `reclaimReason: "dirty-no-work"`: the sub-cases that explained the dirt and how many paths removal puts back first. */
  dirtyNoWork?: { cases: string[]; paths: number }
  /**
   * mtime (epoch ms) of the worktree's git index when the plan read it. Echoed
   * back as part of `WorktreeGcRunInput.expectedPlan` so apply can tell the
   * worktree changed since the plan. Absent for orphan/prunable entries.
   */
  indexMtimeMs?: number
  /**
   * `true` only for an orphan-scan entry: a directory physically present
   * under the repo's worktree pool with no `git worktree list` entry at all
   * (even after a prune). `tree`/`integration`/`liveness` carry no real axis
   * read for these — git itself can't answer those questions for a
   * directory it no longer recognizes as a worktree — so they're set to the
   * literal `"orphan"` placeholder below rather than a fabricated value.
   */
  orphan?: boolean
  /**
   * `true` only for a linked worktree `git worktree list --porcelain` itself
   * already marked `prunable`. Same reasoning as `orphan` above — no
   * tree/integration/liveness axis was ever read for a working directory
   * that's gone — projected as the literal `"prunable"` placeholder below.
   */
  prunable?: boolean
  tree: string
  integration: { state: string; pr?: number }
  liveness: { state: string; sessionCount: number }
}

/**
 * One outcome of an apply run — a runtime-local projection of a
 * `GcApplyOutcome`. Every discriminant `result` the engine can emit is
 * preserved; the extra fields (`salvageDir`, `from`/`to`, `message`) are
 * present only for the results that carry them, exactly as the engine's
 * discriminated union has them.
 */
export interface WorktreeGcOutcomeView {
  path: string
  branch: string | null
  result:
    | "reclaimed"
    | "salvaged"
    | "held"
    | "skipped-dirty"
    | "aborted-reclassified"
    | "aborted-vanished"
    | "skipped-stale"
    | "removed-keep-branch"
    | "failed"
  /** Set only for a `reclaimed` outcome via the dep-bump exemption. */
  reclaimReason?: WorktreeGcReclaimReason
  /** Set only for `salvaged`. */
  salvageDir?: string
  /** Machine-local files (`.env*`, `*.local.json`) that differed from the main checkout and were backed up before the removal. */
  localFilesBackedUp?: string[]
  /** Set only for `aborted-reclassified`. */
  from?: WorktreeGcClass
  /** Set only for `aborted-reclassified`. */
  to?: WorktreeGcClass
  /**
   * Set when the entry was held (or refused at apply time) because of a
   * specific hold reason — `live-session-cwd`, `canary-branch`, `locked` or `recent-activity` (the
   * worktree's own git index was written within the active window).
   */
  holdReason?: string
  /** See `WorktreeGcPlanEntryView.holdDetail`. */
  holdDetail?: string
  /** Set on every `held` outcome; see `WorktreeGcPlanEntryView.heldBecause`. */
  heldBecause?: string
  /** Set only for `failed`. */
  message?: string
  /** Set only for `skipped-stale`: what changed between the plan and the apply (branch, HEAD, or git index). */
  reason?: string
}

/**
 * The runner's result — a dry run returns the plan, an apply returns the
 * outcomes. The `mode` discriminant lets the tool/route render either without
 * a second call and without importing gc types.
 */
export type WorktreeGcResult =
  | { mode: "plan"; plan: WorktreeGcPlanEntryView[]; leftovers?: WorktreeLeftoverOutcomeView[] }
  | { mode: "apply"; outcomes: WorktreeGcOutcomeView[]; leftovers?: WorktreeLeftoverOutcomeView[] }

/** One idle leftover to settle (engine: `resolveLeftovers` in `@agentproto/worktree`). */
export type WorktreeLeftoverRequest =
  | { action: "park"; path: string; sha: string }
  | { action: "publish"; branch: string; sha: string; path?: string; title: string; body?: string }

export interface WorktreeLeftoverOutcomeView {
  action: "park" | "publish"
  branch: string | null
  path?: string
  /** `needs-human`: refused for good, `reason` says why. `skipped`: not now, a later run may do it. */
  result: "parked" | "published" | "would-park" | "would-publish" | "needs-human" | "skipped"
  sha?: string
  prUrl?: string
  prOpened?: boolean
  worktreeRemoved?: boolean
  reason?: string
}

/** Input to the injected runner. `apply` defaults to false at the tool/route
 *  boundary — a bare call is a dry run. */
export interface WorktreeGcRunInput {
  repoRoot: string
  apply: boolean
  salvageDirty: boolean
  includeDetached: boolean
  /**
   * Absolute cwds of every live session the daemon knows about right now —
   * see `livingSessionCwds` below. Threaded straight to the gc engine's own
   * `protectedPaths` (`@agentproto/worktree`'s `PlanGcInput`/`ApplyGcOptions`):
   * a worktree that IS or CONTAINS one of these paths is held, never
   * reclaimed/salvaged, regardless of what `classify`'s own (snapshot-based)
   * liveness axis concludes. Optional — a host that can't cheaply enumerate
   * its own live sessions (or has none, e.g. the bare CLI `worktree gc`
   * command) omits it and gets exactly today's behavior.
   */
  protectedPaths?: string[]
  /**
   * Worktree-relative paths whose dirt is known noise: a worktree dirty ONLY
   * on these reads clean (and is removed non-force after they are restored).
   * Omitted → the engine's default (`.opencode/package-lock.json`); `[]`
   * disables the allowlist.
   */
  noisePaths?: string[]
  /**
   * Basenames (and `*.ext` globs) of gitignored entries that are
   * reconstructible build artifacts (`node_modules`, `dist`, caches — the
   * engine's `DEFAULT_GC_IGNORED_ARTIFACTS`). A worktree holding ignored
   * entries matching NO pattern is dirty to gc — it salvages (or holds),
   * never reclaims, so an ignored data directory cannot be deleted with a
   * "clean" worktree. Omitted → the engine's default list; `[]` counts every
   * ignored entry as dirt.
   */
  ignoredArtifacts?: string[]
  /**
   * Recency window, in minutes, for the engine's recent-activity guard: a
   * worktree whose own git index mtime is younger than this holds (reason
   * `recent-activity`) instead of reclaiming/salvaging, at plan time and
   * again at apply time. Omitted → the engine's default (60); `0` disables
   * the guard.
   */
  activeMinutes?: number
  /**
   * A plan an earlier call produced (`mode: "plan"`). With `apply`, the runner
   * applies THIS plan instead of planning afresh, and `applyGc` re-checks each
   * entry (branch, HEAD, git index mtime, live sessions) against it, skipping
   * any that changed (`skipped-stale`). Without it, `apply` plans and applies
   * in one call.
   */
  expectedPlan?: WorktreeGcPlanEntryView[]
  /**
   * The reviewed tier, apply only: `hold`-class worktrees at these paths are
   * removed WORKTREE ONLY (result `removed-keep-branch`, the branch is kept)
   * when, re-checked at apply time, they are unchanged since the plan, clean,
   * idle, with no open PR, and the branch verdict store holds an agreeing
   * verdict for the exact tip. Any failed check leaves the worktree as
   * `skipped-stale` with the reason. The branch is left for `branch_gc`'s
   * reviewed rung and its line-coverage guard.
   */
  reviewedPaths?: string[]
  /**
   * Restrict the run to the worktrees checked out on one of these branches;
   * every other worktree of the repo is left out of the plan and untouched.
   * `[]` matches nothing. Omitted → every worktree. Not read with `leftovers`.
   */
  onlyBranches?: string[]
  /**
   * Least idle window this run may use, in hours: it raises a shorter layered
   * or default window and never shortens a longer one. In-process callers only.
   */
  minIdleHoursFloor?: number
  /**
   * Last veto on a removal, asked right before a `reclaim` worktree is removed:
   * a reason keeps it. In-process callers only.
   */
  refuseRemoval?: (worktreePath: string) => Promise<string | null>
  /**
   * Exclusive: settle these idle leftovers and do nothing
   * else. `park` commits an idle worktree's uncommitted changes locally;
   * `publish` pushes a `salvage`-verdict tip, opens a draft PR and removes
   * its worktree. Every request is re-checked from scratch by the engine.
   * Without `apply`, the checks run and nothing is written (`would-…`).
   */
  leftovers?: WorktreeLeftoverRequest[]
  /** With `leftovers`: most PRs this call may open. */
  maxNewPrs?: number
  /**
   * Called as the plan finishes each worktree (`done` of `total`, `path` the
   * one just classified), so a background job can show how far it got.
   * Optional; a runner that cannot report simply never calls it.
   */
  onProgress?: (done: number, total: number, path: string) => void
}

/**
 * Injected port: the runtime asks the host to plan (and, when `apply`, execute)
 * a `gc` sweep for a repo. The host is responsible for resolving `repoRoot`
 * onto the true git repo root (e.g. via `repoRootOf`), just like the status
 * lister.
 */
export type WorktreeGcRunner = (input: WorktreeGcRunInput) => Promise<WorktreeGcResult>

/**
 * The list fields of a `POST /worktrees/gc` body. A non-array is dropped for the
 * three widening-safe lists, as before. A malformed `onlyBranches` throws:
 * dropping it would widen the run from a few branches to every worktree.
 */
export function parseGcBodyLists(
  body: object,
): Pick<WorktreeGcRunInput, "noisePaths" | "ignoredArtifacts" | "reviewedPaths" | "onlyBranches"> {
  const raw = body as Record<string, unknown>
  const out: ReturnType<typeof parseGcBodyLists> = {}
  for (const key of ["noisePaths", "ignoredArtifacts", "reviewedPaths"] as const) {
    const value = raw[key]
    if (Array.isArray(value)) out[key] = value.filter((p): p is string => typeof p === "string")
  }
  const branches = raw["onlyBranches"]
  if (branches !== undefined) {
    if (!Array.isArray(branches) || !branches.every((b): b is string => typeof b === "string" && b.length > 0)) {
      throw new Error("onlyBranches must be an array of branch names.")
    }
    out.onlyBranches = branches
  }
  return out
}

/**
 * Validate an `expectedPlan` arriving over a transport (MCP tool / HTTP body)
 * into plan views. Throws on a malformed entry rather than guessing: applying
 * a half-understood plan is exactly what the stale-plan re-check exists to avoid.
 */
export function parseExpectedPlan(raw: unknown): WorktreeGcPlanEntryView[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error("expectedPlan must be an array of plan entries (the `plan` of a dry run).")
  return raw.map((entry, i) => {
    const e = entry as Record<string, unknown> | null
    const ok =
      e !== null &&
      typeof e === "object" &&
      typeof e["path"] === "string" &&
      typeof e["head"] === "string" &&
      (e["class"] === "reclaim" || e["class"] === "salvage" || e["class"] === "hold") &&
      (e["branch"] === null || typeof e["branch"] === "string")
    if (!ok) throw new Error(`expectedPlan[${i}] is not a plan entry (needs path, branch, head, class).`)
    return e as unknown as WorktreeGcPlanEntryView
  })
}
