/**
 * The status engine (PLAN.md §1–§1.5): a worktree's status is derived at
 * read time from three orthogonal axes — `tree`, `integration`, `liveness`
 * — plus a `provenance` field that never affects classification. Nothing
 * here is a registry: every value is recomputed from git, the forge, and
 * the sessions snapshot on every call (PLAN.md §1.4's no-registry
 * principle). The one piece of durable state, the verdict memo
 * (`~/.agentproto/worktree-verdicts.json`), is a memo of *immutable* facts
 * only (a merged PR stays merged) — deleting it changes nothing but speed
 * and offline honesty, the acid test a real registry fails.
 *
 * The reconciliation rule (`reconcileIntegration`, PLAN.md §1.3) is the
 * heart of this module: it is why ad-hoc shell answers to "how many
 * worktrees are stale?" went 5 → 22 → 21+8 in one session, and why this is
 * code with tests instead. Every step is a pure function of `(T,
 * origin/main, the forge's merged-PR records)` — content-addressed inputs,
 * so two runs at the same repo state produce byte-identical answers.
 */

import { lstat, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { z } from "zod"
import { currentExecDeadline, execArgv, execGit } from "./exec.js"
import { isShallowSourceCheckout } from "./shallow-source.js"
import type { ForgeClient, ForgePullRequestRef } from "./forge.js"
import {
  computeProvenance,
  readSessionsRegistry,
  sessionInWorktree,
  type ComputeProvenanceOptions,
  type ProvenanceInfo,
  type SessionRef,
} from "./provenance.js"
import { isArtifactEntry, listPreciousIgnoredEntries } from "./ignored-artifacts.js"
import { mapWithConcurrency } from "./concurrency.js"

// ── tree axis ─────────────────────────────────────────────────────────

export type TreeState =
  | {
      state: "clean"
      /**
       * Set only when the tree is clean BECAUSE every dirty path was on the
       * caller's noise allowlist (`ComputeTreeStateOptions.noisePaths`) — the
       * paths a removal must restore/delete first, since git's own
       * non-`--force` `worktree remove` still sees them as dirt.
       */
      noise?: string[]
    }
  | {
      state: "dirty"
      modified: number
      staged: number
      untracked: number
      /**
       * Newest mtime (epoch ms) among the worktree's own dirty paths
       * (unstaged, staged, and untracked), or `null` if it couldn't be
       * determined. Feeds `classify`'s `RECENT_WRITE_HOLD_WINDOW_MS` guard —
       * a liveness-independent "someone touched this a moment ago" signal.
       */
      newestMtimeMs: number | null
      /**
       * Set to `.plans/` when every non-noise dirty path starts with it —
       * i.e. the ENTIRE tree's dirt lives under `.plans/`. `undefined`
       * otherwise (mixed dirt, or dirt outside `.plans/` entirely). Feeds
       * gc's plans-only salvage rule (`classifyForGc`, gc.ts): `.plans/`
       * holds the user's plan files, never to be discarded, but also never a
       * reason to hold a no-commit worktree forever.
       */
      onlyUnder?: string
      /**
       * Gitignored entries that are NOT reconstructible artifacts — collapsed
       * units as `git ls-files --others --ignored --directory` reported them
       * (trailing slash for directories), e.g. `data/`. Present only when the
       * caller passed `ignoredArtifacts` (gc does; plain status reads don't)
       * and such entries exist. They count as untracked dirt: a tree that
       * reads clean to git can still hold ignored bytes a removal must not
       * lose (`computeTreeState`'s doc), and their presence moves the tree to
       * `dirty` — gc then salvages (or holds) instead of reclaiming.
       */
      preciousIgnored?: string[]
    }

export interface ComputeTreeStateOptions {
  /**
   * Worktree-relative paths whose dirt is known noise (e.g. a tool's lockfile
   * churn that shows up in every agent worktree). A tree whose ONLY dirt is
   * on this list reads `clean` (with `noise` set). Default none — callers
   * opt in; see `DEFAULT_GC_NOISE_PATHS` in `gc.ts` for gc's default.
   */
  noisePaths?: readonly string[]
  /**
   * Noise that only counts as noise when the dirt is an install rewrite: no
   * `package.json` (any directory) is dirty or untracked in the worktree. A
   * lockfile that changed ALONGSIDE a `package.json` carries a real dependency
   * edit and stays ordinary dirt (and so does the `package.json`). Same
   * worktree-relative path matching as `noisePaths`.
   */
  conditionalNoisePaths?: readonly string[]
  /**
   * Basenames (and `*.ext` globs) of gitignored entries that are
   * reconstructible build artifacts (`node_modules`, `dist`, caches — see
   * `DEFAULT_GC_IGNORED_ARTIFACTS` in `ignored-artifacts.ts`). When defined,
   * the tree read ALSO enumerates the worktree's ignored entries: every one
   * whose basename matches no pattern counts as untracked dirt
   * (`preciousIgnored`), so gc cannot mistake "clean to git" for "nothing to
   * lose". `[]` counts every ignored entry as dirt. Omitted ⇒ ignored files
   * stay invisible, exactly like `git status` (today's behavior for every
   * non-gc caller).
   */
  ignoredArtifacts?: readonly string[]
  /** Cap on the precious-ignored mtime walk. Default {@link DEFAULT_IGNORED_WALK_MAX_ENTRIES}. */
  ignoredWalkMaxEntries?: number
}

/** The (current) path of one `status --porcelain=v2` record, `null` for a header/unknown line. */
function porcelainV2Path(line: string): string | null {
  const parts = line.split(" ")
  if (line.startsWith("? ") || line.startsWith("! ")) return line.slice(2)
  if (line.startsWith("1 ")) return parts.slice(8).join(" ")
  if (line.startsWith("2 ")) return (parts.slice(9).join(" ").split("\t")[0] ?? "")
  if (line.startsWith("u ")) return parts.slice(10).join(" ")
  return null
}

/**
 * `git status --porcelain=v2` in the worktree itself, via `-C worktreePath`
 * (tree state is per-worktree, not `repoRoot`'s). The spawn's own `cwd`,
 * though, is `repoRoot` — the main checkout, which git itself refuses to
 * remove (`gc.ts`'s docblock) — NOT `worktreePath`: a linked worktree can be
 * removed by a concurrent `gc` reap while this call (or a racing caller
 * reading the same worktree, e.g. a status poll) is in flight, and a spawn
 * whose `cwd` no longer exists on disk fails `ENOENT` on the COMMAND itself
 * (a Node/libuv quirk, not "directory not found") — exactly the failure mode
 * `exec.ts`'s `execGit` already anchors against. Gitignored files never
 * appear here (no `--ignored` flag passed), matching git's own non-`--force`
 * `worktree remove` tolerance for them (PLAN.md §0.5) — the two notions of
 * "clean" agree by construction. That agreement is exactly what
 * `ignoredArtifacts` exists to break for gc: a removal DOES delete ignored
 * bytes with the worktree, so when that option is passed the ignored
 * entries are enumerated separately (ignored-artifacts.ts) and the ones no
 * artifact pattern explains count as untracked dirt (`preciousIgnored`).
 */
export async function computeTreeState(
  repoRoot: string,
  worktreePath: string,
  options: ComputeTreeStateOptions = {},
): Promise<TreeState> {
  // `--no-optional-locks`: a plain `status` opportunistically rewrites the
  // index to refresh its stat cache — in a live worktree that is both a lock
  // contender for the session working there and a false "recent activity"
  // signal for anything reading the index mtime. A read must not write.
  const unconditionalNoise = new Set(options.noisePaths ?? [])
  const conditionalNoise = new Set(options.conditionalNoisePaths ?? [])
  const noiseSet = new Set([...unconditionalNoise, ...conditionalNoise])
  // With an allowlist, untracked files must be listed one by one: by default
  // git collapses a wholly-untracked directory to `? dir/`, which no noise
  // path could ever match.
  const statusArgs = ["--no-optional-locks", "-C", worktreePath, "status", "--porcelain=v2"]
  if (noiseSet.size > 0) statusArgs.push("--untracked-files=all")
  const res = await execArgv("git", statusArgs, repoRoot)
  if (res.exitCode !== 0) {
    throw new Error(
      `git status --porcelain=v2 failed in ${worktreePath} (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
    )
  }
  const lines = res.stdout.split("\n").filter((line) => line.length > 0)
  // Install-rewrite test for the conditional list: any dirty package.json
  // (modified, staged, or a new untracked one) makes a lockfile edit real.
  const packageJsonDirty = lines.some((line) => {
    const path = porcelainV2Path(line)
    return path !== null && basename(path) === "package.json"
  })
  const noise: string[] = []
  const dirtyPaths: string[] = []
  let modified = 0
  let staged = 0
  let untracked = 0
  for (const line of lines) {
    const path = porcelainV2Path(line)
    if (
      path !== null &&
      (unconditionalNoise.has(path) || (conditionalNoise.has(path) && !packageJsonDirty))
    ) {
      noise.push(path)
      continue
    }
    if (path !== null) dirtyPaths.push(path)
    if (line.startsWith("? ")) {
      untracked++
      continue
    }
    if (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) {
      const xy = line.split(" ", 2)[1] ?? ".."
      if (xy[0] !== ".") staged++
      if (xy[1] !== ".") modified++
    }
  }
  // Gitignored-but-precious entries: invisible to the porcelain read above,
  // and deleted with the worktree by any removal — so when the caller named
  // the reconstructible artifacts, everything else ignored counts as dirt.
  let preciousIgnored: string[] | undefined
  if (options.ignoredArtifacts !== undefined) {
    const precious = await listPreciousIgnoredEntries(repoRoot, worktreePath, options.ignoredArtifacts)
    if (precious.length > 0) {
      preciousIgnored = precious
      for (const entry of precious) {
        dirtyPaths.push(entry)
        untracked++
      }
    }
  }
  if (modified === 0 && staged === 0 && untracked === 0) return noise.length > 0 ? { state: "clean", noise } : { state: "clean" }
  const onlyUnder = dirtyPaths.length > 0 && dirtyPaths.every((p) => p.startsWith(".plans/")) ? ".plans/" : undefined
  // Recency must see the ignored bytes too: a worktree whose only recent
  // write is a precious ignored file would otherwise read `newestMtimeMs:
  // null` and slip past the recent-activity guards.
  const [dirtyNewest, ignoredNewest] = await Promise.all([
    newestDirtyMtimeMs(repoRoot, worktreePath),
    preciousIgnored
      ? newestIgnoredMtimeMs(worktreePath, preciousIgnored, options.ignoredArtifacts ?? [], options.ignoredWalkMaxEntries)
      : Promise.resolve(null),
  ])
  const newestMtimeMs =
    dirtyNewest === null ? ignoredNewest : ignoredNewest === null ? dirtyNewest : Math.max(dirtyNewest, ignoredNewest)
  return {
    state: "dirty",
    modified,
    staged,
    untracked,
    newestMtimeMs,
    ...(onlyUnder ? { onlyUnder } : {}),
    ...(preciousIgnored ? { preciousIgnored } : {}),
  }
}

/**
 * Newest on-disk mtime among unstaged, staged, and untracked paths, read via
 * three plain plumbing commands (`-z`-delimited, so odd filenames can't
 * confuse the split) rather than by parsing `status --porcelain=v2`'s mixed
 * ordinary/rename record shapes. A path that stats out from under us
 * (removed/renamed between the status read and this call) is skipped, not
 * fatal — this is a best-effort recency signal, not a source of truth. Spawn
 * `cwd` is `repoRoot`, not `worktreePath` — see `computeTreeState`'s doc.
 */
async function newestDirtyMtimeMs(repoRoot: string, worktreePath: string): Promise<number | null> {
  const [unstaged, staged, untracked] = await Promise.all([
    execArgv("git", ["--no-optional-locks", "-C", worktreePath, "diff", "--name-only", "-z"], repoRoot),
    execArgv("git", ["--no-optional-locks", "-C", worktreePath, "diff", "--cached", "--name-only", "-z"], repoRoot),
    execArgv("git", ["--no-optional-locks", "-C", worktreePath, "ls-files", "--others", "--exclude-standard", "-z"], repoRoot),
  ])
  const paths = new Set<string>()
  for (const res of [unstaged, staged, untracked]) {
    if (res.exitCode !== 0) continue
    for (const p of res.stdout.split("\0")) if (p) paths.add(p)
  }
  let newest: number | null = null
  for (const p of paths) {
    try {
      const st = await stat(resolve(worktreePath, p))
      if (newest === null || st.mtimeMs > newest) newest = st.mtimeMs
    } catch {
      // deleted/renamed since the status read — not a live write, skip.
    }
  }
  return newest
}

/**
 * Entries one worktree's precious-ignored mtime walk may visit before it gives
 * up (see `newestIgnoredMtimeMs`). Past it the walk throws rather than
 * guessing: a truncated walk could miss the very write the recency guard
 * exists to see.
 */
export const DEFAULT_IGNORED_WALK_MAX_ENTRIES = 50_000

/**
 * Newest on-disk mtime among a worktree's precious-ignored entries
 * (`TreeState.preciousIgnored`): a collapsed directory entry is walked
 * recursively (a directory's own mtime only moves on direct-child churn, so
 * it alone would miss a file REWRITTEN one level down). Best-effort: an
 * unreadable path is skipped, not fatal. Feeds the same recent-write
 * recency signal as `newestDirtyMtimeMs`, for the ignored bytes git never
 * lists.
 *
 * Bounded three ways, because a precious entry can be a whole nested
 * checkout or a package-manager store (tens of thousands of files, pnpm
 * symlinks pointing back up the tree):
 *   - `lstat`, never `stat`: a symlink counts by its own mtime and is never
 *     followed, so a link cycle cannot turn the walk infinite;
 *   - children matching `artifacts` (`node_modules`, `dist`, ...) are not
 *     descended: they are reconstructible, their churn is not work;
 *   - at most `maxEntries` visits, then it throws, and it stops as soon as the
 *     ambient `withExecDeadline` signal aborts.
 */
async function newestIgnoredMtimeMs(
  worktreePath: string,
  entries: readonly string[],
  artifacts: readonly string[],
  maxEntries: number = DEFAULT_IGNORED_WALK_MAX_ENTRIES,
): Promise<number | null> {
  const deadline = currentExecDeadline()
  let newest: number | null = null
  let visited = 0
  const walk = async (abs: string, rel: string): Promise<void> => {
    if (deadline?.aborted) throw deadline.reason instanceof Error ? deadline.reason : new Error("aborted")
    if (++visited > maxEntries) {
      throw new Error(`ignored-entry mtime walk passed ${maxEntries} entries in ${worktreePath}`)
    }
    let st
    try {
      st = await lstat(abs)
    } catch {
      return
    }
    if (newest === null || st.mtimeMs > newest) newest = st.mtimeMs
    if (!st.isDirectory()) return
    let children
    try {
      children = await readdir(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const child of children) {
      // Never walk into a `.git` (a nested checkout's object store is hardlinked
      // with its parent's packs: its mtimes are not this worktree's activity).
      if (child.name === ".git") continue
      const childRel = rel ? `${rel}/${child.name}` : child.name
      if (isArtifactEntry(child.isDirectory() ? `${childRel}/` : childRel, artifacts)) continue
      await walk(join(abs, child.name), childRel)
    }
  }
  for (const entry of entries) {
    const rel = entry.replace(/\/+$/, "")
    await walk(resolve(worktreePath, rel), rel)
  }
  return newest
}

// ── integration axis ─────────────────────────────────────────────────

const integrationBase = { checkedAt: z.string() }

const integrationStateSchema = z.union([
  z.object({ ...integrationBase, state: z.literal("fresh") }),
  z.object({
    ...integrationBase,
    state: z.literal("merged"),
    via: z.literal("squash"),
    pr: z.number(),
    offline: z.boolean(),
  }),
  z.object({
    ...integrationBase,
    state: z.literal("partial"),
    pr: z.number(),
    aheadBy: z.number(),
    offline: z.boolean(),
  }),
  z.object({ ...integrationBase, state: z.literal("open"), pr: z.number(), offline: z.boolean() }),
  /** The branch's PR(s) were closed without merging and none is open or merged: abandoned or superseded, not integrated. */
  z.object({ ...integrationBase, state: z.literal("closed-unmerged"), pr: z.number(), offline: z.boolean() }),
  z.object({ ...integrationBase, state: z.literal("pushed-no-pr") }),
  z.object({ ...integrationBase, state: z.literal("unpushed"), aheadBy: z.number() }),
  z.object({ ...integrationBase, state: z.literal("local-only") }),
  z.object({ ...integrationBase, state: z.literal("gone-unexplained") }),
  z.object({ ...integrationBase, state: z.literal("diverged"), offline: z.boolean() }),
  z.object({ ...integrationBase, state: z.literal("detached") }),
  z.object({ ...integrationBase, state: z.literal("unknown"), reason: z.literal("offline") }),
])

/** PLAN.md §1.2's `integration` axis, in full — every state the rule can produce. */
export type IntegrationState = z.infer<typeof integrationStateSchema>

// ── verdict memo (PLAN.md §1.4) ─────────────────────────────────────────

const verdictMemoRecordSchema = z.object({
  repo: z.string(),
  branch: z.string(),
  tipSha: z.string(),
  verdict: integrationStateSchema,
  checkedAt: z.string(),
})
export type VerdictMemoRecord = z.infer<typeof verdictMemoRecordSchema>

const verdictMemoFileSchema = z.object({ entries: z.array(verdictMemoRecordSchema) })

export const VERDICT_MEMO_PATH = (): string => resolve(process.env.AGENTPROTO_HOME || resolve(homedir(), ".agentproto"), "worktree-verdicts.json")

/**
 * NUL joins the parts because it cannot occur in a repo name, a git ref, or a
 * sha — so the key needs no escaping to stay unambiguous. It is written as the
 * `\u0000` escape and must stay that way: a literal NUL byte in the source
 * makes this whole file read as binary to `grep` and `file`, which silently
 * returns no matches for it rather than erroring.
 */
function memoKey(repo: string, branch: string, tipSha: string): string {
  return `${repo}\u0000${branch}\u0000${tipSha}`
}

/** Only forge-derived verdicts are ever memoised (PLAN.md §1.4/§2) — local-only classifications need no cache. */
export interface VerdictMemoStore {
  get(repo: string, branch: string, tipSha: string): Promise<VerdictMemoRecord | null>
  set(record: VerdictMemoRecord): Promise<void>
}

/**
 * `~/.agentproto/worktree-verdicts.json` — entries keyed by `(repo, branch,
 * tipSha)`. This is NOT a third status authority (PLAN.md §1.4): every
 * entry memoises an immutable fact (a containment check between two fixed
 * SHAs has one eternal answer; a merged PR stays merged). Deleting the file
 * changes nothing but speed and offline honesty.
 */
export class FileVerdictMemoStore implements VerdictMemoStore {
  private cache: Map<string, VerdictMemoRecord> | null = null

  constructor(private readonly path: string = VERDICT_MEMO_PATH()) {}

  private async load(): Promise<Map<string, VerdictMemoRecord>> {
    if (this.cache) return this.cache
    const map = new Map<string, VerdictMemoRecord>()
    this.cache = map
    let raw: string
    try {
      raw = await readFile(this.path, "utf8")
    } catch {
      return map
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return map
    }
    const result = verdictMemoFileSchema.safeParse(parsed)
    if (!result.success) return map
    for (const entry of result.data.entries) map.set(memoKey(entry.repo, entry.branch, entry.tipSha), entry)
    return map
  }

  async get(repo: string, branch: string, tipSha: string): Promise<VerdictMemoRecord | null> {
    const map = await this.load()
    return map.get(memoKey(repo, branch, tipSha)) ?? null
  }

  /** Tail of the write chain: concurrent `set`s (a parallel sweep) must not interleave `writeFile`s into a torn file. */
  private writing: Promise<void> = Promise.resolve()

  async set(record: VerdictMemoRecord): Promise<void> {
    const map = await this.load()
    map.set(memoKey(record.repo, record.branch, record.tipSha), record)
    const write = this.writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true })
      // tmp + rename so a reader (another process) never sees a half-written file.
      const tmp = `${this.path}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify({ entries: [...map.values()] }, null, 2) + "\n", "utf8")
      await rename(tmp, this.path)
    })
    this.writing = write.catch(() => {})
    await write
  }
}

/** In-memory-only store — for tests, or callers that don't want a durable memo. */
export class InMemoryVerdictMemoStore implements VerdictMemoStore {
  private readonly map = new Map<string, VerdictMemoRecord>()
  async get(repo: string, branch: string, tipSha: string): Promise<VerdictMemoRecord | null> {
    return this.map.get(memoKey(repo, branch, tipSha)) ?? null
  }
  async set(record: VerdictMemoRecord): Promise<void> {
    this.map.set(memoKey(record.repo, record.branch, record.tipSha), record)
  }
}

// ── local git read helpers ──────────────────────────────────────────────

/**
 * `git merge-base --is-ancestor A B`: exit 0 = true, exit 1 = false, any
 * other exit is a real git error (e.g. `B` isn't a known local ref).
 * Resilient callers (the rule's own step 1) treat that as "not an
 * ancestor" rather than crash a whole sweep over one worktree.
 */
async function isAncestor(repoRoot: string, ancestor: string, descendant: string): Promise<boolean> {
  const res = await execArgv(
    "git",
    ["-C", repoRoot, "merge-base", "--is-ancestor", ancestor, descendant],
    repoRoot,
  )
  if (res.exitCode === 0) return true
  if (res.exitCode === 1) return false
  throw new Error(
    `git merge-base --is-ancestor ${ancestor} ${descendant} failed (exit ${res.exitCode}): ${res.stderr.trim()}`,
  )
}

async function revListCount(repoRoot: string, range: string): Promise<number> {
  const res = await execGit(repoRoot, ["rev-list", "--count", range])
  return Number.parseInt(res.stdout.trim(), 10)
}

interface UpstreamInfo {
  upstream: string | null
  gone: boolean
  aheadBy: number
}

/** `for-each-ref '%(upstream)' '%(upstream:track)'` for one branch (PLAN.md §1.3 step 4). */
async function readUpstreamTrack(repoRoot: string, branch: string): Promise<UpstreamInfo> {
  const res = await execArgv(
    "git",
    ["-C", repoRoot, "for-each-ref", "--format=%(upstream)%09%(upstream:track)", `refs/heads/${branch}`],
    repoRoot,
  )
  if (res.exitCode !== 0) return { upstream: null, gone: false, aheadBy: 0 }
  const [rawUpstream, rawTrack] = res.stdout.split("\t")
  const upstream = (rawUpstream ?? "").trim()
  if (!upstream) return { upstream: null, gone: false, aheadBy: 0 }
  const track = (rawTrack ?? "").trim()
  const aheadMatch = track.match(/ahead (\d+)/)
  return {
    upstream,
    gone: track.includes("[gone]"),
    aheadBy: aheadMatch ? Number.parseInt(aheadMatch[1] ?? "0", 10) : 0,
  }
}

export interface GitWorktreeRef {
  path: string
  /** `null` for a detached HEAD. */
  branch: string | null
  head: string
  /**
   * Set to git's own reason string (e.g. `"gitdir file points to
   * non-existent location"`) when `git worktree list --porcelain` itself
   * marks this entry prunable — its working directory is gone, so no git
   * command can be run with it as `-C` target. `undefined` for every
   * ordinary, live entry. This is git's own signal, not re-derived via
   * `existsSync` or any other filesystem check of our own.
   */
  prunable?: string
  /**
   * Set when someone ran `git worktree lock` on it: the reason they gave, or
   * `""` when they gave none. git refuses to remove a locked worktree.
   */
  locked?: string
}

/** Pure parser for `git worktree list --porcelain` output — split out so the line format can be unit-tested without a real repo. */
export function parseGitWorktreePorcelain(stdout: string): GitWorktreeRef[] {
  const entries: GitWorktreeRef[] = []
  let current: GitWorktreeRef | null = null
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current)
      current = { path: line.slice("worktree ".length), branch: null, head: "" }
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length)
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "")
    } else if (current && line === "detached") {
      current.branch = null
    } else if (current && line.startsWith("prunable ")) {
      current.prunable = line.slice("prunable ".length)
    } else if (current && (line === "locked" || line.startsWith("locked "))) {
      current.locked = line.slice("locked ".length)
    }
  }
  if (current) entries.push(current)
  return entries
}

