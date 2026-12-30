/**
 * `agentproto worktree <subcommand>`
 *
 * Subcommands:
 *   ls        [--repo <dir>] [--status] [--json]     list this repo's git worktrees
 *   new       <slug> [--repo <dir>] [--base <ref>]    create a worktree under
 *             [--branch <name>] [--no-setup] [--json]  worktrees.root (PLAN.md §1.4/§4)
 *   rm    <path|slug> [--repo <dir>] [--base <ref>]    the guarded destructive verb —
 *             [--keep-branch] [--discard-untracked]  refuses a dirty tree unless the
 *             [--discard-modified] [--json]           matching flag is given
 *   archive <path|slug> [--repo <dir>] [--base <ref>]  salvage-then-remove: snapshots
 *             [--keep-branch] [--json]                uncommitted state first
 *
 * Pure local shell over `@agentproto/worktree`: plain `ls` parses
 * `git worktree list --porcelain` (fast path, no forge round-trip); `ls
 * --status` additionally runs the status engine's reconciliation rule per
 * entry (PLAN.md §1.3 — tree/integration/liveness axes, provenance, class).
 *
 * `new` is a thin shell over the `worktree.provision` tool: it resolves
 * `worktrees.root` (§1.4) and passes `<root>/<repoName>/<slug>` as the
 * tool's `dir` input, so every worktree this verb creates lands under one
 * root regardless of where the repo itself lives. `rm`/`archive` take a
 * worktree `<path>` and derive everything from that path's own git metadata
 * — so they can also tear down the worktrees `new` didn't create (every
 * pre-existing one, scattered across whatever root its own session picked;
 * PLAN.md §5.3 drains those by attrition through these same verbs, not a
 * migration). When the positional isn't a path but a bare `<slug>` (or its
 * `wt/<slug>` branch spelling), they fall back to the *same* `worktrees.root`
 * `new` writes to — `<root>/<repoLabel>/<slug>` — so `rm <slug>` resolves the
 * owning repo from a cwd outside it, not only from within.
 *
 * `rm` and `archive` are deliberately different verbs (PLAN.md §5.2): `rm`
 * is the honest plain-destructive one — it runs `worktree.cleanup` and
 * refuses a dirty tree unless `--discard-untracked`/`--discard-modified`
 * authorizes the class of change present. `archive` re-earns its old name:
 * it snapshots the tree's uncommitted state to
 * `~/.agentproto/worktree-salvage/` (via `salvageWorktree`) *before* calling
 * `worktree.cleanup` with both discard flags granted, so nothing still on
 * disk is lost to the removal.
 */
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { parseArgs } from "node:util"
import { randomUUID } from "node:crypto"
import { resolve, dirname, basename, join } from "node:path"
import { existsSync, readdirSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { installedAppDirsStrict } from "../app-serve.js"
import { protectedPathSpellings } from "@agentproto/runtime/access"
import { discoverDaemon, httpGetJson } from "./_daemon-helpers.js"
import { execFile, spawnSync } from "node:child_process"
import { runTool } from "@agentproto/driver"
import { loadConfig } from "@agentproto/runtime/config"
import type {
  WorktreeProvisioner,
  WorktreeProvisionRequest,
  WorktreeProvisionOutcome,
} from "@agentproto/runtime"
import {
  provisionWorktreeTool,
  settledWorktreePreparation,
  waitForWorktreePreparation,
  cleanupWorktreeTool,
  worktreeProvider,
  createForgeClient,
  withUnavailableNotice,
  type ForgeClient,
  parseGithubOwnerRepo,
  FileVerdictMemoStore,
  FileBranchVerdictStore,
  resolveLeftovers,
  listWorktreeStatuses,
  repoLabel,
  detectDefaultBranch,
  salvageWorktree,
  decideBranchDeletion,
  type BranchDeletionDecision,
  WorktreeNotRemovableError,
  planGc,
  applyGc,
  resolveGcNoise,
  livenessSessionCount,
  parseProvisionLimits,
  provisionScheduler,
  resolveProvisionTimeouts,
  runWithProvisionContext,
  ProvisionCancelledError,
  reclaimOneWorktree,
  reclaimOneSandboxCheckpoint,
  planSandboxCheckpointGc,
  applySandboxCheckpointGc,
  resolveWorktreesTurboCacheDir,
  resolveWorktreesPnpmStoreDir,
  checkWorktreesRootVolume,
  type WorktreeStatusEntry,
  type GcPlanEntry,
  type GcApplyOutcome,
  type GcHeldBecause,
  heldBecause,
  resolveRepoGcRules,
} from "@agentproto/worktree"
import {
  toWorktreeStatusView,
  type WorktreeStatusLister,
  type WorktreeStatusView,
  type WorktreeGcRunner,
  type WorktreeGcResult,
  type WorktreeGcPlanEntryView,
  type WorktreeGcOutcomeView,
  type WorktreeAutoReclaimer,
  type OpenPrResolver,
  type SandboxCheckpointReclaimer,
  type SandboxCheckpointGcRunner,
  summarizeSandboxCheckpointGcPlan,
  type PrResolution,
  type PrStateResolver,
} from "@agentproto/runtime"

const USAGE = `agentproto worktree — create, inspect, and tear down git worktrees

Usage:
  agentproto worktree ls      [--repo <dir>] [--status] [--json]
  agentproto worktree new     <slug> [--repo <dir>] [--base <ref>]
                                     [--branch <name>] [--no-setup] [--json]
  agentproto worktree rm      <path|slug> [--repo <dir>] [--base <ref>] [--keep-branch] [--force]
                                     [--discard-untracked] [--discard-modified] [--json]
  agentproto worktree archive <path|slug> [--repo <dir>] [--base <ref>]
                                     [--keep-branch] [--force] [--json]
  agentproto worktree gc      [--repo <dir>] [--apply] [--salvage-dirty]
                                     [--include-detached] [--noise <path,...>]
                                     [--ignored-artifacts <name,...>]
                                     [--active-minutes <n>] [--concurrency <n>] [--json]
  agentproto worktree wait --for deps|typescript [--timeout-ms <ms>]
  agentproto worktree --help

  ls        List the repo's git worktrees (path, branch, HEAD).
            --status adds the tree/integration/liveness axes, provenance,
            and reclaim/salvage/hold class per entry — a \`gh\`/GITHUB_TOKEN
            forge round-trip, memoised in ~/.agentproto/worktree-verdicts.json.
  new       Create a worktree at <worktrees.root>/<repoName>/<slug>, on
            branch --branch (default wt/<slug>) cut from --base (default
            origin/main). worktrees.root resolves as --root flag > env
            AGENTPROTO_WORKTREES_ROOT > config.json \`worktrees.root\` >
            ~/.agentproto/worktrees (put it on a large volume: warns when it
            is on a nearly full system disk). Setup hooks share one pnpm
            store per repo pool (<root>/<repoName>/.pnpm-store) with
            clone-or-copy imports. Writes a creation-provenance marker
            into the worktree's private gitdir.
  rm        Stop the worktree's services, run its agentproto.json teardown
            hooks, then remove it. Refuses if the tree has modified tracked
            files or unignored untracked files, unless --discard-modified /
            --discard-untracked authorizes it. Also deletes its branch, but
            only when the branch is proven merged into origin/<default>
            (ancestor, squash, patch or content); an unmerged branch is kept
            and the output says so. --keep-branch always keeps it, --force
            deletes it anyway. --base picks the ref whose committed teardown
            hooks run (default origin/main).
  archive   Snapshot the worktree's UNCOMMITTED state only under
            ~/.agentproto/worktree-salvage/ (changes.patch + a copy of every
            untracked file + MANIFEST.json, which also records the tip sha and
            whether the branch was kept), then run the same removal as \`rm\`
            with both discard flags granted. Commits are not copied: the
            branch is deleted only when proven merged into origin/<default>,
            and kept otherwise (--force deletes it anyway, --keep-branch
            always keeps it). A detached HEAD has no branch to keep, so
            archive its unmerged commits elsewhere first.
  gc        Classify every linked worktree into reclaim ((merged|fresh)+clean+idle,
            or integrated+idle with dirt that provably carries no work) /
            salvage (merged+dirty where the dirt is not provably work-free, and
            not written to in the last 15m) / hold (everything else — including
            a fresh or merged branch with uncommitted work), then print the
            plan. DRY RUN by default — nothing is touched without --apply.
            --apply removes every reclaim-class worktree (plain, non-force
            \`git worktree remove\` — refuses if the tree turned dirty since
            the plan was made) and deletes its branch. --salvage-dirty
            additionally archives every salvage-class worktree (salvage
            snapshot, then remove — same as \`archive\`).
            hold-class worktrees are never touched, with or without flags.
            A worktree whose own git index was written within --active-minutes
            (default 60) counts as recently active and is held too — someone
            working in it right now is never reclaimed or salvaged, plan-time
            or at apply time. --active-minutes 0 disables that guard.
            A clean, idle detached worktree is reclaimed only when its HEAD
            is proven in base (ancestor, squash, patch, or a merged PR's head);
            otherwise it is held. --include-detached is accepted for
            compatibility and no longer widens anything.
            A clean, idle worktree whose branch no merged PR contains is still
            reclaimed when its content is provably in base (squash-, patch- or
            content-merged, the \`branch gc\` ladder).
            An integrated, idle worktree whose dirty paths provably carry no
            work (an emptied checkout, only turbo's managed AGENTS.md block, or
            changes byte-identical to base) is reclaimed with reason
            dirty-no-work; the plan names the sub-cases and paths a removal
            restores first. Anything unproven keeps its prior class.
            --noise lists worktree-relative paths whose dirt is known noise
            (default .opencode/package-lock.json, plus pnpm-lock.yaml while no
            package.json changed; pass --noise "" to disable, or --noise
            pnpm-lock.yaml to treat it as noise unconditionally): a worktree
            dirty only on those counts as clean.
            --ignored-artifacts lists the basenames (and *.ext globs) of
            GITIGNORED entries that are reconstructible build artifacts
            (default: node_modules, dist, build, .turbo, caches — the engine's
            built-in list). A worktree holding ignored entries matching NO
            pattern counts as dirty — it salvages (or holds) instead of being
            reclaimed as clean; pass "" to treat every ignored entry as dirt.
            A worktree with a live session (the daemon's session registry: any
            alive session whose cwd is the worktree or under it) is never
            reclaimed, and neither is one with a file written within
            --active-minutes. With no daemon reachable the check falls back to
            the on-disk sessions snapshot and file mtimes, and says so.
            Long runs print progress on stderr; --concurrency <n> bounds the
            per-worktree git/forge work (default 6).
            --apply re-checks every planned worktree (branch, HEAD, git index)
            right before touching it and skips it ("stale") if it changed.
`

const candidates = [worktreeProvider]

export async function runWorktree(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }
  const sub = args[0]
  if (sub === "ls" || sub === "list") return runLs(args.slice(1))
  if (sub === "wait") {
    try {
      const { values } = parseArgs({
        args: args.slice(1),
        options: { for: { type: "string" }, "timeout-ms": { type: "string" } },
      })
      const capability = values.for
      const timeout = Number(values["timeout-ms"] ?? 30 * 60 * 1000)
      if ((capability !== "deps" && capability !== "typescript")
        || !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
        console.error("Usage: agentproto worktree wait --for deps|typescript [--timeout-ms <ms>]")
        return 2
      }
      await waitForWorktreePreparation(process.cwd(), capability, timeout)
      return 0
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }
  if (sub === "new") return runNew(args.slice(1))
  if (sub === "rm" || sub === "remove") return runRm(args.slice(1))
  if (sub === "archive") return runArchive(args.slice(1))
  if (sub === "gc") return runGc(args.slice(1))

  if (!sub) {
    process.stdout.write(USAGE)
    return 0
  }
  process.stderr.write(
    `agentproto worktree: unknown subcommand "${sub}"\n  Known: ls | new | rm | archive | gc\n`,
  )
  return 2
}

export type RepoRootFailureReason = "git_missing" | "not_repo" | "git_failed"

export type RepoRootFailureResult =
  | { root: string; dir: string; stderr: string; reason?: undefined }
  | { root?: undefined; dir: string; stderr: string; reason: RepoRootFailureReason }

type RepoRootFailureDetails = Extract<RepoRootFailureResult, { reason: RepoRootFailureReason }>

/** Resolve the git MAIN repo root that contains `dir`, preserving why it could
 * not be resolved (missing git, a non-repo directory, or another git failure)
 * so callers can report an actionable message instead of a generic null. Uses
 * `--git-common-dir` so it returns the true base repo even from a linked
 * worktree — unlike `--show-toplevel`, which would return the worktree path
 * itself in that case. */
export function repoRootFailure(dir: string): RepoRootFailureResult {
  // `--path-format=absolute` is required: without it `--git-common-dir` returns
  // a RELATIVE ".git" from the main worktree, and `resolve(dirname("."))` would
  // then resolve against process.cwd() instead of `dir`. Forcing absolute makes
  // the parent-of-.git the true main repo root regardless of where we're run.
  const res = spawnSync(
    "git",
    ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8" },
  )
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code
    return {
      reason: code === "ENOENT" ? "git_missing" : "git_failed",
      stderr: res.error.message,
      dir,
    }
  }
  if (res.status !== 0) {
    const stderr = res.stderr.trim()
    const reason: RepoRootFailureReason = /not a git repository/i.test(stderr)
      ? "not_repo"
      : "git_failed"
    return { reason, stderr, dir }
  }
  const gitDir = res.stdout.trim()
  if (!gitDir) {
    return { reason: "git_failed", stderr: "git returned an empty git directory", dir }
  }
  return { root: resolve(dirname(gitDir)), dir, stderr: "" }
}

