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

import { readdir } from "node:fs/promises"
import { join } from "node:path"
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
 * covers everything under a matching ancestor (`projects/agentproto/*` covers
 * `projects/agentproto/ts/dist`).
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
): Promise<string[]> {
  const precious = preciousIgnoredEntries(await listIgnoredEntries(repoRoot, worktreePath), patterns)
  const empty = await Promise.all(precious.map((entry) => entry.endsWith("/") && isEmptyTree(join(worktreePath, entry))))
  return precious.filter((_, i) => !empty[i])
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