/** Parses `git worktree list --porcelain` — every linked worktree of `repoRoot`, wherever it lives. */
export async function listGitWorktrees(repoRoot: string): Promise<GitWorktreeRef[]> {
  const res = await execGit(repoRoot, ["worktree", "list", "--porcelain"])
  return parseGitWorktreePorcelain(res.stdout)
}

// ── the reconciliation rule (PLAN.md §1.3) ──────────────────────────────

export interface ReconcileIntegrationInput {
  repoRoot: string
  repoName: string
  /** `null` for a detached HEAD — short-circuits to `{ state: "detached" }` (step 0). */
  branch: string | null
  tipSha: string
  forge: ForgeClient
  memo: VerdictMemoStore
  /** Default `"origin/main"` — matches `loadConfigFromBase`'s own default. */
  defaultBranchRef?: string
  /** Injectable clock so callers (the determinism test) can freeze `checkedAt`. */
  now?: () => string
  /**
   * Serve a memoised `merged` verdict without asking the forge. A merged PR
   * stays merged and the containment of a fixed tip in its head is permanent,
   * so this is safe, and it is what makes a second sweep cheap. Off by
   * default: the strict reading of PLAN.md §1.3 only consults the memo when
   * the forge is unreachable (and stamps the answer `offline`).
   */
  trustMemoizedMerged?: boolean
}