/** Resolve the git MAIN repo root that contains `dir`, or `null` when it
 * cannot be resolved. Kept as the thin wrapper over {@link repoRootFailure}. */
export function repoRootOf(dir: string): string | null {
  return repoRootFailure(dir).root ?? null
}

function describeRepoRootFailure(failure: RepoRootFailureDetails): string {
  switch (failure.reason) {
    case "git_missing":
      return "git is not installed or not on PATH"
    case "not_repo":
      return "not inside a git repository"
    case "git_failed":
      return failure.stderr ? `git failed: ${failure.stderr}` : "git failed"
  }
}

function repoRootErrorMessage(cmd: string, failure: RepoRootFailureDetails): string {
  return (
    `${cmd}: cannot resolve a git repository for "${failure.dir}": ${describeRepoRootFailure(failure)}.\n` +
    `  Run from inside the repository, or pass --repo <dir> pointing at one.`
  )
}

interface WorktreeEntry {
  path: string
  branch: string | null
  head: string | null
}

/** Parse `git worktree list --porcelain` into structured entries. */
function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | null = null
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current)
      current = { path: line.slice("worktree ".length), branch: null, head: null }
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "")
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length)
    } else if (current && line === "detached") {
      current.branch = "(detached)"
    }
  }
  if (current) entries.push(current)
  return entries
}

// ── ls ────────────────────────────────────────────────────────────────

async function runLs(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: { repo: { type: "string" }, json: { type: "boolean" }, status: { type: "boolean" } },
  })

  const lookup = repoRootFailure(resolve(values.repo ?? process.cwd()))
  if (lookup.root === undefined) {
    process.stderr.write(`${repoRootErrorMessage("agentproto worktree ls", lookup)}\n`)
    return 2
  }
  const repoRoot = lookup.root

  if (values.status) return runLsStatus(repoRoot, Boolean(values.json))

  const res = spawnSync("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
    encoding: "utf8",
  })
  if (res.status !== 0) {
    process.stderr.write(`agentproto worktree ls: ${res.stderr.trim() || "git failed"}\n`)
    return 1
  }
  const entries = parseWorktreeList(res.stdout)

  if (values.json) {
    process.stdout.write(JSON.stringify(entries, null, 2) + "\n")
    return 0
  }
  if (entries.length === 0) {
    process.stdout.write("No worktrees.\n")
    return 0
  }
  process.stdout.write(`${"BRANCH".padEnd(28)}  ${"HEAD".padEnd(10)}  PATH\n`)
  for (const e of entries) {
    const head = (e.head ?? "").slice(0, 10)
    process.stdout.write(`${(e.branch ?? "—").padEnd(28)}  ${head.padEnd(10)}  ${e.path}\n`)
  }
  return 0
}

/** Forge client that prints one stderr warning if the forge turns out to be unreachable, so a degraded status is never silent. */
async function createWarningForgeClient(repoRoot: string): Promise<ForgeClient> {
  return withUnavailableNotice(await createForgeClient(repoRoot), (message) => {
    process.stderr.write(`agentproto worktree: ${message}\n`)
  })
}

// ── ls --status ──────────────────────────────────────────────────────

/** `ls --status`: the full status engine (PLAN.md §1.3–§1.5) over every linked worktree of `repoRoot`. */
async function runLsStatus(repoRoot: string, json: boolean): Promise<number> {
  const [forge, defaultBranch, live] = await Promise.all([
    createWarningForgeClient(repoRoot),
    detectDefaultBranch(repoRoot),
    fetchLiveSessionCwds(),
  ])
  if (live.note) process.stderr.write(`agentproto worktree ls: ${live.note}\n`)
  const entries = await listWorktreeStatuses({
    repoRoot,
    repoName: repoLabel(repoRoot),
    forge,
    memo: new FileVerdictMemoStore(),
    defaultBranchRef: `origin/${defaultBranch}`,
    ...resolveGcNoise(undefined),
    ...(live.cwds ? { liveSessionCwds: live.cwds } : {}),
    onProgress: makeProgressReporter("worktree ls"),
  })

  if (json) {
    process.stdout.write(JSON.stringify(entries, null, 2) + "\n")
    return 0
  }
  if (entries.length === 0) {
    process.stdout.write("No worktrees.\n")
    return 0
  }
  process.stdout.write(
    `${"BRANCH".padEnd(28)}  ${"CLASS".padEnd(9)}  ${"TREE".padEnd(16)}  ${"INTEGRATION".padEnd(26)}  ${"LIVENESS".padEnd(14)}  ${"SOURCE".padEnd(8)}  PATH\n`,
  )
  for (const e of entries) {
    process.stdout.write(formatStatusRow(e) + "\n")
  }
  return 0
}

/**
 * cwds of every alive session the daemon knows about (`GET /sessions?onlyAlive`),
 * the authoritative liveness source for gc/status. `cwds` is `null` and `note`
 * says so when no daemon answers: the engine then falls back to the on-disk
 * sessions snapshot plus file mtimes, and the caller prints the note.
 */
export async function fetchLiveSessionCwds(
  deps: {
    discover?: typeof discoverDaemon
    getJson?: <T>(url: string) => Promise<T>
  } = {},
): Promise<{ cwds: string[] | null; note?: string }> {
  try {
    const report = await (deps.discover ?? discoverDaemon)()
    if (!report.found) {
      return {
        cwds: null,
        note: "no live daemon found; session liveness falls back to the on-disk sessions snapshot and file mtimes.",
      }
    }
    const getJson = deps.getJson ?? httpGetJson
    const body = await getJson<{ sessions?: Array<{ cwd?: unknown }> }>(
      `${report.found.url}/sessions?onlyAlive=true&includeCommands=true&fields=cwd`,
    )
    const cwds = (body.sessions ?? [])
      .map((s) => s.cwd)
      .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0)
    return { cwds }
  } catch (err) {
    return {
      cwds: null,
      note: `daemon session registry unreadable (${err instanceof Error ? err.message : String(err)}); session liveness falls back to the on-disk sessions snapshot and file mtimes.`,
    }
  }
}

/** stderr progress for long sweeps: silent below ~3 s, then a line per completed worktree. */
function makeProgressReporter(label: string): (done: number, total: number, path: string) => void {
  const startedAt = Date.now()
  let announced = false
  return (done, total, path) => {
    if (!announced && Date.now() - startedAt < 3000 && done < total) return
    announced = true
    process.stderr.write(`agentproto ${label}: ${done}/${total} ${basename(path)}\n`)
  }
}

