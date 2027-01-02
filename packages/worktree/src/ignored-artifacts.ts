/**
 * Gitignored files the worktree gc treats as reconstructible build artifacts —
 * and the ones it must not. `git status` (and therefore `computeTreeState`,
 * status.ts) never shows ignored files, and a plain `git worktree remove`
 * tolerates them: a worktree whose only content beyond git's knowledge is an
 * ignored directory reads "clean" all the way down to the removal, and the
 * directory dies with the worktree. That is only safe when every ignored byte
 * is regenerable — `node_modules`, `dist`, a build cache. An ignored `data/`
 * directory is not, so gc must see ignored files before it judges a tree.
 *
 * This module owns the vocabulary:
 *   - {@link DEFAULT_GC_IGNORED_ARTIFACTS} — the baseline list of
 *     reconstructible names (basenames and `*.ext` globs). Deliberately
 *     short: a name NOT on the list is preserved, so "in doubt, keep" is the
 *     default posture, and an operator REPLACES it per call
 *     (`--ignored-artifacts`, `worktree_gc`'s `ignoredArtifacts` — an
 *     explicit list is taken literally, baseline included, so extending it
 *     means passing the defaults plus the additions) rather than the
 *     baseline silently guessing.
 *   - {@link listIgnoredEntries} — the ignored paths of a worktree, from
 *     `git ls-files --others --ignored --exclude-standard --directory`
 *     (collapsed at the outermost ignored directory) filtered by
 *     `git check-ignore --stdin` so traversal-only parents
 *     (`packages/` above an ignored `packages/foo/node_modules/`) never
 *     masquerade as ignored units.
 *   - {@link preciousIgnoredEntries} — the subset a removal must not lose:
 *     every ignored entry whose basename matches no artifact pattern. A
 *     directory entry whose listed descendants are ALL artifacts is itself an
 *     artifact (a `*.log`-only `logs/` needs no keep), everything else keeps.
 *
 * Matching is by BASENAME of the ignored entry (the collapsed unit git
 * reported), never by path prefix: `build/data/` ignored because `data/` is
 * ignored keeps its data even though `build` is an artifact name, while
 * `packages/foo/node_modules/` matches `node_modules` wherever it sits.
 */

import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { execArgv } from "./exec.js"

/**
 * Basenames (and `*.ext` globs) of gitignored entries a gc removal may
 * destroy: install trees, build outputs, tool caches — everything a fresh
 * `install`/`build` regenerates. Replaced per call via `ignoredArtifacts`
 * (an explicit list — `[]` included — is taken literally, the baseline is
 * NOT merged in); `[]` counts every ignored entry as dirt.
 */
export const DEFAULT_GC_IGNORED_ARTIFACTS: readonly string[] = [
  "node_modules",
  "dist",
  "build",
  "out",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".pnpm-store",
  ".pnpm-vstores",
  ".husky/_",
  ".eslintcache",
  ".DS_Store",
  "coverage",
  ".nyc_output",
  ".next",
  ".nuxt",
  ".output",
  ".vite",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "*.log",
  "*.tsbuildinfo",
]

/**
 * Resolve a caller's artifact list: `undefined` → the default baseline,
 * an explicit list (`[]` included) is taken literally — the caller named the
 * safe-to-lose set, so nothing unnamed is inferred.
 */
export function resolveGcIgnoredArtifacts(patterns: readonly string[] | undefined): readonly string[] {
  return patterns ?? DEFAULT_GC_IGNORED_ARTIFACTS
}

/**
 * `true` iff `basename` is one of the reconstructible patterns. A literal
 * pattern matches any entry (a directory NAMED `node_modules` is the artifact
 * itself); an `*.ext` glob matches FILES only — a directory whose name merely
 * ends like a log (`audit.log/`) may hold anything, so it is never licensed
 * for removal by an extension glob.
 */
export function isArtifactBasename(
  basename: string,
  patterns: readonly string[],
  options: { isDirectory?: boolean } = {},
): boolean {
  return patterns.some((pattern) => {
    if (!pattern.includes("*")) return pattern === basename
    if (options.isDirectory) return false
    const re = new RegExp(`^${pattern.split("*").map(escapeRegExp).join("[^/]*")}$`)
    return re.test(basename)
  })
}

/**
 * `true` iff the collapsed ignored `entry` (`a/b/c/` or `a/b/file`) is covered
 * by one of `patterns`. A pattern without `/` is a basename pattern
 * ({@link isArtifactBasename}, applied to the entry's last segment). A pattern
 * WITH a `/` is a path glob matched against the entry's path relative to the
 * worktree root — `*` stays inside a segment, `**` crosses segments — and also
 * covers everything under a matching ancestor (`vendor/<repo>/*` covers
 * `vendor/<repo>/pkg/dist`).
 */