function newestMergedFirst(prs: readonly ForgePullRequestRef[]): ForgePullRequestRef[] {
  return prs
    .filter((pr) => pr.merged)
    .slice()
    .sort((a, b) => (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""))
}

function dedupeByNumber(prs: readonly ForgePullRequestRef[]): ForgePullRequestRef[] {
  const byNumber = new Map<number, ForgePullRequestRef>()
  for (const pr of prs) byNumber.set(pr.number, pr)
  return [...byNumber.values()]
}

/**
 * PLAN.md §1.3 — the heart of the design. Implements the six-step rule
 * exactly: local ancestry first (cheap, no forge), then the forge's
 * merged-PR containment check (the squash-proof signal), then open PRs,
 * then local upstream tracking, with the verdict memo as the only fallback
 * when the forge is unreachable. Never guesses (step 5): a memo miss while
 * offline is `unknown(offline)`, full stop.
 */
export async function reconcileIntegration(input: ReconcileIntegrationInput): Promise<IntegrationState> {
  const now = input.now ?? (() => new Date().toISOString())
  const defaultBranchRef = input.defaultBranchRef ?? "origin/main"

  // Step 0: detached HEAD.
  if (input.branch === null) {
    return { state: "detached", checkedAt: now() }
  }
  const branch = input.branch

  // Step 1: local ancestry against the default branch — no forge needed.
  //
  // This can ONLY prove "every commit tipSha can reach is also on
  // defaultBranchRef" — it cannot tell WHY. That's `fresh`, not `merged`:
  // a branch created straight off main with zero commits of its own reaches
  // this exact same true (`worktree new` produces exactly that branch), and
  // — because a fast-forward merge moves the ref with no new commit object —
  // a branch that *did* have real commits, fast-forwarded into main, is
  // git-graph-identical to "always sat on main" afterward. There is no local
  // (or forge) signal that tells the two apart from here. `classify` still
  // lets a clean `fresh` worktree reclaim (nothing dirty ⇒ nothing to lose),
  // but it must never treat `fresh` as forge-confirmed enough to license
  // discarding uncommitted work — that ambiguity is exactly what destroyed a
  // live worktree via `gc --apply --salvage-dirty` on 2026-07-15.
  const ancestryOk = await isAncestor(input.repoRoot, input.tipSha, defaultBranchRef).catch(() => false)
  if (ancestryOk) {
    return { state: "fresh", checkedAt: now() }
  }

  // A memoised `merged` verdict is immutable: a PR that merged stays merged,
  // and containment of this exact tip in its head is a fact about two fixed
  // shas. Serving it skips two forge round-trips per worktree on every sweep
  // after the first. Every other state can still change (open → merged,
  // closed → reopened), so those always re-ask the forge.
  const cached = input.trustMemoizedMerged
    ? await input.memo.get(input.repoName, branch, input.tipSha).catch(() => null)
    : null
  if (cached?.verdict.state === "merged" && !cached.verdict.offline) {
    return { ...cached.verdict, checkedAt: now() }
  }

  // Steps 2/3: forge lookup. Any failure here means "forge unreachable" — step 5.
  let candidatePrs: ForgePullRequestRef[]
  try {
    const [byBranch, byCommit] = await Promise.all([
      input.forge.pullRequestsForBranch(branch),
      input.forge.pullRequestsForCommit(input.tipSha),
    ])
    candidatePrs = dedupeByNumber([...byBranch, ...byCommit])
  } catch {
    return reconcileOffline(input, now())
  }

  let verdict: IntegrationState | null
  try {
    verdict = await classifyAgainstPulls(input.repoRoot, input.tipSha, candidatePrs, now, input.forge)
  } catch {
    // A fetch of a PR's head, or a local git op mid-step-2, failed — treat as unreachable.
    return reconcileOffline(input, now())
  }
  if (verdict) {
    // Only forge-derived verdicts are memoised (PLAN.md §1.4/§2). A memo-write
    // failure is a cache miss next time, not a reason to downgrade this
    // already-fresh answer to offline.
    await input.memo.set({ repo: input.repoName, branch, tipSha: input.tipSha, verdict, checkedAt: verdict.checkedAt }).catch(() => {})
    return verdict
  }

  // Step 4: no PR at all — local upstream tracking, no forge needed.
  const upstream = await readUpstreamTrack(input.repoRoot, branch)
  if (upstream.upstream === null) return { state: "local-only", checkedAt: now() }
  if (upstream.gone) return { state: "gone-unexplained", checkedAt: now() }
  if (upstream.aheadBy > 0) return { state: "unpushed", aheadBy: upstream.aheadBy, checkedAt: now() }
  return { state: "pushed-no-pr", checkedAt: now() }
}