function formatTree(tree: WorktreeStatusEntry["tree"]): string {
  if (tree.state === "clean") return "clean"
  return `dirty(${tree.modified}m/${tree.staged}s/${tree.untracked}u)`
}

function formatIntegration(integration: WorktreeStatusEntry["integration"]): string {
  const offlineSuffix = "offline" in integration && integration.offline ? ",offline" : ""
  switch (integration.state) {
    case "merged":
      return `merged(squash,#${integration.pr}${offlineSuffix})`
    case "partial":
      return `partial(#${integration.pr},+${integration.aheadBy}${offlineSuffix})`
    case "open":
      return `open(#${integration.pr}${offlineSuffix})`
    case "closed-unmerged":
      return `closed-unmerged(#${integration.pr}${offlineSuffix})`
    case "unpushed":
      return `unpushed(+${integration.aheadBy})`
    case "unknown":
      return "unknown(offline)"
    default:
      return integration.state
  }
}

function formatLiveness(liveness: WorktreeStatusEntry["liveness"]): string {
  if (liveness.state === "sessions") return `sessions(${livenessSessionCount(liveness)})`
  return liveness.state
}

function formatStatusRow(entry: WorktreeStatusEntry): string {
  const branch = entry.branch ?? "(detached)"
  const source = entry.shallowSource ? "shallow" : "full"
  return [
    branch.padEnd(28),
    entry.class.padEnd(9),
    formatTree(entry.tree).padEnd(16),
    formatIntegration(entry.integration).padEnd(26),
    formatLiveness(entry.liveness).padEnd(14),
    source.padEnd(8),
    entry.path,
  ].join("  ")
}

// ── new ──────────────────────────────────────────────────────────────────

/**
 * `worktrees.root` resolution — the same precedence every other knob in
 * `~/.agentproto/config.json` follows (flag > env > config.json > hardcoded
 * default, see that module's docblock). The default is a real, single root
 * (`~/.agentproto/worktrees`, alongside the rest of agentproto's per-user
 * state) rather than "unset" — a `worktree new` with zero configuration
 * still converges every worktree to one place, which is the actual fix for
 * the sprawl PLAN.md measured (31 worktrees under 6 different hand-picked
 * parents, because nothing before this verb gave anyone a place to agree on).
 */
export async function resolveWorktreesRoot(flag: string | undefined, configPath?: string): Promise<string> {
  if (flag) return resolve(flag)
  const envRoot = process.env["AGENTPROTO_WORKTREES_ROOT"]
  if (envRoot) return resolve(envRoot)
  const cfg = await loadConfig(configPath)
  if (cfg.worktrees?.root) return resolve(cfg.worktrees.root)
  return join(agentprotoHome(), "worktrees")
}

/**
 * Auto-mint a collision-free worktree slug from an optional label hint —
 * `<slugified-label>-<8 hex>`, or `agent-<8 hex>` when the label yields
 * nothing usable. The random suffix makes a collision astronomically
 * unlikely; if one lands anyway, `git worktree add` fails LOUD (the dir /
 * branch already exists) rather than silently reusing another agent's tree,
 * so correctness never rests on the randomness alone. Kept ≤ the tool's
 * `^[a-z0-9][a-z0-9-]*$` slug shape.
 */
export function mintWorktreeSlug(labelHint?: string): string {
  const suffix = randomUUID().slice(0, 8)
  const base = (labelHint ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 32)
    .replace(/-+$/, "")
  return base ? `${base}-${suffix}` : `agent-${suffix}`
}

/**
 * Concrete `WorktreeProvisioner` for the daemon — the injected port behind
 * `agent_start.worktree` and the `worktrees.isolation` policy. It lives in the
 * CLI (not `@agentproto/runtime`) precisely because it runs the
 * `worktree.provision` TOOL over `@agentproto/worktree`, the heavy dependency
 * the runtime deliberately refuses to take (see runtime's
 * `worktree-identity.ts` / `worktree-isolation.ts`). Resolves the owning repo
 * from the spawn's cwd — returning `not-a-git-repo` when there is none, so the
 * spawn lands plain — lands the worktree under the same `worktrees.root` as
 * `worktree new`, and returns the worktree's cwd for the session to adopt.
 */