export function isArtifactEntry(entry: string, patterns: readonly string[]): boolean {
  const isDirectory = entry.endsWith("/")
  const path = entry.replace(/\/+$/, "")
  const basenamePatterns = patterns.filter((p) => !p.includes("/"))
  if (isArtifactBasename(entryBasename(entry), basenamePatterns, { isDirectory })) return true
  const pathPatterns = patterns.filter((p) => p.includes("/"))
  if (pathPatterns.length === 0) return false
  const segments = path.split("/")
  for (let i = 1; i <= segments.length; i++) {
    const prefix = segments.slice(0, i).join("/")
    if (pathPatterns.some((p) => pathGlobToRegExp(p).test(prefix))) return true
  }
  return false
}

const pathGlobCache = new Map<string, RegExp>()

function pathGlobToRegExp(pattern: string): RegExp {
  const cached = pathGlobCache.get(pattern)
  if (cached) return cached
  const compiled = compilePathGlob(pattern)
  pathGlobCache.set(pattern, compiled)
  return compiled
}

function compilePathGlob(pattern: string): RegExp {
  const trimmed = pattern.replace(/^\.\//, "").replace(/\/+$/, "")
  let out = ""
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i]!
    if (c === "*" && trimmed[i + 1] === "*") {
      if (trimmed[i + 2] === "/") {
        out += "(?:.*/)?"
        i += 2
      } else {
        out += ".*"
        i += 1
      }
    } else if (c === "*") out += "[^/]*"
    else out += escapeRegExp(c)
  }
  return new RegExp(`^${out}$`)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Final path segment of a collapsed ls-files entry (`a/b/node_modules/` → `node_modules`). */
function entryBasename(entry: string): string {
  const trimmed = entry.replace(/\/+$/, "")
  const last = trimmed.split("/").pop() ?? trimmed
  return last
}

/**
 * Every ignored entry of `worktreePath` — untracked files matched by the
 * standard ignore sources (`.gitignore`s, `.git/info/exclude`,
 * `core.excludesFile`), collapsed at the outermost ignored directory
 * (`node_modules/`, `data/`). `git ls-files --others --ignored ... --directory`
 * also emits traversal parents of ignored entries (`packages/` above
 * `packages/foo/node_modules/`) — those are NOT ignored units, so a batched
 * `git check-ignore --stdin` filters them out before this returns. Spawn
 * `cwd` is `repoRoot`, the stable anchor, with `-C worktreePath` for the read
 * itself (same convention as `computeTreeState`, status.ts).
 */
export async function listIgnoredEntries(repoRoot: string, worktreePath: string): Promise<string[]> {
  const listArgs = ["--no-optional-locks", "-C", worktreePath, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]
  const list = await execArgv("git", listArgs, repoRoot)
  if (list.exitCode !== 0) {
    throw new Error(
      `git ls-files --others --ignored failed in ${worktreePath} (exit ${list.exitCode}): ${list.stderr.trim() || list.stdout.trim()}`,
    )
  }
  const entries = list.stdout.split("\0").filter(Boolean)
  if (entries.length === 0) return []
  // `git ls-files --others --ignored ... --directory` also emits traversal
  // parents of ignored entries (`packages/` above
  // `packages/foo/node_modules/`) — those are NOT ignored units. A batched
  // `git check-ignore -z --stdin` filters them out: both sides NUL-delimited
  // (a path may contain a newline — a newline split would silently drop it
  // and let its bytes be reclaimed), git answers with exactly the subset
  // that IS ignored (exit 1, not an error, when none is), unquoted by `-z`.
  const check = await execArgv(
    "git",
    ["-C", worktreePath, "check-ignore", "-z", "--stdin"],
    repoRoot,
    { stdin: `${entries.join("\0")}\0` },
  )
  if (check.exitCode !== 0 && check.exitCode !== 1) {
    throw new Error(
      `git check-ignore failed in ${worktreePath} (exit ${check.exitCode}): ${check.stderr.trim() || check.stdout.trim()}`,
    )
  }
  const ignored = new Set(check.stdout.split("\0").filter(Boolean))
  return entries.filter((entry) => ignored.has(entry))
}

/**
 * The ignored entries a removal must not lose: every entry whose basename
 * matches no artifact pattern, with one refinement for collapsed directories
 * git expanded — a directory whose listed descendants are all artifacts is
 * itself reconstructible (`logs/` holding only `*.log` files), while a
 * directory with no listed descendants (`data/`, collapsed whole) keeps
 * unless its own name is an artifact. `[]` from `patterns` keeps everything.
 */