/**
 * Steps 2/3 proper: walk merged PRs newest-first for containment, then fall
 * back to "any open PR". Returns `null` when neither applies (the caller
 * proceeds to step 4's local upstream check) — distinct from throwing, which
 * means "the forge/local git op itself failed" (step 5).
 */
async function classifyAgainstPulls(
  repoRoot: string,
  tipSha: string,
  candidatePrs: readonly ForgePullRequestRef[],
  now: () => string,
  forge: ForgeClient,
): Promise<IntegrationState | null> {
  for (const pr of newestMergedFirst(candidatePrs)) {
    const H = pr.headRefOid
    await forge.ensurePullHeadFetched(pr.number, H)
    if (await isAncestor(repoRoot, tipSha, H)) {
      return { state: "merged", via: "squash", pr: pr.number, checkedAt: now(), offline: false }
    }
    if (await isAncestor(repoRoot, H, tipSha)) {
      const aheadBy = await revListCount(repoRoot, `${H}..${tipSha}`)
      return { state: "partial", pr: pr.number, aheadBy, checkedAt: now(), offline: false }
    }
    // Neither contains the other — try the next merged PR.
  }

  const [firstOpenPr] = candidatePrs.filter((pr) => pr.state === "open").sort((a, b) => a.number - b.number)
  if (firstOpenPr) {
    return { state: "open", pr: firstOpenPr.number, checkedAt: now(), offline: false }
  }

  // A merged PR was found by the forge but contained neither T nor was contained by it.
  if (newestMergedFirst(candidatePrs).length > 0) {
    return { state: "diverged", checkedAt: now(), offline: false }
  }

  // Only closed-without-merge PRs remain: the work was abandoned or replaced.
  // Reported with the newest such PR so a human can open it and read why.
  const [newestClosed] = candidatePrs.filter((pr) => pr.state === "closed" && !pr.merged).sort((a, b) => b.number - a.number)
  if (newestClosed) {
    return { state: "closed-unmerged", pr: newestClosed.number, checkedAt: now(), offline: false }
  }
  return null
}