export function makeWorktreeProvisioner(configPath?: string): WorktreeProvisioner {
  return async (req: WorktreeProvisionRequest): Promise<WorktreeProvisionOutcome> => {
    const repoRoot = repoRootOf(resolve(req.cwd))
    if (!repoRoot) return { isolated: false, reason: "not-a-git-repo" }
    const slug = req.slug ?? mintWorktreeSlug(req.labelHint)
    const root = await resolveWorktreesRoot(undefined, configPath)
    const dir = join(root, repoLabel(repoRoot), slug)
    // Re-read per provision so a `worktrees.provisionConcurrency` edit applies
    // to the next spawn without a daemon restart. An unreadable config falls
    // back to env + defaults: it must never take provisioning down.
    const cfg = await loadConfig(configPath).catch(() => undefined)
    provisionScheduler.configure(parseProvisionLimits(cfg?.worktrees))
    // Boot bounds: per-spawn > env > config > default. Always resolved here so
    // a daemon-driven provisioning can never hang `starting` forever; the
    // interactive `worktree new` path never reaches this provisioner.
    const bounds = resolveProvisionTimeouts(cfg?.worktrees, {
      ...(req.stallTimeoutMs !== undefined ? { stallTimeoutMs: req.stallTimeoutMs } : {}),
      ...(req.maxMs !== undefined ? { maxMs: req.maxMs } : {}),
    })
    // The scheduler-facing context rides AsyncLocalStorage: the tool contract
    // has no room for callbacks, and the runner's own abort signal is bound to
    // the tool's 30s default timeout, which must never cancel a long install.
    let preparation: Extract<WorktreeProvisionOutcome, { isolated: true }>["preparation"]
    const provisioned = await runWithProvisionContext(
      {
        ...(req.callerId !== undefined ? { callerKey: req.callerId } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        ...(req.onProgress !== undefined ? { onProgress: req.onProgress } : {}),
        ...(req.onOutput !== undefined ? { onOutput: req.onOutput } : {}),
        ...(req.env !== undefined ? { env: req.env } : {}),
        ...(req.adapter ? {
          adapter: req.adapter,
          onSourcesReady: (value: NonNullable<typeof preparation>) => { preparation = value },
        } : {}),
        stallTimeoutMs: bounds.stallTimeoutMs,
        maxMs: bounds.maxMs,
      },
      () =>
        runTool({
          tool: provisionWorktreeTool,
          candidates,
          input: {
            repoRoot,
            slug,
            dir,
            ...(req.base !== undefined ? { base: req.base } : {}),
            ...(req.setupLogPath !== undefined ? { setupLogPath: req.setupLogPath } : {}),
            ...(req.retrySetupOnFailure !== undefined
              ? { retrySetupOnFailure: req.retrySetupOnFailure }
              : {}),
          },
        }),
    ).catch((err: unknown) => {
      // The runner may re-wrap a thrown body error; a cancelled provisioning
      // must surface as a cancellation, not as an opaque tool failure.
      if (req.signal?.aborted && !(err instanceof ProvisionCancelledError)) {
        throw new ProvisionCancelledError()
      }
      throw err
    })
    return { isolated: true, cwd: provisioned.cwd, branch: provisioned.branch, ...(preparation ? { preparation } : {}) }
  }
}

/**
 * Concrete `WorktreeStatusLister` for the daemon — the injected port behind
 * `worktree_status` and `GET /worktrees`. Lives in the CLI (not the runtime)
 * because it runs the `listWorktreeStatuses` join over `@agentproto/worktree`,
 * the heavy dependency the runtime deliberately refuses to take. Mirrors the
 * construction used by `agentproto worktree ls --status`: resolves the owning
 * repo from the requested path, builds a forge client + file verdict memo, and
 * projects the raw entries through `toWorktreeStatusView`.
 */
export function makeWorktreeStatusLister(): WorktreeStatusLister {
  return async (repoRootCandidate, options = {}): Promise<WorktreeStatusView[]> => {
    const lookup = repoRootFailure(resolve(repoRootCandidate))
    if (lookup.root === undefined) {
      throw new Error(repoRootErrorMessage("worktree_status", lookup))
    }
    const repoRoot = lookup.root
    const [forge, defaultBranch] = await Promise.all([
      createForgeClient(repoRoot),
      detectDefaultBranch(repoRoot),
    ])
    const entries = await listWorktreeStatuses({
      repoRoot,
      repoName: repoLabel(repoRoot),
      forge,
      memo: new FileVerdictMemoStore(),
      defaultBranchRef: `origin/${defaultBranch}`,
      ...resolveGcNoise(undefined),
      ...(options.paths ? { paths: options.paths } : {}),
    })
    const prUrl = githubPrUrlBuilder(repoRoot)
    return entries.map(entry =>
      toWorktreeStatusView(entry, prUrl ? { prUrl } : {})
    )
  }
}

/**
 * `n => https://github.com/<owner>/<repo>/pull/<n>` for a repo whose
 * `origin` is a GitHub remote, else `undefined` (no URL is better than a
 * guessed one). Same construction as `makeOpenPrResolver`.
 */
export function githubPrUrlBuilder(
  repoRoot: string
): ((number: number) => string) | undefined {
  const remote = spawnSync("git", ["-C", repoRoot, "remote", "get-url", "origin"], {
    encoding: "utf8",
  })
  const parsed = remote.status === 0 ? parseGithubOwnerRepo(remote.stdout.trim()) : null
  if (!parsed) return undefined
  return number => `https://github.com/${parsed.owner}/${parsed.repo}/pull/${number}`
}

/** Runtime-local projection of one `GcPlanEntry` — flattens the engine's rich
 *  tree/integration/liveness objects to the discriminants the runtime carries.
 *  An orphan entry carries none of those axis reads (see `GcPlanEntry`'s
 *  doc) — projected as the literal `"orphan"` placeholder rather than a
 *  fabricated value. */
function toGcPlanEntryView(entry: GcPlanEntry): WorktreeGcPlanEntryView {
  if (entry.orphan) {
    return {
      path: entry.path,
      branch: entry.branch,
      head: entry.head,
      class: entry.class,
      orphan: true,
      ...(entry.reclaimReason ? { reclaimReason: entry.reclaimReason } : {}),
      tree: "orphan",
      integration: { state: "orphan" },
      liveness: { state: "orphan", sessionCount: 0 },
    }
  }
  if (entry.prunable) {
    return {
      path: entry.path,
      branch: entry.branch,
      head: entry.head,
      class: entry.class,
      prunable: true,
      ...(entry.reclaimReason ? { reclaimReason: entry.reclaimReason } : {}),
      ...(entry.holdReason ? { holdReason: entry.holdReason } : {}),
      ...(entry.heldBecause ? { heldBecause: entry.heldBecause } : {}),
      tree: "prunable",
      integration: { state: "prunable" },
      liveness: { state: "prunable", sessionCount: 0 },
    }
  }
  // Held by a guard before any axis was read (classify-failed, or a protected
  // orphan or prunable directory).
  if (entry.holdReason && !entry.tree) {
    return {
      path: entry.path,
      branch: entry.branch,
      head: entry.head,
      class: entry.class,
      holdReason: entry.holdReason,
      ...(entry.heldBecause ? { heldBecause: entry.heldBecause } : {}),
      ...(entry.holdDetail ? { holdDetail: entry.holdDetail } : {}),
      tree: "unknown",
      integration: { state: "unknown" },
      liveness: { state: "unknown", sessionCount: 0 },
    }
  }
  const tree = entry.tree
  const integrationState = entry.integration
  const liveness = entry.liveness
  if (!tree || !integrationState || !liveness) {
    throw new Error(`gc: non-orphan plan entry missing tree/integration/liveness for ${entry.path}`)
  }
  const integration: { state: string; pr?: number } = { state: integrationState.state }
  if ("pr" in integrationState) integration.pr = integrationState.pr
  return {
    path: entry.path,
    branch: entry.branch,
    head: entry.head,
    class: entry.class,
    ...(entry.reclaimReason ? { reclaimReason: entry.reclaimReason } : {}),
    ...(entry.holdReason ? { holdReason: entry.holdReason } : {}),
    ...(entry.holdDetail ? { holdDetail: entry.holdDetail } : {}),
    ...(entry.heldBecause ? { heldBecause: entry.heldBecause } : {}),
    ...(entry.dirtyNoWork ? { dirtyNoWork: entry.dirtyNoWork } : {}),
    ...(entry.indexMtimeMs !== undefined ? { indexMtimeMs: entry.indexMtimeMs } : {}),
    tree: tree.state,
    integration,
    liveness: {
      state: liveness.state,
      sessionCount: livenessSessionCount(liveness),
    },
  }
}

/** Runtime-local projection of one `GcApplyOutcome` — preserves every
 *  discriminant `result` and only the extra fields that variant carries. */
function toGcOutcomeView(outcome: GcApplyOutcome): WorktreeGcOutcomeView {
  const base = {
    path: outcome.path,
    branch: outcome.branch,
    ...("localFilesBackedUp" in outcome && outcome.localFilesBackedUp ? { localFilesBackedUp: outcome.localFilesBackedUp } : {}),
  }
  switch (outcome.result) {
    case "reclaimed":
      return { ...base, result: outcome.result, ...(outcome.reclaimReason ? { reclaimReason: outcome.reclaimReason } : {}) }
    case "salvaged":
      return { ...base, result: outcome.result, salvageDir: outcome.salvageDir }
    case "held":
      return {
        ...base,
        result: outcome.result,
        ...(outcome.holdReason ? { holdReason: outcome.holdReason } : {}),
        ...(outcome.holdDetail ? { holdDetail: outcome.holdDetail } : {}),
        heldBecause: outcome.heldBecause,
      }
    case "aborted-reclassified":
      return {
        ...base,
        result: outcome.result,
        from: outcome.from,
        to: outcome.to,
        ...(outcome.holdReason ? { holdReason: outcome.holdReason } : {}),
        ...(outcome.holdDetail ? { holdDetail: outcome.holdDetail } : {}),
        ...(outcome.heldBecause ? { heldBecause: outcome.heldBecause } : {}),
      }
    case "failed":
      return { ...base, result: outcome.result, message: outcome.message }
    case "skipped-stale":
      return { ...base, result: outcome.result, reason: outcome.reason }
    default:
      return { ...base, result: outcome.result }
  }
}

/** Inverse of {@link toGcPlanEntryView} for the fields `applyGc` reads (path, branch, head, class, reasons, index mtime). */
function fromGcPlanEntryView(view: WorktreeGcPlanEntryView): GcPlanEntry {
  return {
    path: view.path,
    branch: view.branch,
    head: view.head,
    class: view.class,
    ...(view.reclaimReason ? { reclaimReason: view.reclaimReason } : {}),
    ...(view.holdReason ? { holdReason: view.holdReason as NonNullable<GcPlanEntry["holdReason"]> } : {}),
    ...(view.holdDetail ? { holdDetail: view.holdDetail } : {}),
    ...(view.heldBecause ? { heldBecause: view.heldBecause as NonNullable<GcPlanEntry["heldBecause"]> } : {}),
    ...(view.indexMtimeMs !== undefined ? { indexMtimeMs: view.indexMtimeMs } : {}),
    ...(view.orphan ? { orphan: true } : {}),
    ...(view.prunable ? { prunable: true } : {}),
  }
}

/**
 * Real directories of the installed apps: a worktree holding one is in use.
 * Throws when `apps.json` cannot be trusted, so every caller removes nothing.
 */
async function installedAppDirs(): Promise<string[]> {
  const apps = await Promise.all(installedAppDirsStrict().map(dir => realpath(dir).catch(() => dir)))
  // With the apps, on every run: a worktree that holds the access records or the configuration.
  return [...apps, ...protectedPathSpellings()]
}

/**
 * Concrete `WorktreeGcRunner` for the daemon — the injected port behind
 * `worktree_gc` and `POST /worktrees/gc`. Lives in the CLI (not the runtime)
 * because it runs the `planGc` / `applyGc` engine over `@agentproto/worktree`,
 * the heavy dependency the runtime deliberately refuses to take. Mirrors the
 * exact construction used by `agentproto worktree gc`: resolves the owning
 * repo, wires the same forge/memo/default-branch `gc` uses, always plans, and
 * only applies when `apply` is set. Defaulting to a dry run is enforced at the
 * tool/route boundary (`apply` defaults false); this runner just honors it.
 */
export function makeWorktreeGcRunner(): WorktreeGcRunner {
  return async ({
    repoRoot: repoRootCandidate,
    apply,
    salvageDirty,
    includeDetached,
    protectedPaths,
    noisePaths,
    ignoredArtifacts: ignoredArtifactsInput,
    activeMinutes: activeMinutesInput,
    expectedPlan,
    reviewedPaths,
    onlyBranches,
    minIdleHoursFloor,
    refuseRemoval,
    leftovers,
    maxNewPrs,
    onProgress,
  }): Promise<WorktreeGcResult> => {
    const lookup = repoRootFailure(resolve(repoRootCandidate))
    if (lookup.root === undefined) {
      throw new Error(repoRootErrorMessage("worktree_gc", lookup))
    }
    const repoRoot = lookup.root
    const [forge, defaultBranch, worktreesRoot] = await Promise.all([
      createForgeClient(repoRoot),
      detectDefaultBranch(repoRoot),
      resolveWorktreesRoot(undefined),
    ])
    const repoName = repoLabel(repoRoot)
    const memo = new FileVerdictMemoStore()
    const defaultBranchRef = `origin/${defaultBranch}`
    const layered = await resolveRepoGcRules(repoRoot, defaultBranchRef)
    const ignoredArtifacts = ignoredArtifactsInput ?? layered.ignoredArtifacts
    const activeMinutes = activeMinutesInput ?? layered.activeMinutes
    // An explicit per-call window (even 0) overrides the layered idle window.
    const layeredIdleHours = activeMinutesInput !== undefined ? undefined : layered.minIdleHours
    // A floor only ever raises the window: the layered `activeMinutes` counts
    // too, since an idle window replaces it.
    const minIdleHours =
      minIdleHoursFloor === undefined
        ? layeredIdleHours
        : Math.max(minIdleHoursFloor, layeredIdleHours ?? 0, (activeMinutes ?? 0) / 60)
    const mergedIdleHours =
      minIdleHoursFloor === undefined && minIdleHours !== undefined ? layered.mergedIdleHours : undefined

    // An installed app runs from its directory with no session in it: every run
    // of this port (the scheduled sweep included) keeps that worktree.
    const keptPaths = [...(protectedPaths ?? []), ...(await installedAppDirs())]

    // An empty list means "nothing to settle", never "run a gc instead".
    if (leftovers) {
      const settled = await resolveLeftovers(leftovers, {
        repoRoot,
        repoName,
        forge,
        memo,
        defaultBranchRef,
        protectedPaths: keptPaths,
        liveSessionCwds: protectedPaths,
        ...(noisePaths ? { noisePaths } : {}),
        ...(ignoredArtifacts ? { ignoredArtifacts } : {}),
        ...(activeMinutes !== undefined ? { activeMinutes } : {}),
        ...(minIdleHours !== undefined ? { minIdleHours } : {}),
        ...(maxNewPrs !== undefined ? { maxNewPrs } : {}),
        verdicts: new FileBranchVerdictStore(),
        dryRun: !apply,
      })
      return apply ? { mode: "apply", outcomes: [], leftovers: settled } : { mode: "plan", plan: [], leftovers: settled }
    }

    // Applying a plan an earlier dry run produced: no re-plan, `applyGc` re-checks every
    // entry against it and skips whatever changed since (`skipped-stale`).
    const plan =
      apply && expectedPlan
        ? expectedPlan.map(fromGcPlanEntryView)
        : await planGc({
            repoRoot,
            repoName,
            forge,
            memo,
            defaultBranchRef,
            includeDetached,
            worktreesRoot: join(worktreesRoot, repoName),
            protectedPaths: keptPaths,
            liveSessionCwds: protectedPaths,
            ...(onlyBranches ? { onlyBranches } : {}),
            ...(noisePaths ? { noisePaths } : {}),
            ...(ignoredArtifacts ? { ignoredArtifacts } : {}),
            ...(activeMinutes !== undefined ? { activeMinutes } : {}),
            ...(minIdleHours !== undefined ? { minIdleHours } : {}),
            ...(mergedIdleHours !== undefined ? { mergedIdleHours } : {}),
            ...(onProgress ? { onProgress } : {}),
          })

    if (!apply) {
      return { mode: "plan", plan: plan.map(toGcPlanEntryView) }
    }

    const outcomes = await applyGc(plan, {
      repoRoot,
      repoName,
      forge,
      memo,
      defaultBranchRef,
      includeDetached,
      salvageDirty,
      protectedPaths: keptPaths,
      liveSessionCwds: protectedPaths,
      ...(onlyBranches ? { onlyBranches } : {}),
      ...(refuseRemoval ? { refuseRemoval } : {}),
      ...(noisePaths ? { noisePaths } : {}),
      ...(ignoredArtifacts ? { ignoredArtifacts } : {}),
      ...(activeMinutes !== undefined ? { activeMinutes } : {}),
      ...(minIdleHours !== undefined ? { minIdleHours } : {}),
      ...(mergedIdleHours !== undefined ? { mergedIdleHours } : {}),
      // Same store and repo key `branch_gc` reads its verdicts from.
      ...(reviewedPaths?.length ? { reviewed: { paths: reviewedPaths, verdicts: new FileBranchVerdictStore() } } : {}),
    })
    return { mode: "apply", outcomes: outcomes.map(toGcOutcomeView) }
  }
}

/**
 * Concrete `WorktreeAutoReclaimer` for the daemon — the injected port behind
 * `sessions.ts`'s exit-time auto-reclaim (`SessionDescriptor.
 * worktreeAutoProvisioned` / `emitExited`). Scoped to exactly the one
 * worktree path a session's own exit is allowed to touch: resolves the
 * owning repo from it and delegates straight to `reclaimOneWorktree` — the
 * SAME classify → re-verify → remove pipeline `worktree gc`/`worktree_gc`
 * use, applied to a plan of size one, never a second removal path. A path
 * that isn't (or no longer is) inside a git repo is a silent no-op — the
 * worktree it would have named is already gone, nothing to reclaim.
 *
 * Its `protectedPaths` are the installed apps' directories only, not OTHER
 * live sessions: the
 * `WorktreeAutoReclaimer` port (`worktree-isolation.ts`) is a bare `(path:
 * string) => Promise<void>` with no registry handle, and its one call site
 * (`sessions.ts`'s `emitExited`) fires for every terminal session — widening
 * the port to also thread through every other live session's cwd would
 * change a stable port contract (and its test doubles, e.g.
 * `worktree-auto-reclaim.test.ts`'s `recordingReclaimer`) for a case this
 * already handles correctly: `reclaimOneWorktree` below still calls
 * `computeWorktreeStatus` → `classify` fresh, and now that `computeLiveness`
 * reads the full bucket-union sessions snapshot (not just the frozen legacy
 * file), a genuinely live OTHER session whose cwd sits inside this same
 * worktree is already caught by that liveness axis and holds instead of
 * reclaiming — no session cwd is needed on this path for that case to be
 * safe.
 */
export function makeWorktreeAutoReclaimer(): WorktreeAutoReclaimer {
  return async (worktreePath: string): Promise<void> => {
    // A session that started from prepared sources may still have background
    // phases running in its worktree; its exit has cancelled them, so wait for
    // them to stop before the worktree is classified for removal.
    await settledWorktreePreparation(worktreePath)
    const repoRoot = repoRootOf(resolve(worktreePath))
    if (!repoRoot) return
    const [forge, defaultBranch] = await Promise.all([
      createForgeClient(repoRoot),
      detectDefaultBranch(repoRoot),
    ])
    const outcome = await reclaimOneWorktree(worktreePath, {
      repoRoot,
      repoName: repoLabel(repoRoot),
      forge,
      memo: new FileVerdictMemoStore(),
      defaultBranchRef: `origin/${defaultBranch}`,
      protectedPaths: await installedAppDirs(),
    })
    if (outcome?.result === "failed") {
      throw new Error(`worktree auto-reclaim failed for ${worktreePath}: ${outcome.message}`)
    }
  }
}

/**
 * Concrete `SandboxCheckpointReclaimer` for the daemon — the injected port
 * behind `sessions.ts`'s exit-time checkpoint gc (`SandboxCheckpointReclaimer`):
 * when a sandboxed session whose work branch is `wt/<slug>` ends and the work
 * rescued onto `agentproto-checkpoint/wt/<slug>` is provably elsewhere, that
 * ref is deleted from the remote. Delegates to `reclaimOneSandboxCheckpoint`
 * (the same engine `sandbox checkpoint-gc` runs), scoped to the ONE ref the
 * ended session owns. A cwd that is not inside a git repo is a silent no-op.
 */
export function makeSandboxCheckpointReclaimer(): SandboxCheckpointReclaimer {
  return async ({ cwd, branch }: { cwd?: string; branch: string }): Promise<void> => {
    const repoRoot = repoRootOf(resolve(cwd ?? process.cwd()))
    if (!repoRoot) return
    let forge: Pick<ForgeClient, "pullRequestsForBranch"> | null = null
    try {
      forge = await createForgeClient(repoRoot)
    } catch {
      forge = null
    }
    const outcome = await reclaimOneSandboxCheckpoint({ repoRoot, workBranch: branch, forge })
    if ("skipped" in outcome) return
    if (outcome.result === "deleted") return
    if (outcome.result === "failed") {
      throw new Error(`sandbox checkpoint gc aborted for ${outcome.ref}: ${outcome.message ?? "unknown"}`)
    }
  }
}

/**
 * Concrete `SandboxCheckpointGcRunner` for the daemon — the injected port
 * behind `sandbox_checkpoint_gc`. Same engine as `agentproto sandbox
 * checkpoint-gc`: always plans; only an `apply` deletes, and the engine
 * re-plans and re-classifies every ref immediately before each delete so a
 * plan that went stale can never remove work that has since changed.
 */
export function makeSandboxCheckpointGcRunner(): SandboxCheckpointGcRunner {
  return async ({ repoRoot: candidate, apply, base, remote }) => {
    const lookup = repoRootFailure(resolve(candidate))
    if (lookup.root === undefined) {
      throw new Error(repoRootErrorMessage("sandbox_checkpoint_gc", lookup))
    }
    const repoRoot = lookup.root
    const input = {
      repoRoot,
      ...(base ? { base } : {}),
      ...(remote ? { remote } : {}),
    }
    const plan = await planSandboxCheckpointGc(input)
    if (!apply) return { mode: "plan", plan, summary: summarizeSandboxCheckpointGcPlan(plan) }
    // `applySandboxCheckpointGc` re-plans internally; this first plan is the
    // report's pre-apply view, never the basis for a delete.
    const result = await applySandboxCheckpointGc(input)
    return { mode: "apply", plan, summary: summarizeSandboxCheckpointGcPlan(plan), outcomes: result.outcomes }
  }
}

/**
 * Concrete {@link OpenPrResolver} for the daemon PR-provenance reconciler:
 * given a session cwd, resolve the OPEN PR whose head is that cwd's git branch,
 * reusing the same forge client the worktree-status join uses. Any failure —
 * not a git repo, detached HEAD, unreachable forge, non-GitHub origin — is a
 * `null` ("no PR right now"), never a throw (the reconciler is best-effort).
 * The PR url is built from the `origin` remote so no extra `gh` call is needed.
 */
export function makeOpenPrResolver(deps?: {
  /** Test seam — defaults to {@link createForgeClient}. */
  createForge?: (repoRoot: string) => Promise<Pick<ForgeClient, "pullRequestsForBranch">>
}): OpenPrResolver {
  return async (cwd: string, opts?: { branch?: string }): Promise<{ number: number; url: string } | null> => {
    try {
      const repoRoot = repoRootOf(resolve(cwd))
      if (!repoRoot) return null
      // An explicit branch (a sandboxed session's in-box work branch) wins
      // over the checkout's own — `cwd` then only identifies the repo.
      const branch = opts?.branch ?? worktreeBranch(cwd)
      if (!branch) return null
      // "The open PR whose head is this cwd's branch" is only a meaningful
      // question on a topic branch. On the repo's default branch it turns
      // into a trap: any open PR whose head happens to BE the default branch
      // (they exist — e.g. a demo PR from a fork-less clone) would be
      // attributed to every session sitting at the repo root, stamping the
      // wrong session into its footer and polluting descriptors.
      if (branch === (await detectDefaultBranch(repoRoot))) return null
      const forge = await (deps?.createForge ?? createForgeClient)(repoRoot)
      const open = (await forge.pullRequestsForBranch(branch))
        .filter(pr => pr.state === "open")
        .sort((a, b) => a.number - b.number)[0]
      if (!open) return null
      const remote = spawnSync("git", ["-C", repoRoot, "remote", "get-url", "origin"], {
        encoding: "utf8",
      })
      const parsed = remote.status === 0 ? parseGithubOwnerRepo(remote.stdout.trim()) : null
      if (!parsed) return null
      return {
        number: open.number,
        url: `https://github.com/${parsed.owner}/${parsed.repo}/pull/${open.number}`,
      }
    } catch {
      return null
    }
  }
}

/**
 * Concrete {@link PrStateResolver} for the Activity projector's PR settlement
 * pass: given a PR url, resolve its current forge state. Asks `gh pr view
 * <url> --json state` — the url form needs no repo cwd and inherits the
 * caller's own `gh auth` session, the same zero-config posture as
 * `GhCliForgeClient` (`ForgeClient`'s branch/commit verbs can't answer a
 * lone PR NUMBER, and `createForgeClient` needs a repoRoot this port doesn't
 * have — a url is all the projector knows). Async `execFile`, not
 * `spawnSync`: this runs inside the daemon on a periodic sweep, so it must
 * not block the event loop per PR. A MERGED/CLOSED verdict is immutable, so
 * it is memoised for the daemon's lifetime (the worktree verdict-memo
 * rationale, in-memory — the projector caches too, but a restart-fresh
 * projector re-asks through here). Any failure — non-GitHub url, missing/
 * unauthenticated `gh`, unreachable forge — is `null` ("unknown right now"),
 * never a throw (the settlement pass is best-effort).
 */
export function makePrStateResolver(): PrStateResolver {
  const verdicts = new Map<string, PrResolution>()
  return async (prUrl: string): Promise<PrResolution | null> => {
    const memo = verdicts.get(prUrl)
    if (memo) return memo
    // Cheap shape guard so garbage never spawns a process. GitHub-only for
    // now — mirrors makeOpenPrResolver's parseGithubOwnerRepo scope.
    if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(prUrl)) return null
    const raw = await new Promise<string | null>(resolvePromise => {
      execFile(
        "gh",
        ["pr", "view", prUrl, "--json", "state,mergedAt"],
        { encoding: "utf8" },
        (err, stdout) => resolvePromise(err ? null : stdout),
      )
    })
    if (raw === null) return null
    let parsed: { state?: unknown; mergedAt?: unknown }
    try {
      parsed = JSON.parse(raw) as typeof parsed
    } catch {
      return null
    }
    const state = typeof parsed.state === "string" ? parsed.state.trim().toUpperCase() : ""
    const mergedAt = typeof parsed.mergedAt === "string" && parsed.mergedAt ? parsed.mergedAt : undefined
    switch (state) {
      case "MERGED": {
        const verdict: PrResolution = { state: "merged", ...(mergedAt ? { mergedAt } : {}) }
        verdicts.set(prUrl, verdict)
        return verdict
      }
      case "CLOSED": {
        const verdict: PrResolution = { state: "closed" }
        verdicts.set(prUrl, verdict)
        return verdict
      }
      case "OPEN":
        return { state: "open" }
      default:
        return null
    }
  }
}

