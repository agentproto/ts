/**
 * Resolve what `worktree gc` and `branch gc` can only hold: work left behind
 * by a session that stopped. Two actions, each re-checked from scratch right
 * before it writes anything:
 *
 *   - `park`    commits an idle worktree's uncommitted changes on its own
 *               branch (a detached one gets a `leftover/…` branch first), so
 *               the next run can review them like any other branch. Local only.
 *   - `publish` pushes a tip a reviewer called `salvage`, opens a draft PR for
 *               it, then removes its worktree. The branch is always kept.
 *
 * Nothing here deletes work. Whatever cannot be settled safely comes back as
 * `needs-human` with the reason; a transient obstacle (a live session, a tip
 * that moved) as `skipped`, for a later run.
 */
import { lstat, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import type { BranchVerdictStore } from "./branch-gc.js"
import { isCanaryBranch } from "./canary.js"
import { execArgv, type ExecResult } from "./exec.js"
import {
  freshGcStatus,
  isProtectedPath,
  removeWorktreeKeepBranch,
  resolveGcNoise,
  worktreeContentActivityMs,
  type ApplyGcOptions,
} from "./gc.js"
import { execGh } from "./gh-exec.js"
import { leftoverIdleRule } from "./leftover-idle.js"
import { readSessionsRegistry } from "./provenance.js"
import { describeSecretFinding, secretDiffFinding, secretPathFinding, secretTextFinding } from "./secret-scan.js"

export const NEW_PR_LIMIT_REASON = "waiting: this run reached its limit of new PRs"
export const LEFTOVER_BRANCH_PREFIX = "leftover/"
const MAX_FILES = 2_000
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_BYTES = 50 * 1024 * 1024
const PUSH_TIMEOUT_MS = 5 * 60_000
const REMOTE = "origin"

export type LeftoverRequest =
  | { action: "park"; path: string; sha: string }
  | { action: "publish"; branch: string; sha: string; path?: string; title: string; body?: string }

export interface LeftoverOutcome {
  action: LeftoverRequest["action"]
  branch: string | null
  path?: string
  /** `would-…`: a dry run that passed every check up to the first write. */
  result: "parked" | "published" | "would-park" | "would-publish" | "needs-human" | "skipped"
  /** The tip after the action. */
  sha?: string
  prUrl?: string
  /** True when this call opened the PR (false: one was already open). */
  prOpened?: boolean
  worktreeRemoved?: boolean
  reason?: string
}

export interface ResolveLeftoversOptions extends ApplyGcOptions {
  verdicts: BranchVerdictStore
  /**
   * Most PRs this call may open. Counted here, on PRs really opened, so a
   * request that is refused never uses up another one's place. The rest come
   * back `skipped` with {@link NEW_PR_LIMIT_REASON}. Default: no limit.
   */
  maxNewPrs?: number
  /** Run every check, write nothing: no commit, no branch, no push, no PR, no removal. */
  dryRun?: boolean
}

/** Carries the outcome of a refused step up to its request. */
class Refusal extends Error {
  constructor(
    readonly result: "needs-human" | "skipped",
    reason: string,
  ) {
    super(reason)
  }
}
const human = (reason: string): Refusal => new Refusal("needs-human", reason)
const later = (reason: string): Refusal => new Refusal("skipped", reason)

const firstLine = (r: ExecResult): string =>
  (r.stderr || r.stdout).split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? `exit ${r.exitCode}`

function gitIn(repoRoot: string, path: string, args: readonly string[], env?: Record<string, string>): Promise<ExecResult> {
  return execArgv("git", ["-C", path, ...args], repoRoot, env ? { env } : {})
}

async function gitOut(repoRoot: string, path: string, args: readonly string[]): Promise<string> {
  const r = await gitIn(repoRoot, path, args)
  if (r.exitCode !== 0) throw human(`git ${args[0]} failed: ${firstLine(r)}`)
  return r.stdout
}

const nulList = (s: string): string[] => s.split("\0").filter(Boolean)

/** The worktree as it is now, or a refusal: same tip, idle, not used by a session. */
async function idleWorktree(path: string, sha: string, options: ResolveLeftoversOptions) {
  if (isProtectedPath(path, options.protectedPaths)) throw later("in use: a live session or an installed app points inside it")
  // Content age first: it reads commits and files, never the index a status read could touch.
  const activeAt = await worktreeContentActivityMs(options.repoRoot, path)
  const registry = await readSessionsRegistry(options.sessionsPath)
  const read = await freshGcStatus(path, options, registry)
  if (!read) throw later("the worktree is gone")
  const { worktree, status } = read
  if (worktree.locked !== undefined) throw later("locked on purpose (git worktree lock)")
  if (worktree.head !== sha) throw later(`the tip moved to ${worktree.head.slice(0, 9)} since the plan`)
  if (status.liveness.state !== "idle") throw later(`not idle (${status.liveness.state})`)
  if (activeAt === null) throw human("its files could not all be read, so its age is unknown")
  // A window set in the gc rules is the owner's choice: it wins, on file age alone.
  const rule = options.minIdleHours
    ? { hours: options.minIdleHours, endedAt: null, why: "set by the gc rules" }
    : leftoverIdleRule(status.provenance.sessions, registry ?? [])
  const quietSince = Math.max(activeAt, rule.endedAt ?? 0)
  if ((options.nowMs ?? Date.now()) - quietSince < rule.hours * 3_600_000) {
    throw later(`changed too recently (waits ${rule.hours} h: ${rule.why})`)
  }
  return { worktree, status, activeAt }
}

const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"]

async function refuseOperationInProgress(repoRoot: string, path: string): Promise<void> {
  for (const name of IN_PROGRESS) {
    const p = (await gitOut(repoRoot, path, ["rev-parse", "--path-format=absolute", "--git-path", name])).trim()
    if (await lstat(p).then(() => true, () => false)) throw human(`a git operation is unfinished (${name})`)
  }
}

/** What a plain `git status` would list, noise aside (gitignored files are not in it). */
async function uncommitted(path: string, options: ResolveLeftoversOptions) {
  const list = async (...args: string[]) => nulList(await gitOut(options.repoRoot, path, args))
  const untracked = await list("ls-files", "-z", "--others", "--exclude-standard")
  const tracked = await list("diff", "--name-only", "-z", "HEAD")
  const staged = await list("diff", "--cached", "--name-only", "-z", "HEAD")
  // The same rule as gc's own tree read: a lockfile is noise only while no manifest changed.
  const { noisePaths, conditionalNoisePaths } = resolveGcNoise(options.noisePaths)
  const manifest = [...untracked, ...tracked, ...staged].some((f) => basename(f) === "package.json")
  const noise = new Set([...noisePaths, ...(manifest ? [] : conditionalNoisePaths)])
  const keep = (files: string[]) => files.filter((f) => !noise.has(f))
  return { untracked: keep(untracked), tracked: keep(tracked), staged: keep(staged), noise }
}

/** Uncommitted paths worth keeping; refuses anything a plain commit would lose or leak. */
async function vetUncommitted(path: string, options: ResolveLeftoversOptions): Promise<{ files: string[]; noise: ReadonlySet<string> }> {
  const { repoRoot } = options
  const { tracked, untracked, staged, noise } = await uncommitted(path, options)
  const nested = untracked.find((f) => f.endsWith("/"))
  if (nested) throw human(`it holds another git repository (${nested})`)
  if (/^:(\d+ )?160000 /m.test(await gitOut(repoRoot, path, ["diff", "--raw", "HEAD"]))) throw human("a submodule changed")
  const all = [...tracked, ...untracked]
  const trackedSet = new Set(tracked)
  // `add -A` takes the files as they are on disk: content that is only in the index would go.
  const indexOnly = staged.find((f) => !all.includes(f))
  if (indexOnly) throw human(`staged content that is no longer in the file: ${indexOnly}`)
  if (all.length > MAX_FILES) throw human(`${all.length} uncommitted files`)
  for (const f of all) {
    const named = secretPathFinding(f)
    if (named) throw human(describeSecretFinding(named))
  }
  let total = 0
  for (const f of all) {
    const st = await lstat(join(path, f)).catch(() => null)
    if (st?.isFile() && st.size > MAX_FILE_BYTES) throw human(`${f} is ${Math.round(st.size / 1024 / 1024)} MB`)
    if (st?.isFile() && (total += st.size) > MAX_TOTAL_BYTES) throw human("more than 50 MB of uncommitted files")
    if (!st?.isFile() || trackedSet.has(f)) continue
    const hit = secretTextFinding(await readFile(join(path, f), "latin1"), f)
    if (hit) throw human(describeSecretFinding(hit))
  }
  const hit = secretDiffFinding(await gitOut(repoRoot, path, ["diff", "--no-ext-diff", "--no-textconv", "--text", "HEAD"]))
  if (hit) throw human(describeSecretFinding(hit))
  return { files: all, noise }
}

const defaultBranchOf = (options: ResolveLeftoversOptions): string =>
  (options.defaultBranchRef ?? `${REMOTE}/main`).replace(/^(refs\/remotes\/)?origin\//, "")

async function park(req: Extract<LeftoverRequest, { action: "park" }>, options: ResolveLeftoversOptions): Promise<LeftoverOutcome> {
  const { repoRoot } = options
  const { worktree, status, activeAt } = await idleWorktree(req.path, req.sha, options)
  if (isCanaryBranch(worktree.branch)) throw human("canary/* branches are read-only CI evidence, never touched by maintenance")
  if (status.integration.state === "open") throw human(`PR #${status.integration.pr} is open and the worktree has uncommitted changes`)
  if (status.integration.state === "unknown") throw later("the forge could not be read")
  await refuseOperationInProgress(repoRoot, req.path)
  const ignored = status.tree.state === "dirty" ? (status.tree.preciousIgnored ?? []) : []
  const { files, noise } = await vetUncommitted(req.path, options)
  // Gitignored data does not stop a commit, but nothing else can settle it.
  if (files.length === 0 && ignored.length > 0) throw human(`gitignored data only here: ${ignored.slice(0, 5).join(", ")}`)
  if (worktree.branch && files.length === 0) throw later("nothing left to commit")

  // Nobody's leftovers belong on the default branch.
  const own = worktree.branch !== defaultBranchOf(options) ? worktree.branch : null
  const branch = own ?? `${LEFTOVER_BRANCH_PREFIX}${basename(req.path).replace(/[^A-Za-z0-9._-]+/g, "-")}-${req.sha.slice(0, 7)}`
  if (options.dryRun) return { action: "park", path: req.path, branch, result: "would-park", sha: req.sha }

  if (!own) await gitOut(repoRoot, req.path, ["switch", "-q", "-c", branch])
  if (files.length > 0) {
    await gitOut(repoRoot, req.path, ["add", "-A"])
    if (noise.size > 0) await gitIn(repoRoot, req.path, ["reset", "-q", "--", ...noise])
    // Dated at the last real change: parking must not make an old worktree
    // look freshly used, or every guard would wait out the idle window again.
    const date = new Date(activeAt).toISOString()
    // --no-verify: a local snapshot of someone's unfinished work must not be
    // rewritten or refused by lint hooks. The secret scan above ran, and the
    // repo's own pre-push hooks still run before any of it leaves the machine.
    const commit = await gitIn(
      repoRoot,
      req.path,
      ["commit", "-q", "--no-verify", "--no-gpg-sign", "-m", "wip: changes left uncommitted in an idle worktree"],
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    )
    if (commit.exitCode !== 0) {
      await gitIn(repoRoot, req.path, ["reset", "-q"])
      if (!own) {
        // Back to where it was: same commit, so the files do not move.
        const back = await gitIn(repoRoot, req.path, ["switch", "-q", ...(worktree.branch ? [worktree.branch] : ["--detach"])])
        if (back.exitCode !== 0) throw human(`git commit failed: ${firstLine(commit)}; the worktree is left on ${branch}`)
        await gitIn(repoRoot, repoRoot, ["branch", "-q", "-d", "--force", branch])
      }
      throw human(`git commit failed: ${firstLine(commit)}`)
    }
  }
  const sha = (await gitOut(repoRoot, req.path, ["rev-parse", "HEAD"])).trim()
  return { action: "park", path: req.path, branch, result: "parked", sha }
}

async function remoteTip(repoRoot: string, branch: string): Promise<string | null> {
  const r = await gitIn(repoRoot, repoRoot, ["ls-remote", REMOTE, `refs/heads/${branch}`])
  if (r.exitCode !== 0) throw later(`the remote could not be read: ${firstLine(r)}`)
  return r.stdout.split(/\s+/)[0] || null
}

async function isAncestor(repoRoot: string, a: string, b: string): Promise<boolean> {
  return (await gitIn(repoRoot, repoRoot, ["merge-base", "--is-ancestor", a, b])).exitCode === 0
}

/** Refuse to push when the repo is not known to be private or the outgoing commits may carry a secret. */
async function vetOutgoing(repoRoot: string, sha: string): Promise<void> {
  const seen = await execGh(["repo", "view", "--json", "visibility", "--jq", ".visibility"], repoRoot)
  if (seen.exitCode !== 0) throw later(`the repository's visibility could not be read: ${firstLine(seen)}`)
  const visibility = seen.stdout.trim().toUpperCase()
  if (visibility !== "PRIVATE" && visibility !== "INTERNAL") throw human("never pushed, and the repository is public")
  const range = [sha, "--not", `--remotes=${REMOTE}`]
  const files = nulList(await gitOut(repoRoot, repoRoot, ["log", "-m", "--name-only", "-z", "--format=", ...range]))
  for (const f of files) {
    const named = secretPathFinding(f.trim())
    if (named) throw human(describeSecretFinding(named))
  }
  // Every outgoing commit, not the net diff: a secret added then removed is pushed all the same.
  const hit = secretDiffFinding(await gitOut(repoRoot, repoRoot, ["log", "-p", "--cc", "--no-ext-diff", "--no-textconv", "--text", "--format=", ...range]))
  if (hit) throw human(describeSecretFinding(hit))
}

/** The branch's open PR, or null. A PR closed without merging is somebody's "no": never reopened behind their back. */
async function openPrUrl(repoRoot: string, branch: string): Promise<string | null> {
  const r = await execGh(["pr", "list", "--head", branch, "--state", "all", "--json", "url,state"], repoRoot)
  if (r.exitCode !== 0) throw later(`the branch's PRs could not be read: ${firstLine(r)}`)
  const prs = JSON.parse(r.stdout || "[]") as { url: string; state: string }[]
  const open = prs.find((p) => p.state === "OPEN")
  if (open) return open.url
  const closed = prs.find((p) => p.state === "CLOSED")
  if (closed) throw human(`its PR was closed without merging: ${closed.url}`)
  return null
}

async function publish(
  req: Extract<LeftoverRequest, { action: "publish" }>,
  options: ResolveLeftoversOptions,
  budget: { newPrs: number },
): Promise<LeftoverOutcome> {
  const { repoRoot } = options
  const base = defaultBranchOf(options)
  if (req.branch === base) throw human("it is the default branch")
  if (isCanaryBranch(req.branch)) throw human("canary/* branches are read-only CI evidence, never touched by maintenance")
  const verdict = await options.verdicts.get(options.repoName, req.sha)
  if (verdict?.triage.verdict !== "salvage") throw later(`no salvage verdict for tip ${req.sha.slice(0, 9)}`)
  if (req.path !== undefined) {
    const { worktree } = await idleWorktree(req.path, req.sha, options)
    if (worktree.branch !== req.branch) throw later("the worktree changed branch since the plan")
    // Gitignored data does not make the tip less final: the PR opens, and the
    // removal below refuses and says why.
    const left = await uncommitted(req.path, options)
    if (left.tracked.length + left.untracked.length + left.staged.length > 0) throw later("the worktree has uncommitted changes")
  }

  let prUrl = await openPrUrl(repoRoot, req.branch)
  const prOpened = prUrl === null
  if (prOpened && budget.newPrs <= 0) throw later(NEW_PR_LIMIT_REASON)

  const onRemote = await remoteTip(repoRoot, req.branch)
  if (onRemote !== req.sha) {
    const local = await gitIn(repoRoot, repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${req.branch}`])
    if (local.stdout.trim() !== req.sha) throw later("the branch moved since the plan")
    if (onRemote && !(await isAncestor(repoRoot, onRemote, req.sha))) throw human("the remote branch has other commits")
    await vetOutgoing(repoRoot, req.sha)
  }
  if (options.dryRun) {
    if (prOpened) budget.newPrs--
    return { action: "publish", branch: req.branch, ...(req.path !== undefined ? { path: req.path } : {}), result: "would-publish", sha: req.sha, prOpened }
  }
  if (onRemote !== req.sha) {
    const push = await execArgv("git", ["-C", repoRoot, "push", REMOTE, `${req.sha}:refs/heads/${req.branch}`], repoRoot, { timeoutMs: PUSH_TIMEOUT_MS })
    if (push.exitCode !== 0) throw human(`push refused: ${firstLine(push)}`)
  }
  if (prUrl === null) {
    const created = await execGh(
      ["pr", "create", "--draft", "--base", base, "--head", req.branch, "--title", req.title, "--body", req.body ?? ""],
      repoRoot,
    )
    if (created.exitCode !== 0) throw human(`the draft PR was refused: ${firstLine(created)}`)
    prUrl = created.stdout.trim().split("\n").pop() ?? ""
    budget.newPrs--
  }
  const done: LeftoverOutcome = { action: "publish", branch: req.branch, result: "published", sha: req.sha, prUrl, prOpened }
  if (req.path === undefined) return done
  // The worktree only goes once the remote itself says it holds this exact tip.
  if ((await remoteTip(repoRoot, req.branch)) !== req.sha) {
    return { ...done, path: req.path, worktreeRemoved: false, reason: "the remote does not show this tip yet" }
  }
  const removed = await removeWorktreeKeepBranch({ path: req.path, branch: req.branch, head: req.sha }, options)
  return {
    ...done,
    path: req.path,
    worktreeRemoved: removed.result === "removed-keep-branch",
    ...("reason" in removed ? { reason: removed.reason } : "message" in removed ? { reason: removed.message } : {}),
  }
}

/** Run each request in turn; one that is refused or fails never stops the others. */
export async function resolveLeftovers(requests: readonly LeftoverRequest[], options: ResolveLeftoversOptions): Promise<LeftoverOutcome[]> {
  const out: LeftoverOutcome[] = []
  const budget = { newPrs: options.maxNewPrs ?? Number.POSITIVE_INFINITY }
  for (const req of requests) {
    try {
      out.push(req.action === "park" ? await park(req, options) : await publish(req, options, budget))
    } catch (err) {
      out.push({
        action: req.action,
        branch: req.action === "publish" ? req.branch : null,
        ...(req.path !== undefined ? { path: req.path } : {}),
        result: err instanceof Refusal ? err.result : "needs-human",
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return out
}