/** Step 5: forge unreachable — memo hit for the exact `(repo, branch, tipSha)`, else `unknown(offline)`. Never guess. */
async function reconcileOffline(input: ReconcileIntegrationInput, checkedAt: string): Promise<IntegrationState> {
  if (input.branch === null) return { state: "detached", checkedAt }
  const cached = await input.memo.get(input.repoName, input.branch, input.tipSha)
  if (cached) {
    return offlineCopy(cached.verdict, checkedAt)
  }
  return { state: "unknown", reason: "offline", checkedAt }
}

/** Re-stamp a memoised verdict as an offline read, at the current check time. */
function offlineCopy(verdict: IntegrationState, checkedAt: string): IntegrationState {
  if (verdict.state === "merged" && verdict.via === "squash") {
    return { ...verdict, checkedAt, offline: true }
  }
  if (
    verdict.state === "partial" ||
    verdict.state === "open" ||
    verdict.state === "closed-unmerged" ||
    verdict.state === "diverged"
  ) {
    return { ...verdict, checkedAt, offline: true }
  }
  return verdict
}

// ── liveness axis ────────────────────────────────────────────────────

const LIVE_SESSION_STATUSES = new Set(["starting", "running"])

/** `services` is always empty in PR-A — service liveness needs the daemon's in-process `ServiceSupervisor` (out of scope, see below). */
export type LivenessState =
  | { state: "idle"; sessions: ProvenanceInfo["sessions"]; services: string[]; daemonSessions?: number }
  | { state: "sessions"; sessions: ProvenanceInfo["sessions"]; services: string[]; daemonSessions?: number }
  | { state: "daemon-unreachable"; sessions: ProvenanceInfo["sessions"]; services: string[]; daemonSessions?: number }