export function preciousIgnoredEntries(entries: readonly string[], patterns: readonly string[]): string[] {
  if (patterns.length === 0) return [...entries]
  const precious = new Set<string>()
  // Deepest first, so a directory is resolved after its descendants.
  const sorted = [...entries].sort((a, b) => b.length - a.length)
  for (const entry of sorted) {
    if (isArtifactEntry(entry, patterns)) continue
    const prefix = entry.endsWith("/") ? entry : `${entry}/`
    const descendants = sorted.filter((other) => other !== entry && other.startsWith(prefix))
    if (descendants.length === 0 || descendants.some((d) => precious.has(d))) precious.add(entry)
  }
  return sorted.filter((entry) => precious.has(entry))
}

/**
 * The ignored entries of `worktreePath` that are NOT reconstructible
 * artifacts — the paths a gc must treat as dirt (and a salvage must archive)
 * before anything is removed. A directory without a single file in it is left
 * out: there is nothing to lose. Two spawns: the ignored listing, then the
 * batched `check-ignore` filter (see {@link listIgnoredEntries}).
 */
export async function listPreciousIgnoredEntries(
  repoRoot: string,
  worktreePath: string,
  patterns: readonly string[],
  /** Internal: true while scanning inside a nested repository (see nestedRepoLocalWork). */
  nestedScan = false,
  depth = 0,
): Promise<string[]> {
  const entries = await listIgnoredEntries(repoRoot, worktreePath)
  const candidates = preciousIgnoredEntries(entries, patterns)
  // Generated per-package turbo.json overrides (cache: false on build /
  // check-types) are provisioning output, not work. Only inside a nested
  // repo: a top-level caller passing [] asked for every ignored entry to
  // count, and its own repo's files are not our provisioning artefacts.
  const precious: string[] = []
  for (const entry of candidates) {
    if (nestedScan && !entry.endsWith("/") && basename(entry) === "turbo.json") {
      try {
        if (isGeneratedTurboConfig(await readFile(join(worktreePath, entry), "utf8"))) continue
      } catch {
        // unreadable: keep it
      }
    }
    precious.push(entry)
  }
  const empty = await Promise.all(precious.map((entry) => entry.endsWith("/") && isEmptyTree(join(worktreePath, entry))))
  const kept = precious.filter((_, i) => !empty[i])
  const keptSet = new Set(kept)

  // An ignored directory declared an artifact can still be a nested git
  // repository (vendor/<repo> inside a monorepo worktree). Its
  // path matching an artifact glob does not prove its contents are
  // reconstructible: a local commit, a human edit, a stash or ignored data
  // inside it would be lost with the worktree. Fail closed when it cannot be
  // inspected; treat only generated turbo.json changes as provisioning noise.
  if (depth < MAX_NESTED_REPO_DEPTH) {
    const artifactDirs = entries.filter((entry) => entry.endsWith("/") && !keptSet.has(entry))
    for (const entry of artifactDirs) {
      const abs = join(worktreePath, entry)
      if (!(await isNestedGitRepo(abs))) continue
      if ((await nestedRepoLocalWork(repoRoot, abs, patterns, depth + 1)) !== null) {
        kept.push(entry)
        keptSet.add(entry)
      }
    }
  }
  return kept
}

/** Nested repositories are only inspected this many levels deep. */
const MAX_NESTED_REPO_DEPTH = 8

async function isNestedGitRepo(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, ".git"))
    return true
  } catch {
    return false
  }
}

/** True iff `text` is exactly the generated package-level cache-off config
 *  worktree provisioning writes: `{ extends: ["//"],
 *  tasks: { build/check-types: { cache: false } } }` (at least one task). */