/**
 * The PR text reader behind the runtime's task links: a PR's title, head
 * branch and body joined, so `Closes task_…` and mentions can be found. A
 * separate `gh` call from {@link makePrStateResolver}, made once when a PR is
 * opened (and retried on later sweeps while it fails), never by the periodic
 * state sweep. `null` when the forge could not be asked.
 */
export function makePrTextReader(): (prUrl: string) => Promise<string | null> {
  return async prUrl => {
    if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(prUrl)) return null
    const raw = await new Promise<string | null>(resolvePromise => {
      execFile("gh", ["pr", "view", prUrl, "--json", "title,headRefName,body"], { encoding: "utf8" }, (err, stdout) =>
        resolvePromise(err ? null : stdout),
      )
    })
    if (raw === null) return null
    try {
      const parsed = JSON.parse(raw) as { title?: unknown; headRefName?: unknown; body?: unknown }
      return [parsed.title, parsed.headRefName, parsed.body].filter((v): v is string => typeof v === "string" && v !== "").join("\n")
    } catch {
      return null
    }
  }
}

async function runNew(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      repo: { type: "string" },
      base: { type: "string" },
      branch: { type: "string" },
      root: { type: "string" },
      "no-setup": { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  const slug = positionals[0]
  if (!slug) {
    process.stderr.write(
      "agentproto worktree new: missing slug.\n" +
        "  Try: agentproto worktree new <slug> [--repo <dir>] [--base <ref>] [--branch <name>]\n",
    )
    return 2
  }

  const lookup = repoRootFailure(resolve(values.repo ?? process.cwd()))
  if (lookup.root === undefined) {
    process.stderr.write(`${repoRootErrorMessage("agentproto worktree new", lookup)}\n`)
    return 2
  }
  const repoRoot = lookup.root

  const root = await resolveWorktreesRoot(values.root)
  const dir = join(root, repoLabel(repoRoot), slug)

  // Every worktree of a dependency-heavy repo can take gigabytes: say so up
  // front when the root sits on a system disk that is already short on space.
  const volumeWarning = await checkWorktreesRootVolume(root)
  if (volumeWarning) process.stderr.write(`agentproto worktree new: warning: ${volumeWarning}\n`)

  try {
    const provisioned = await runTool({
      tool: provisionWorktreeTool,
      candidates,
      input: {
        repoRoot,
        slug,
        dir,
        ...(values.branch !== undefined ? { branch: values.branch } : {}),
        ...(values.base !== undefined ? { base: values.base } : {}),
        ...(values["no-setup"] ? { runSetup: false } : {}),
      },
    })

    if (values.json) {
      process.stdout.write(JSON.stringify(provisioned, null, 2) + "\n")
    } else {
      process.stdout.write(`worktree created  ${provisioned.cwd}  (branch ${provisioned.branch})\n`)
      // `runSetup` already pointed the setup hooks (pnpm install/build) at the
      // shared cache (see lifecycle.ts's runSetup), so this worktree is
      // gate-ready. That injection only covers the setup run itself, though:
      // a LATER manual `pnpm build`/`turbo run build` typed into a plain shell
      // opened in this worktree starts a fresh process with no memory of it.
      // Print the same resolved value here so copy-pasting one export line
      // gets manual builds the same cache hit, instead of requiring a trip to
      // AGENTS.md to rediscover the var name and precedence.
      process.stdout.write(
        `turbo cache      ${resolveWorktreesTurboCacheDir()}  ` +
          `(export TURBO_CACHE_DIR=... to reuse it in manual builds run outside \`worktree.setup\`)\n`,
      )
      // Same for the pnpm store: setup ran against one store on the worktrees'
      // volume with clone-or-copy imports; a manual install needs both too.
      process.stdout.write(
        `pnpm store       ${resolveWorktreesPnpmStoreDir(provisioned.cwd)}  ` +
          `(export npm_config_store_dir=... npm_config_package_import_method=clone-or-copy for manual installs)\n`,
      )
    }
    return 0
  } catch (err) {
    process.stderr.write(`agentproto worktree new: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

// ── shared: resolve a <path|slug> positional to (repoRoot, cwd, branch) ────────

interface ResolvedWorktreeTarget {
  repoRoot: string
  cwd: string
  /** `undefined` for a detached HEAD (git reports "HEAD" for `--abbrev-ref`). */
  branch: string | undefined
}

/** The branch a worktree at `cwd` is on, or `undefined` for a detached HEAD
 * (git reports "HEAD" for `--abbrev-ref`), so cleanup knows what to delete. */
function worktreeBranch(cwd: string): string | undefined {
  const res = spawnSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" })
  const raw = res.status === 0 ? res.stdout.trim() : undefined
  return raw && raw !== "HEAD" ? raw : undefined
}

type SlugLookup =
  | { kind: "found"; repoRoot: string; cwd: string }
  | { kind: "ambiguous"; matches: string[] }
  | { kind: "none"; searched: string[]; failure?: RepoRootFailureDetails }

/**
 * Resolve a worktree *slug* (`model-catalog-3axis`) — or its branch spelling
 * (`wt/model-catalog-3axis`, as `ls` displays it) — to its on-disk worktree,
 * independent of cwd. `worktree new` lays every worktree it creates down at
 * `<worktrees.root>/<repoLabel>/<slug>` (dir named for the slug, branch
 * `wt/<slug>`); scanning that root is how `rm <slug>` resolves the owning repo
 * from a cwd *outside* it — which plain `resolve(<slug>)` (→ `<cwd>/<slug>`,
 * not a git dir) never could. Honors the same `worktrees.root` precedence as
 * `new` (env `AGENTPROTO_WORKTREES_ROOT` > config.json > default).
 */
async function lookupWorktreeSlug(slug: string, repoFlag: string | undefined): Promise<SlugLookup> {
  const bare = slug.replace(/^wt\//, "")
  const root = await resolveWorktreesRoot(undefined)

  // --repo pins the owning repo, so only its label bucket can hold the slug.
  // Otherwise scan every <root>/<repoLabel>/ bucket for a matching child.
  let buckets: string[]
  let pinnedFailure: RepoRootFailureDetails | undefined
  if (repoFlag) {
    const pinned = repoRootFailure(resolve(repoFlag))
    if (pinned.root !== undefined) {
      buckets = [repoLabel(pinned.root)]
    } else {
      buckets = []
      pinnedFailure = pinned
    }
  } else {
    try {
      buckets = readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    } catch {
      buckets = []
    }
  }

  const searched: string[] = []
  const found: { repoRoot: string; cwd: string }[] = []
  let scanFailure: RepoRootFailureDetails | undefined
  for (const bucket of buckets) {
    const cwd = join(root, bucket, bare)
    searched.push(cwd)
    if (!existsSync(cwd)) continue
    const lookup = repoRootFailure(cwd)
    if (lookup.root !== undefined) {
      found.push({ repoRoot: lookup.root, cwd })
    } else if (lookup.reason !== "not_repo") {
      scanFailure ??= lookup
    }
  }

  if (found.length === 1) {
    const only = found[0]!
    return { kind: "found", repoRoot: only.repoRoot, cwd: only.cwd }
  }
  if (found.length > 1) return { kind: "ambiguous", matches: found.map((f) => f.cwd) }
  const failure = pinnedFailure ?? scanFailure
  return { kind: "none", searched, ...(failure ? { failure } : {}) }
}

/** Resolves the shared `<path|slug> [--repo <dir>]` positional both `rm` and `archive` take. Writes its own error and returns `null` on failure. */
async function resolveWorktreeTarget(
  target: string | undefined,
  repoFlag: string | undefined,
  cmdName: string,
): Promise<ResolvedWorktreeTarget | null> {
  if (!target) {
    process.stderr.write(
      `agentproto worktree ${cmdName}: missing worktree path.\n` +
        `  Try: agentproto worktree ${cmdName} <path|slug>  (see \`agentproto worktree ls\`)\n`,
    )
    return null
  }

  // 1. An explicit path that exists on disk — `rm <abs>` / `rm ./rel` run from
  //    anywhere, and `rm <slug>` when cwd already sits at the slug's parent.
  //    Derive the owning MAIN repo from --repo, else the path's own git dir.
  const asPath = resolve(target)
  let pathFailure: RepoRootFailureDetails | undefined
  if (existsSync(asPath)) {
    const lookup = repoRootFailure(resolve(repoFlag ?? asPath))
    if (lookup.root !== undefined) {
      return { repoRoot: lookup.root, cwd: asPath, branch: worktreeBranch(asPath) }
    }
    pathFailure = lookup
  }

  // 2. Otherwise treat `target` as a worktree slug placed under `worktrees.root`
  //    — the same cwd-independent source `new` writes to and `ls` reflects —
  //    so `rm <slug>` / `rm wt/<slug>` resolves from a cwd outside the repo.
  const lookup = await lookupWorktreeSlug(target, repoFlag)
  if (lookup.kind === "found") {
    return { repoRoot: lookup.repoRoot, cwd: lookup.cwd, branch: worktreeBranch(lookup.cwd) }
  }
  if (lookup.kind === "ambiguous") {
    process.stderr.write(
      `agentproto worktree ${cmdName}: "${target}" matches worktrees under more than one repo:\n` +
        lookup.matches.map((m) => `    ${m}`).join("\n") +
        `\n  Pass the full path, or --repo <dir> to pick one.\n`,
    )
    return null
  }

  // 3. Neither a path nor a known slug — say why if resolving the repo failed,
  //    otherwise list where we looked and how to recover.
  const failure = pathFailure ?? lookup.failure
  if (failure) {
    process.stderr.write(`${repoRootErrorMessage(`agentproto worktree ${cmdName}`, failure)}\n`)
    return null
  }
  const where =
    lookup.searched.length > 0
      ? `  Looked for a path at ${asPath}, and a worktree slug under:\n` +
        lookup.searched.map((s) => `    ${s}`).join("\n") +
        "\n"
      : `  Looked for a path at ${asPath} (no worktrees.root buckets to scan for a slug).\n`
  process.stderr.write(
    `agentproto worktree ${cmdName}: could not resolve the git repo for "${target}".\n` +
      where +
      `  Run from inside the repo, pass the worktree path, or use --repo <dir>.\n`,
  )
  return null
}

// ── rm ──────────────────────────────────────────────────────────────────

/** The guarded destructive verb: refuses a dirty tree unless the matching `--discard-*` flag authorizes it. */
async function runRm(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      repo: { type: "string" },
      base: { type: "string" },
      "keep-branch": { type: "boolean" },
      force: { type: "boolean" },
      "discard-untracked": { type: "boolean" },
      "discard-modified": { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  const resolved = await resolveWorktreeTarget(positionals[0], values.repo, "rm")
  if (!resolved) return 2
  const { repoRoot, cwd, branch } = resolved

  const branchDecision = branch
    ? await decideBranchFate({ repoRoot, cwd, branch, keepBranch: Boolean(values["keep-branch"]), force: Boolean(values.force) })
    : null

  try {
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: {
        repoRoot,
        cwd,
        ...(branch ? { branch } : {}),
        deleteBranch: branchDecision ? branchDecision.action === "deleted" : false,
        discardUntracked: Boolean(values["discard-untracked"]),
        discardModified: Boolean(values["discard-modified"]),
        ...(values.base !== undefined ? { base: values.base } : {}),
      },
    })
  } catch (err) {
    if (err instanceof WorktreeNotRemovableError) {
      process.stderr.write(`agentproto worktree rm: ${err.message}\n`)
      return 1
    }
    process.stderr.write(`agentproto worktree rm: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }

  if (values.json) {
    process.stdout.write(
      JSON.stringify({ removed: cwd, branch: branch ?? null, branchDecision: branchDecision ?? null }, null, 2) + "\n",
    )
  } else {
    process.stdout.write(`worktree removed  ${cwd}${branch ? `  (branch ${branch})` : ""}\n`)
    if (branch && branchDecision) process.stdout.write(formatBranchDecision(branch, branchDecision) + "\n")
  }
  return 0
}

/** Tip of the worktree's HEAD, then the shared keep-unless-proven-merged guard (`decideBranchDeletion`). */
async function decideBranchFate(input: {
  repoRoot: string
  cwd: string
  branch: string
  keepBranch: boolean
  force: boolean
}): Promise<BranchDeletionDecision> {
  const tipRes = spawnSync("git", ["-C", input.cwd, "rev-parse", "HEAD"], { encoding: "utf8" })
  const tipSha = tipRes.status === 0 ? tipRes.stdout.trim() : ""
  const defaultBranch = await detectDefaultBranch(input.repoRoot)
  const originRef = `origin/${defaultBranch}`
  const hasOrigin = spawnSync("git", ["-C", input.repoRoot, "rev-parse", "--verify", "--quiet", `${originRef}^{commit}`]).status === 0
  if (!tipSha) {
    return input.keepBranch || !input.force
      ? { action: "kept", reason: input.keepBranch ? "--keep-branch" : "could not resolve HEAD; pass --force to delete it anyway", commitsNotOnAnyRemote: null }
      : { action: "deleted", reason: "could not resolve HEAD; deleted because of --force", commitsNotOnAnyRemote: null }
  }
  return decideBranchDeletion({
    repoRoot: input.repoRoot,
    baseRef: hasOrigin ? originRef : defaultBranch,
    branch: input.branch,
    tipSha,
    keepBranch: input.keepBranch,
    force: input.force,
  })
}

function formatBranchDecision(branch: string, decision: BranchDeletionDecision): string {
  return `branch ${branch} ${decision.action === "kept" ? "kept" : "deleted"}: ${decision.reason}`
}

// ── archive ─────────────────────────────────────────────────────────────

/** Salvage-then-remove (PLAN.md §5.2 layer 4): snapshot uncommitted state, then remove with both discard flags granted. */
async function runArchive(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      repo: { type: "string" },
      base: { type: "string" },
      "keep-branch": { type: "boolean" },
      force: { type: "boolean" },
      json: { type: "boolean" },
    },
  })

  const resolved = await resolveWorktreeTarget(positionals[0], values.repo, "archive")
  if (!resolved) return 2
  const { repoRoot, cwd, branch } = resolved

  const tipRes = spawnSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8" })
  if (tipRes.status !== 0) {
    process.stderr.write(`agentproto worktree archive: could not resolve HEAD for "${cwd}".\n`)
    return 2
  }
  const tipSha = tipRes.stdout.trim()

  const branchDecision = branch
    ? await decideBranchFate({ repoRoot, cwd, branch, keepBranch: Boolean(values["keep-branch"]), force: Boolean(values.force) })
    : null

  let salvageDir: string
  try {
    const result = await salvageWorktree({
      repoRoot,
      repoName: repoLabel(repoRoot),
      worktreePath: cwd,
      branch: branch ?? null,
      tipSha,
      slug: branch ?? basename(cwd),
      ...(branchDecision ? { branchDecision } : {}),
    })
    salvageDir = result.dir
  } catch (err) {
    process.stderr.write(
      `agentproto worktree archive: salvage failed, nothing removed: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  try {
    await runTool({
      tool: cleanupWorktreeTool,
      candidates,
      input: {
        repoRoot,
        cwd,
        ...(branch ? { branch } : {}),
        deleteBranch: branchDecision ? branchDecision.action === "deleted" : false,
        discardUntracked: true,
        discardModified: true,
        ...(values.base !== undefined ? { base: values.base } : {}),
      },
    })
  } catch (err) {
    process.stderr.write(
      `agentproto worktree archive: salvaged to ${salvageDir}, but removal failed: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  if (values.json) {
    process.stdout.write(
      JSON.stringify({ archived: cwd, branch: branch ?? null, salvageDir, branchDecision: branchDecision ?? null }, null, 2) + "\n",
    )
  } else {
    process.stdout.write(`worktree archived  ${cwd}${branch ? `  (branch ${branch})` : ""}  (salvaged to ${salvageDir})\n`)
    if (branch && branchDecision) process.stdout.write(formatBranchDecision(branch, branchDecision) + "\n")
  }
  return 0
}

// ── gc ──────────────────────────────────────────────────────────────────

/**
 * `gc` (PLAN.md §5, PR-D): dry-run by default, `--apply` executes. All the
 * safety logic lives in `@agentproto/worktree`'s `planGc`/`applyGc` — this
 * is a thin shell that resolves the repo, wires up the same forge/memo `ls
 * --status` uses, and renders the result.
 */
async function runGc(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      repo: { type: "string" },
      apply: { type: "boolean" },
      "salvage-dirty": { type: "boolean" },
      "include-detached": { type: "boolean" },
      noise: { type: "string" },
      "ignored-artifacts": { type: "string" },
      "active-minutes": { type: "string" },
      concurrency: { type: "string" },
      json: { type: "boolean" },
    },
  })
  let concurrency: number | undefined
  if (values.concurrency !== undefined) {
    const parsed = Number(values.concurrency)
    if (!Number.isInteger(parsed) || parsed < 1) {
      process.stderr.write("agentproto worktree gc: --concurrency must be a positive integer.\n")
      return 2
    }
    concurrency = parsed
  }
  const noisePaths =
    values.noise === undefined ? undefined : values.noise.split(",").map((p) => p.trim()).filter(Boolean)
  let ignoredArtifacts: string[] | undefined =
    values["ignored-artifacts"] === undefined
      ? undefined
      : values["ignored-artifacts"].split(",").map((p) => p.trim()).filter(Boolean)
  let activeMinutes: number | undefined
  if (values["active-minutes"] !== undefined) {
    const parsed = Number(values["active-minutes"])
    if (!Number.isInteger(parsed) || parsed < 0) {
      process.stderr.write(
        "agentproto worktree gc: --active-minutes must be a non-negative integer (minutes; 0 disables the recent-activity guard).\n",
      )
      return 2
    }
    activeMinutes = parsed
  }

  const lookup = repoRootFailure(resolve(values.repo ?? process.cwd()))
  if (lookup.root === undefined) {
    process.stderr.write(`${repoRootErrorMessage("agentproto worktree gc", lookup)}\n`)
    return 2
  }
  const repoRoot = lookup.root

  const [forge, defaultBranch, worktreesRoot, live] = await Promise.all([
    createWarningForgeClient(repoRoot),
    detectDefaultBranch(repoRoot),
    resolveWorktreesRoot(undefined),
    fetchLiveSessionCwds(),
  ])
  if (live.note) process.stderr.write(`agentproto worktree gc: ${live.note}\n`)
  const liveSessionCwds = live.cwds ?? undefined
  const repoName = repoLabel(repoRoot)
  const memo = new FileVerdictMemoStore()
  const includeDetached = Boolean(values["include-detached"])
  const salvageDirty = Boolean(values["salvage-dirty"])
  const defaultBranchRef = `origin/${defaultBranch}`
  let layered
  try {
    layered = await resolveRepoGcRules(repoRoot, defaultBranchRef)
  } catch (err) {
    process.stderr.write(`agentproto worktree gc: invalid gc rules layer, refusing to run: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  let appDirs: string[]
  try {
    appDirs = await installedAppDirs()
  } catch (err) {
    process.stderr.write(`agentproto worktree gc: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  const protectedPaths = [...(liveSessionCwds ?? []), ...appDirs]
  ignoredArtifacts ??= layered.ignoredArtifacts
  const minIdleHours = activeMinutes !== undefined ? undefined : layered.minIdleHours
  const mergedIdleHours = minIdleHours !== undefined ? layered.mergedIdleHours : undefined
  activeMinutes ??= layered.activeMinutes

  const plan = await planGc({
    repoRoot,
    repoName,
    forge,
    memo,
    defaultBranchRef,
    includeDetached,
    worktreesRoot: join(worktreesRoot, repoName),
    onProgress: makeProgressReporter("worktree gc"),
    ...(concurrency !== undefined ? { concurrency } : {}),
    protectedPaths,
    ...(liveSessionCwds ? { liveSessionCwds } : {}),
    ...(noisePaths ? { noisePaths } : {}),
    ...(ignoredArtifacts !== undefined ? { ignoredArtifacts } : {}),
    ...(activeMinutes !== undefined ? { activeMinutes } : {}),
    ...(minIdleHours !== undefined ? { minIdleHours } : {}),
    ...(mergedIdleHours !== undefined ? { mergedIdleHours } : {}),
  })

  if (!values.apply) {
    printGcPlan(plan, salvageDirty, Boolean(values.json))
    return 0
  }

  const outcomes = await applyGc(plan, {
    repoRoot,
    repoName,
    forge,
    memo,
    defaultBranchRef,
    includeDetached,
    salvageDirty,
    protectedPaths,
    ...(liveSessionCwds ? { liveSessionCwds } : {}),
    ...(noisePaths ? { noisePaths } : {}),
    ...(ignoredArtifacts !== undefined ? { ignoredArtifacts } : {}),
    ...(activeMinutes !== undefined ? { activeMinutes } : {}),
    ...(minIdleHours !== undefined ? { minIdleHours } : {}),
    ...(mergedIdleHours !== undefined ? { mergedIdleHours } : {}),
  })
  printGcOutcomes(outcomes, Boolean(values.json))
  return outcomes.some((o) => o.result === "failed") ? 1 : 0
}

function printGcPlan(plan: readonly GcPlanEntry[], salvageDirty: boolean, json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(plan, null, 2) + "\n")
    return
  }
  if (plan.length === 0) {
    process.stdout.write("No worktrees.\n")
    return
  }
  process.stdout.write(
    `${"BRANCH".padEnd(28)}  ${"CLASS".padEnd(9)}  ${"ACTION".padEnd(30)}  ${"TREE".padEnd(16)}  ${"INTEGRATION".padEnd(26)}  PATH\n`,
  )
  const counts = { reclaim: 0, salvage: 0, hold: 0 }
  for (const entry of plan) {
    counts[entry.class]++
    process.stdout.write(formatGcPlanRow(entry, salvageDirty) + "\n")
  }
  process.stdout.write(
    `\n${counts.reclaim} reclaim, ${counts.salvage} salvage, ${counts.hold} hold. ` +
      `Dry run — pass --apply to execute` +
      (counts.salvage > 0 && !salvageDirty ? " (add --salvage-dirty to also archive salvage-class worktrees)" : "") +
      ".\n",
  )
}

function gcPlanAction(entry: GcPlanEntry, salvageDirty: boolean): string {
  if (entry.orphan) return "reclaim (orphan: git metadata gone, rm -rf)"
  if (entry.class === "reclaim") {
    if (entry.reclaimReason === "dep-bump") return "reclaim (dep-bump exemption: rm, delete branch)"
    if (entry.reclaimReason === "squash-merged" || entry.reclaimReason === "patch-merged" || entry.reclaimReason === "content-merged") {
      return `reclaim (${entry.reclaimReason}: rm, delete branch)`
    }
    if (entry.reclaimReason === "dirty-no-work") {
      return `reclaim (dirty-no-work: ${entry.dirtyNoWork?.cases.join("+") ?? "proven"}, restore ${entry.dirtyNoWork?.paths ?? 0} path(s), rm, delete branch)`
    }
    return "reclaim (rm, delete branch)"
  }
  if (entry.class === "salvage") return salvageDirty ? "salvage (archive)" : "salvage (skip: needs --salvage-dirty)"
  return `hold (${heldLabel(entry.heldBecause ?? heldBecause(entry), entry.holdDetail)})`
}

const HELD_LABELS: Record<GcHeldBecause, string> = {
  "live-session-cwd": "live session",
  "live-session": "live session",
  "canary-branch": "canary branch",
  locked: "locked on purpose",
  "recent-activity": "recent activity",
  "classify-failed": "classify failed",
  "uncommitted-changes": "uncommitted changes",
  "ignored-files": "ignored files that are not build output",
  "open-pr": "open PR",
  "commits-beyond-merged-pr": "commits beyond its merged PR",
  "pr-closed-unmerged": "PR closed without merging",
  "unmerged-commits": "unmerged commits",
  "detached-head": "detached HEAD",
  unknown: "merge state unknown",
}

function heldLabel(because: GcHeldBecause, detail?: string): string {
  return HELD_LABELS[because] + (detail ? `: ${detail}` : "")
}

function formatGcPlanRow(entry: GcPlanEntry, salvageDirty: boolean): string {
  const branch = entry.branch ?? "(detached)"
  return [
    branch.padEnd(28),
    entry.class.padEnd(9),
    gcPlanAction(entry, salvageDirty).padEnd(30),
    (entry.tree ? formatTree(entry.tree) : entry.holdReason === "classify-failed" ? "(unknown)" : "(orphan)").padEnd(16),
    (entry.integration ? formatIntegration(entry.integration) : entry.holdReason === "classify-failed" ? "(unknown)" : "(orphan)").padEnd(26),
    entry.path,
  ].join("  ")
}

function formatGcOutcomeRow(outcome: GcApplyOutcome): string {
  const branch = outcome.branch ?? "(detached)"
  let detail: string
  switch (outcome.result) {
    case "reclaimed":
      detail =
        outcome.reclaimReason === "dep-bump"
          ? "reclaimed (dep-bump exemption)"
          : outcome.reclaimReason === "orphan"
            ? "reclaimed (orphan: git metadata was already gone)"
            : outcome.reclaimReason
              ? `reclaimed (${outcome.reclaimReason})`
              : "reclaimed"
      break
    case "salvaged":
      detail = `salvaged (${outcome.salvageDir})`
      break
    case "held":
      detail = `held (${heldLabel(outcome.heldBecause, outcome.holdDetail)})`
      break
    case "skipped-dirty":
      detail = "skipped (needs --salvage-dirty)"
      break
    case "aborted-reclassified":
      detail =
        `aborted: reclassified ${outcome.from} → ${outcome.to}` +
        `${outcome.heldBecause ? ` (${heldLabel(outcome.heldBecause, outcome.holdDetail)})` : ""} since the plan was made`
      break
    case "aborted-vanished":
      detail = "aborted: worktree no longer exists"
      break
    case "skipped-stale":
      detail = `skipped: stale plan (${outcome.reason})`
      break
    case "removed-keep-branch":
      detail = "removed (reviewed), branch kept"
      break
    case "failed":
      detail = `failed: ${outcome.message}`
      break
  }
  if ("localFilesBackedUp" in outcome && outcome.localFilesBackedUp) {
    detail += `, ${outcome.localFilesBackedUp.length} local file(s) backed up`
  }
  return `${branch.padEnd(28)}  ${detail}  ${outcome.path}`
}

function printGcOutcomes(outcomes: readonly GcApplyOutcome[], json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(outcomes, null, 2) + "\n")
    return
  }
  if (outcomes.length === 0) {
    process.stdout.write("No worktrees.\n")
    return
  }
  for (const outcome of outcomes) process.stdout.write(formatGcOutcomeRow(outcome) + "\n")
  const reclaimed = outcomes.filter((o) => o.result === "reclaimed").length
  const salvaged = outcomes.filter((o) => o.result === "salvaged").length
  const failed = outcomes.filter((o) => o.result === "failed").length
  const stale = outcomes.filter((o) => o.result === "skipped-stale").length
  const reviewed = outcomes.filter((o) => o.result === "removed-keep-branch").length
  process.stdout.write(
    `\n${reclaimed} reclaimed, ${salvaged} salvaged, ${failed} failed` +
      (reviewed > 0 ? `, ${reviewed} removed as reviewed (branch kept)` : "") +
      (stale > 0 ? `, ${stale} skipped (stale plan)` : "") +
      ".\n",
  )
}