/**
 * How many live sessions a liveness read found: the larger of the snapshot
 * join and the daemon registry's own count (they describe the same sessions,
 * so summing would double count).
 */
export function livenessSessionCount(liveness: LivenessState): number {
  return Math.max(liveness.sessions.length, liveness.daemonSessions ?? 0)
}

export interface ComputeLivenessOptions extends ComputeProvenanceOptions {
  /**
   * cwds of the sessions the daemon's in-memory registry reports alive right
   * now (the stronger, fresher source than the on-disk snapshot). A cwd equal
   * to or under the worktree counts one live session. Omitted = the daemon was
   * not consulted (or was unreachable): the snapshot alone decides.
   */
  liveSessionCwds?: readonly string[]
}

/**
 * Live sessions whose `cwd` is contained in this worktree. Two sources:
 * the persisted sessions snapshot (PLAN.md §1.5), which needs no running
 * daemon, and, when the caller supplies `liveSessionCwds`, the daemon's own
 * registry; either one finding a live session makes the state `sessions`.
 * Service liveness needs the daemon's in-process `ServiceSupervisor` and is
 * out of scope here (`services` is always `[]`); `daemon-unreachable` fires
 * only when the sessions snapshot itself is present but unreadable
 * (corrupt/permission-denied), not merely absent — "no daemon has ever run"
 * is a legitimate empty registry, not an error.
 *
 * `options.sessionsPath` is passed straight to `readSessionsRegistry`
 * un-defaulted — same as `computeProvenance` — so an omitted path resolves
 * to the bucket-union-plus-legacy read (AIP-46 §State partitioning,
 * `provenance.ts`'s header), not just the frozen legacy file. Defaulting to
 * `SESSIONS_FILE_PATH()` here used to silently blind this check to every
 * session living in a per-workspace bucket — i.e. every session created
 * after the AIP-46 partitioning shipped — which is how a running session's
 * own cwd got classified `reclaim` by `gc` in production.
 */
export async function computeLiveness(
  worktreePath: string,
  options: ComputeLivenessOptions = {},
): Promise<LivenessState> {
  const registry =
    options.sessionsRegistry !== undefined ? options.sessionsRegistry : await readSessionsRegistry(options.sessionsPath)
  const daemonSessions = (options.liveSessionCwds ?? []).filter(
    (cwd) => cwd === worktreePath || cwd.startsWith(worktreePath + sep),
  ).length
  const daemonField = options.liveSessionCwds !== undefined ? { daemonSessions } : {}
  if (registry === null) {
    if (daemonSessions > 0) return { state: "sessions", sessions: [], services: [], ...daemonField }
    return { state: "daemon-unreachable", sessions: [], services: [], ...daemonField }
  }
  const live = registry
    .filter((s) => sessionInWorktree(s, worktreePath))
    .filter((s) => LIVE_SESSION_STATUSES.has(s.status))
  if (live.length > 0 || daemonSessions > 0) return { state: "sessions", sessions: live, services: [], ...daemonField }
  return { state: "idle", sessions: [], services: [], ...daemonField }
}