export function isGeneratedTurboConfig(text: string): boolean {
  let cfg: unknown
  try {
    cfg = JSON.parse(text)
  } catch {
    return false
  }
  if (!isPlainObject(cfg)) return false
  const keys = Object.keys(cfg).sort()
  if (keys.length !== 2 || keys[0] !== "extends" || keys[1] !== "tasks") return false
  if (!Array.isArray(cfg.extends) || cfg.extends.length !== 1 || cfg.extends[0] !== "//") return false
  if (!isPlainObject(cfg.tasks)) return false
  const tasks = Object.keys(cfg.tasks)
  if (tasks.length === 0) return false
  for (const task of tasks) {
    if (task !== "build" && task !== "check-types") return false
    const value = cfg.tasks[task]
    if (!isPlainObject(value)) return false
    const valueKeys = Object.keys(value)
    if (valueKeys.length !== 1 || valueKeys[0] !== "cache" || value.cache !== false) return false
  }
  return true
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

/** Parse a turbo.json and strip the mechanical `cache: false` this project's
 *  provisioning adds to build/check-types; null when the text is not JSON. */
function stripGeneratedTurboCache(text: string): string | null {
  let cfg: unknown
  try {
    cfg = JSON.parse(text)
  } catch {
    return null
  }
  if (!isPlainObject(cfg)) return null
  if (isPlainObject(cfg.tasks)) {
    for (const task of ["build", "check-types"]) {
      const value = cfg.tasks[task]
      if (isPlainObject(value) && value.cache === false) {
        delete value.cache
        if (Object.keys(value).length === 0) delete cfg.tasks[task]
      }
    }
    if (Object.keys(cfg.tasks).length === 0) delete cfg.tasks
  }
  return canonicalJson(cfg)
}

/** True iff the working-tree turbo.json differs from HEAD only by the
 *  mechanical cache:false merge (or is a generated untracked config). */
function isGeneratedTurboEdit(headText: string | null, workText: string): boolean {
  if (headText === null) return isGeneratedTurboConfig(workText)
  const head = stripGeneratedTurboCache(headText)
  const work = stripGeneratedTurboCache(workText)
  return head !== null && work !== null && head === work
}

/** What a nested repository holds that a worktree removal would lose, or
 *  null when it is clean, pushed and free of precious ignored files. */
async function nestedRepoLocalWork(
  repoRoot: string,
  nestedPath: string,
  patterns: readonly string[],
  depth: number,
): Promise<string | null> {
  const status = await execArgv(
    "git",
    ["--no-optional-locks", "-C", nestedPath, "status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"],
    repoRoot,
  )
  if (status.exitCode !== 0) return "git status failed"
  for (const record of status.stdout.split("\0")) {
    if (!record || record.startsWith("# ")) continue
    if (record.startsWith("? ")) {
      const path = record.slice(2)
      if (path.endsWith("/")) return `uncommitted changes (${path})`
      if (basename(path) === "turbo.json") {
        try {
          if (isGeneratedTurboConfig(await readFile(join(nestedPath, path), "utf8"))) continue
        } catch {
          // unreadable: keep it
        }
      }
      return `uncommitted changes (${path})`
    }
    if (!record.startsWith("1 ") && !record.startsWith("u ")) return "uncommitted changes"
    const parts = record.split(" ")
    const xy = parts[1] ?? ".."
    const sub = parts[2] ?? ""
    const path = parts.slice(8).join(" ")
    if (xy === ".M" && sub === "N..." && basename(path) === "turbo.json") {
      const head = await execArgv(
        "git",
        ["--no-optional-locks", "-C", nestedPath, "show", `HEAD:${path}`],
        repoRoot,
      )
      if (head.exitCode === 0) {
        let workText: string | null = null
        try {
          workText = await readFile(join(nestedPath, path), "utf8")
        } catch {
          // deleted after status: keep it
        }
        if (workText !== null && isGeneratedTurboEdit(head.stdout, workText)) continue
      }
    }
    return `uncommitted changes (${path})`
  }
  const worktrees = await execArgv(
    "git",
    ["--no-optional-locks", "-C", nestedPath, "worktree", "list", "--porcelain"],
    repoRoot,
  )
  if (worktrees.exitCode !== 0) return "cannot list nested worktrees"
  const registered = worktrees.stdout.split("\n").filter((line) => line.startsWith("worktree ")).length
  if (registered > 1) return `extra worktrees registered (${registered - 1})`
  const log = await execArgv(
    "git",
    ["--no-optional-locks", "-C", nestedPath, "log", "--oneline", "-1", "--branches", "HEAD", "--not", "--remotes"],
    repoRoot,
  )
  if (log.exitCode !== 0) return "cannot read nested commits"
  if (log.stdout.trim() !== "") return `commits not on a remote (${log.stdout.trim().split("\n")[0]})`
  const stash = await execArgv("git", ["--no-optional-locks", "-C", nestedPath, "stash", "list"], repoRoot)
  if (stash.exitCode !== 0) return "cannot read nested stash"
  if (stash.stdout.trim() !== "") return "stash entries"
  const ignored = await listPreciousIgnoredEntries(repoRoot, nestedPath, patterns, true, depth)
  if (ignored.length > 0) return `ignored files (${ignored[0]})`
  return null
}

/**
 * `true` iff `dir` holds directories only, at any depth. Stops at the first
 * anything else (a link counts), and an unreadable directory is not empty.
 * Not `git ls-files --no-empty-directory`: with `--directory` it reports
 * `a/` for a non-empty ignored `a/data/`, which the `check-ignore` filter drops.
 */
async function isEmptyTree(dir: string): Promise<boolean> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    if (entries.some((entry) => !entry.isDirectory())) return false
    for (const entry of entries) if (!(await isEmptyTree(join(dir, entry.name)))) return false
    return true
  } catch {
    return false
  }
}