// ── gate (PR-F fills this in; PR-A always reports "none") ──────────────

export type GateState = { state: "none" }

// ── classification (PLAN.md §1.2) ───────────────────────────────────────

export type WorktreeClass = "reclaim" | "salvage" | "hold"

export interface Classification {
  reclaimable: boolean
  class: WorktreeClass
}

/**
 * How recently a worktree's own dirty paths must have been written for
 * `classify` to hold it regardless of what `liveness` says. Liveness is
 * read off the agentproto session registry (`computeLiveness`) — it only
 * sees a worker that registered as a session, so it goes blind the instant
 * a daemon restart zeroes the registry, or an agent isn't registered at
 * all. This window is a liveness-independent backstop for exactly that
 * blind spot: work written in the last 15 minutes is presumptively still
 * in flight no matter what the (possibly-stale) session registry reports.
 * 15 minutes is deliberately generous — it costs nothing but a delayed gc
 * pass, while the cost of guessing wrong the other way is a destroyed
 * worktree.
 */
export const RECENT_WRITE_HOLD_WINDOW_MS = 15 * 60 * 1000

/**
 * `reclaimable ⇔ tree=clean ∧ integration ∈ {merged, fresh} ∧ liveness ∈
 * {idle, daemon-unreachable}` (PLAN.md §1.2). `daemon-unreachable` is
 * allowed because the hard guarantee against losing work is git's own
 * non-`--force` removal refusal, not the liveness probe. `fresh` reclaims
 * when clean for the same reason: a clean tree has nothing uncommitted to
 * lose, so it doesn't matter that `fresh` can't distinguish "never had
 * commits" from "real commits, fast-forwarded into main" (see
 * `reconcileIntegration` step 1) — either way there's nothing at risk.
 *
 * Salvage is narrower than reclaim on purpose: only `merged` (always
 * forge-confirmed — see `reconcileIntegration`) ever licenses destroying
 * dirty, uncommitted work — `fresh` never does, clean or not, because the
 * ambiguity in what `fresh` can prove is exactly what destroyed a live
 * worktree via `gc --apply --salvage-dirty` on 2026-07-15: a branch with
 * zero commits of its own read as "merged" and its uncommitted work was
 * salvaged-then-removed out from under a running agent. A `merged ∧ dirty`
 * worktree written to inside `RECENT_WRITE_HOLD_WINDOW_MS` also holds
 * instead of salvaging — see that constant's doc. Everything else is
 * `hold`.
 */
export function classify(
  tree: TreeState,
  integration: IntegrationState,
  liveness: LivenessState,
  nowMs: number = Date.now(),
): Classification {
  const merged = integration.state === "merged"
  const fresh = integration.state === "fresh"
  const clean = tree.state === "clean"
  const idleOrUnreachable = liveness.state === "idle" || liveness.state === "daemon-unreachable"
  if ((merged || fresh) && clean && idleOrUnreachable) return { reclaimable: true, class: "reclaim" }
  if (merged && !clean) {
    // A live session in the worktree holds it regardless of how the dirt
    // looks — `salvage` must never archive/remove a worktree out from under
    // a running agent, exactly like the reclaim branch above. Only then does
    // the recent-write backstop apply.
    if (!idleOrUnreachable) return { reclaimable: false, class: "hold" }
    const writtenRecently =
      tree.state === "dirty" &&
      typeof tree.newestMtimeMs === "number" &&
      nowMs - tree.newestMtimeMs < RECENT_WRITE_HOLD_WINDOW_MS
    if (writtenRecently) return { reclaimable: false, class: "hold" }
    return { reclaimable: false, class: "salvage" }
  }
  return { reclaimable: false, class: "hold" }
}

// ── base divergence ──────────────────────────────────────────────────

/** How far a worktree's tip has moved from the base it is compared against. */
export interface BaseDivergence {
  /** The ref the tip is compared against (`defaultBranchRef`, e.g. `origin/main`). */
  ref: string
  /** Commits on the tip that the base doesn't have. */
  ahead: number
  /** Commits on the base that the tip doesn't have. */
  behind: number
}

/**
 * `git rev-list --left-right --count <base>...<head>`: one read, both sides
 * of the symmetric difference. `null` for a detached/unborn tip, or when git
 * can't resolve either side (base ref never fetched, object gone) — a
 * best-effort display fact, never a reason to fail a status sweep. Spawn
 * `cwd` is `repoRoot`, like every other read here (see `computeTreeState`).
 */
export async function computeBaseDivergence(
  repoRoot: string,
  head: string,
  baseRef: string,
): Promise<BaseDivergence | null> {
  if (!head) return null
  const res = await execArgv(
    "git",
    ["-C", repoRoot, "rev-list", "--left-right", "--count", `${baseRef}...${head}`],
    repoRoot,
  )
  if (res.exitCode !== 0) return null
  const [behind, ahead] = res.stdout.trim().split(/\s+/).map((n) => Number.parseInt(n, 10))
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null
  return { ref: baseRef, ahead: ahead as number, behind: behind as number }
}

// ── orchestration ────────────────────────────────────────────────────

export interface WorktreeStatusEntry {
  path: string
  branch: string | null
  head: string
  /** Ahead/behind vs `defaultBranchRef` — see `computeBaseDivergence`. */
  base: BaseDivergence | null
  tree: TreeState
  integration: IntegrationState
  liveness: LivenessState
  provenance: ProvenanceInfo
  gate: GateState
  reclaimable: boolean
  class: WorktreeClass
  /** Whether the source checkout (`repoRoot`) is a shallow clone. */
  shallowSource: boolean
}

export interface ComputeWorktreeStatusInput {
  repoRoot: string
  repoName: string
  worktree: GitWorktreeRef
  forge: ForgeClient
  memo: VerdictMemoStore
  defaultBranchRef?: string
  sessionsPath?: string
  now?: () => string
  /**
   * Clock for `classify`'s `RECENT_WRITE_HOLD_WINDOW_MS` guard — deliberately
   * separate from `now`. `now` freezes `checkedAt` stamps for deterministic
   * tests and is often a fixed past instant; file mtimes are always real
   * wall-clock, so comparing them against a frozen-past `now` would make
   * every dirty fixture look like it was written in the future (a negative,
   * and therefore always-"recent", delta). Defaults to `Date.now()`.
   */
  nowMs?: number
  /** See `ComputeTreeStateOptions.noisePaths`. Default none. */
  noisePaths?: readonly string[]
  /** See `ComputeTreeStateOptions.conditionalNoisePaths`. Default none. */
  conditionalNoisePaths?: readonly string[]
  /** See `ComputeTreeStateOptions.ignoredArtifacts`. Default: ignored files stay invisible. */
  ignoredArtifacts?: readonly string[]
  /** See `ComputeLivenessOptions.liveSessionCwds`. */
  liveSessionCwds?: readonly string[]
  /** See `ComputeProvenanceOptions.sessionsRegistry`. */
  sessionsRegistry?: SessionRef[] | null
  /** Precomputed shallow-source flag for `repoRoot`. When omitted, computed on the fly. */
  shallowSource?: boolean
}

/** Computes all three axes + provenance + classification for one worktree. */
export async function computeWorktreeStatus(input: ComputeWorktreeStatusInput): Promise<WorktreeStatusEntry> {
  const [tree, integration, liveness, provenance, base, shallowSource] = await Promise.all([
    computeTreeState(input.repoRoot, input.worktree.path, {
      ...(input.noisePaths ? { noisePaths: input.noisePaths } : {}),
      ...(input.conditionalNoisePaths ? { conditionalNoisePaths: input.conditionalNoisePaths } : {}),
      ...(input.ignoredArtifacts !== undefined ? { ignoredArtifacts: input.ignoredArtifacts } : {}),
    }),
    reconcileIntegration({
      repoRoot: input.repoRoot,
      repoName: input.repoName,
      branch: input.worktree.branch,
      tipSha: input.worktree.head,
      forge: input.forge,
      memo: input.memo,
      defaultBranchRef: input.defaultBranchRef,
      now: input.now,
      trustMemoizedMerged: true,
    }),
    computeLiveness(input.worktree.path, {
      sessionsPath: input.sessionsPath,
      ...(input.sessionsRegistry !== undefined ? { sessionsRegistry: input.sessionsRegistry } : {}),
      ...(input.liveSessionCwds !== undefined ? { liveSessionCwds: input.liveSessionCwds } : {}),
    }),
    computeProvenance(input.repoRoot, input.worktree.path, {
      sessionsPath: input.sessionsPath,
      ...(input.sessionsRegistry !== undefined ? { sessionsRegistry: input.sessionsRegistry } : {}),
    }),
    computeBaseDivergence(input.repoRoot, input.worktree.head, input.defaultBranchRef ?? "origin/main"),
    input.shallowSource ?? isShallowSourceCheckout(input.repoRoot),
  ])
  const { reclaimable, class: cls } = classify(tree, integration, liveness, input.nowMs)
  return {
    path: input.worktree.path,
    branch: input.worktree.branch,
    head: input.worktree.head,
    base,
    tree,
    integration,
    liveness,
    provenance,
    gate: { state: "none" },
    reclaimable,
    class: cls,
    shallowSource,
  }
}

export interface ListWorktreeStatusesInput {
  repoRoot: string
  repoName: string
  forge: ForgeClient
  memo: VerdictMemoStore
  defaultBranchRef?: string
  sessionsPath?: string
  now?: () => string
  /**
   * Compute only the worktrees at these paths (compared resolved) — a
   * single-worktree read (the per-session `worktree_status` lookup) costs one
   * forge round-trip instead of one per worktree in the repo. Omitted = all.
   */
  paths?: readonly string[]
  /** See `ComputeTreeStateOptions.noisePaths`. Default none. */
  noisePaths?: readonly string[]
  /** See `ComputeTreeStateOptions.conditionalNoisePaths`. Default none. */
  conditionalNoisePaths?: readonly string[]
  /** See `ComputeLivenessOptions.liveSessionCwds`. */
  liveSessionCwds?: readonly string[]
  /** Worktrees computed at once. Default {@link DEFAULT_STATUS_CONCURRENCY}; `1` is the old serial behavior. */
  concurrency?: number
  /** Called after each worktree finishes (in completion order). */
  onProgress?: (done: number, total: number, path: string) => void
}

/** Default fan-out for a status/plan sweep: enough to hide forge latency, few enough not to oversubscribe git. */
export const DEFAULT_STATUS_CONCURRENCY = 6

/** Enumerates every linked worktree of `repoRoot` (`git worktree list`) and computes its status. */
export async function listWorktreeStatuses(input: ListWorktreeStatusesInput): Promise<WorktreeStatusEntry[]> {
  const all = await listGitWorktrees(input.repoRoot)
  const only = input.paths ? new Set(input.paths.map((p) => resolve(p))) : null
  const worktrees = only ? all.filter((w) => only.has(resolve(w.path))) : all
  // One registry read for the whole sweep (liveness + provenance each used to
  // re-parse every sessions.json per worktree).
  const sessionsRegistry = worktrees.length > 1 ? await readSessionsRegistry(input.sessionsPath) : undefined
  const shallowSource = await isShallowSourceCheckout(input.repoRoot)
  let done = 0
  return mapWithConcurrency(worktrees, input.concurrency ?? DEFAULT_STATUS_CONCURRENCY, async (worktree) => {
    const entry = await computeWorktreeStatus({
      repoRoot: input.repoRoot,
      repoName: input.repoName,
      worktree,
      forge: input.forge,
      memo: input.memo,
      defaultBranchRef: input.defaultBranchRef,
      sessionsPath: input.sessionsPath,
      now: input.now,
      ...(input.noisePaths ? { noisePaths: input.noisePaths } : {}),
      ...(input.conditionalNoisePaths ? { conditionalNoisePaths: input.conditionalNoisePaths } : {}),
      ...(input.liveSessionCwds ? { liveSessionCwds: input.liveSessionCwds } : {}),
      ...(sessionsRegistry !== undefined ? { sessionsRegistry } : {}),
      shallowSource,
    })
    input.onProgress?.(++done, worktrees.length, worktree.path)
    return entry
  })
}
